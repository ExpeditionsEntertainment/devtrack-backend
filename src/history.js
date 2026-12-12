// history.js
// Earlier versions of Planning pages and databases and of whiteboards, so a bad edit or a big
// deletion can be seen and undone.
//
// A version is what was there just before someone changed it. Saves land every second or so while
// someone works, so not each one is kept:
//   - the first change after someone else's, and one every ten minutes while the same person goes on
//   - always, whatever was kept last, before a change that takes a lot away, and before going back
//     to an older version (so that can be undone too)
// Nothing here can be deleted from the app. The daily cleanup (storage.js) thins it: everything for
// a week, then one a day for each item, and all of it gone after ninety days. The versions kept
// before a big deletion or a restore stay the whole ninety days. The contents are gzipped: the
// database disk is small, and a board's scene shrinks about tenfold.

const crypto = require('node:crypto');
const { promisify } = require('node:util');
const zlib = require('node:zlib');
const { newId } = require('./assets/db');

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

const SAME_PERSON = 600;   // seconds between versions while one person goes on
const OTHER_PERSON = 120;  // and when people take turns (two drawing at once would keep one a second)
const RULES = { allDays: 7, days: 90, most: 300 };
const TABLES = { page: 'PlanPage', board: 'Whiteboard' };

const ready = new WeakSet();
async function ensureSchema(prisma) {
  if (ready.has(prisma)) return;
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "ItemVersion" (
    "id" TEXT PRIMARY KEY, "kind" TEXT NOT NULL, "itemId" TEXT NOT NULL,
    "data" BYTEA NOT NULL, "hash" TEXT NOT NULL, "files" TEXT[] NOT NULL DEFAULT '{}',
    "leftBy" TEXT, "leftAt" TIMESTAMP NOT NULL,
    "changedBy" TEXT, "note" TEXT, "keptAt" TIMESTAMP NOT NULL DEFAULT now())`);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "ItemVersion_item" ON "ItemVersion" ("kind", "itemId", "keptAt" DESC)`);
  ready.add(prisma);
}

/**
 * Keeps an item as it is now, just before it changes, when it is due (see the top).
 *   state      what to keep, or a function that gives it (only called when it is due); null: nothing worth keeping
 *   leftBy     who saved it last
 *   changedBy  who is changing it now
 *   note       what they are about to do, for "Before Mia ...": given when it must be kept whatever was kept last
 *   must       fail rather than go on without it
 */
async function keep(prisma, kind, itemId, { state, leftBy = null, changedBy = null, note = null, must = false }) {
  try {
    await ensureSchema(prisma);
    const [last] = await prisma.$queryRawUnsafe(`SELECT id, hash, note, "changedBy", EXTRACT(EPOCH FROM (now()::timestamp - "keptAt"))::float8 AS age
      FROM "ItemVersion" WHERE kind = $1 AND "itemId" = $2 ORDER BY "keptAt" DESC, "leftAt" DESC LIMIT 1`, kind, itemId);
    if (!note && last && Number(last.age) < (leftBy === changedBy ? SAME_PERSON : OTHER_PERSON)) return false;
    const value = typeof state === 'function' ? await state() : state;
    if (!value) return false;
    const text = JSON.stringify(value);
    const hash = crypto.createHash('sha1').update(text).digest('hex');
    if (last?.hash === hash) {
      // Just as it was when last kept: what is about to happen to it is noted there, unless that one has its own story.
      if (!note || (last.note === note && last.changedBy === changedBy && Number(last.age) < 60)) return false;
      if (!last.note) return (await prisma.$executeRawUnsafe(`UPDATE "ItemVersion" SET "changedBy" = $1, note = $2, "keptAt" = now() WHERE id = $3`, changedBy, note, last.id)) === 1;
    }
    // The uploaded files it shows, which the cleanup has to leave alone (planning.js, sweepFiles).
    const files = [...new Set([...text.matchAll(/\/(planning\/[^"?#\\\s]+)/g)].map(m => m[1]))];
    const n = await prisma.$executeRawUnsafe(`INSERT INTO "ItemVersion" (id, kind, "itemId", data, hash, files, "leftBy", "leftAt", "changedBy", note)
      SELECT $1, $2, $3, $4, $5, $6::text[], $7, t."updatedAt", $8, $9 FROM "${TABLES[kind]}" t WHERE t.id = $3`,
    newId(), kind, itemId, await gzip(text), hash, files, leftBy, changedBy, note);
    return n === 1;
  } catch (err) {
    if (must) throw err;
    // Someone's work is worth more than its history: the save goes ahead.
    console.error(`[History] A version of ${kind} ${itemId} was not kept:`, err.message);
    return false;
  }
}

const view = r => ({ id: r.id, by: r.leftBy || null, at: r.leftAt, changedBy: r.changedBy || null, changedAt: r.keptAt, note: r.note || null });

/** An item's versions, newest first, without what is in them. */
async function list(prisma, kind, itemId) {
  await ensureSchema(prisma);
  return (await prisma.$queryRawUnsafe(`SELECT id, "leftBy", "leftAt", "changedBy", "keptAt", note FROM "ItemVersion"
    WHERE kind = $1 AND "itemId" = $2 ORDER BY "keptAt" DESC, "leftAt" DESC LIMIT 500`, kind, itemId)).map(view);
}

/** One version and what was in it, or null. */
async function get(prisma, kind, itemId, id) {
  await ensureSchema(prisma);
  const [r] = await prisma.$queryRawUnsafe(`SELECT * FROM "ItemVersion" WHERE id = $1 AND kind = $2 AND "itemId" = $3`, String(id || ''), kind, itemId);
  return r ? { ...view(r), state: JSON.parse((await gunzip(Buffer.from(r.data))).toString('utf8')) } : null;
}

/** The uploaded files that some version still shows. */
async function filesKept(prisma) {
  await ensureSchema(prisma);
  return (await prisma.$queryRawUnsafe(`SELECT DISTINCT unnest(files) AS key FROM "ItemVersion"`)).map(r => r.key);
}

/** The daily thinning. */
async function cleanup(prisma, now = new Date()) {
  await ensureSchema(prisma);
  const iso = days => new Date(now - days * 86400000).toISOString().replace('Z', '');
  return prisma.$executeRawUnsafe(`DELETE FROM "ItemVersion" WHERE "keptAt" < $1::timestamp OR id IN (
      SELECT id FROM (SELECT id, note, "keptAt",
          row_number() OVER (PARTITION BY kind, "itemId", date_trunc('day', "keptAt") ORDER BY "keptAt" DESC) AS "ofDay",
          row_number() OVER (PARTITION BY kind, "itemId" ORDER BY "keptAt" DESC) AS n FROM "ItemVersion") v
      WHERE "keptAt" < $2::timestamp AND ((note IS NULL AND "ofDay" > 1) OR n > $3::int))`,
  iso(RULES.days), iso(RULES.allDays), RULES.most);
}

/** What a change takes away: the note for keep() when it is a lot (five things, or a third of them), else null. */
function bigLoss(gone, total, one, many = `${one}s`) {
  if (!gone) return null;
  if (gone === total) return 'cleared everything on it';
  return gone >= 5 || gone * 3 >= total ? `removed ${gone} ${gone === 1 ? one : many}` : null;
}

module.exports = { RULES, ensureSchema, keep, list, get, filesKept, cleanup, bigLoss };
