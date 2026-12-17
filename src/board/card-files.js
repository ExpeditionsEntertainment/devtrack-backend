// card-files.js
// Storage on an Assets card: any files, put there by hand (the Storage strip on each card),
// renamed and downloaded from the page. Not tied to a task.
//
// The files go to the bucket (bucket.js) under board-files/<card>/<id>; the row keeps the name
// people see, so renaming never touches the file. A download is a short-lived signed link straight
// to the bucket that saves under the current name, so big files never pass through this server.
// With no bucket set up (the local demo, tests) small files are kept in the row instead.

const crypto = require('node:crypto');
const { getPrisma, newId } = require('../assets/db');
const bucket = require('../bucket');

const LIMITS = { bytes: 200 * 1024 * 1024, bytesInDb: 10 * 1024 * 1024, name: 160, perCard: 500 };
const DOWNLOAD_FOR = 600; // seconds a download link works

class CardFileError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const ready = new WeakSet();
async function ensureSchema(prisma) {
  if (ready.has(prisma)) return;
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "BoardCardFile" (
    "id" TEXT PRIMARY KEY, "cardId" TEXT NOT NULL, "name" TEXT NOT NULL, "mime" TEXT NOT NULL,
    "size" BIGINT NOT NULL, "key" TEXT, "data" BYTEA, "by" TEXT,
    "createdAt" TIMESTAMP NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP NOT NULL DEFAULT now())`);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "BoardCardFile_card" ON "BoardCardFile" ("cardId", "createdAt")`);
  ready.add(prisma);
}

/** A file name as people typed it: no folders, no control characters, not empty, not too long. */
function cleanName(name) {
  const n = String(name ?? '').replace(/[\\/]/g, '-').replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
  if (!n) throw new CardFileError(400, 'Give the file a name');
  if (n.length > LIMITS.name) throw new CardFileError(400, `Keep the name under ${LIMITS.name} characters`);
  return n;
}

const view = r => ({ id: r.id, name: r.name, mime: r.mime, size: Number(r.size), by: r.by || null, createdAt: r.createdAt, updatedAt: r.updatedAt });

async function cardId(ref, prisma) {
  const [c] = await prisma.$queryRawUnsafe(`SELECT id FROM "BoardCard" WHERE (id = $1 OR upper(identifier) = upper($1)) AND NOT archived`, String(ref || ''));
  if (!c) throw new CardFileError(404, 'No such card');
  return c.id;
}

async function row(ref, id, prisma) {
  const card = await cardId(ref, prisma);
  const [r] = await prisma.$queryRawUnsafe(`SELECT * FROM "BoardCardFile" WHERE id = $1 AND "cardId" = $2`, String(id || ''), card);
  if (!r) throw new CardFileError(404, 'That file is not on this card any more');
  return r;
}

/** A card's files, newest first. */
async function list(ref, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const card = await cardId(ref, prisma);
  return (await prisma.$queryRawUnsafe(`SELECT id, name, mime, size, by, "createdAt", "updatedAt" FROM "BoardCardFile"
    WHERE "cardId" = $1 ORDER BY "createdAt" DESC, name`, card)).map(view);
}

/** How many files each card has, by card id. */
async function counts(prisma = getPrisma()) {
  await ensureSchema(prisma);
  return new Map((await prisma.$queryRawUnsafe(`SELECT "cardId", count(*)::int AS n FROM "BoardCardFile" GROUP BY "cardId"`)).map(r => [r.cardId, r.n]));
}

async function add(ref, { name, mime, data, by } = {}, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const card = await cardId(ref, prisma);
  const body = Buffer.isBuffer(data) ? data : Buffer.alloc(0);
  if (!body.length) throw new CardFileError(400, 'That file is empty');
  const inBucket = bucket.isConfigured();
  const most = inBucket ? LIMITS.bytes : LIMITS.bytesInDb;
  if (body.length > most) throw new CardFileError(413, `Files can be up to ${Math.round(most / 1024 / 1024)} MB`);
  const [{ n }] = await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "BoardCardFile" WHERE "cardId" = $1`, card);
  if (n >= LIMITS.perCard) throw new CardFileError(413, `A card can hold up to ${LIMITS.perCard} files`);
  const type = /^[\w.+-]+\/[\w.+-]+$/.test(String(mime || '')) ? String(mime) : 'application/octet-stream';
  const id = newId();
  const key = inBucket ? `board-files/${card}/${id}-${crypto.randomBytes(4).toString('hex')}` : null;
  if (key) await bucket.put(key, body, type);
  try {
    await prisma.$executeRawUnsafe(`INSERT INTO "BoardCardFile" (id, "cardId", name, mime, size, key, data, by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      id, card, cleanName(name), type, body.length, key, key ? null : body, by || null);
  } catch (err) {
    if (key) await bucket.remove([key]).catch(() => {});
    throw err;
  }
  return view((await prisma.$queryRawUnsafe(`SELECT * FROM "BoardCardFile" WHERE id = $1`, id))[0]);
}

async function rename(ref, id, name, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const r = await row(ref, id, prisma);
  await prisma.$executeRawUnsafe(`UPDATE "BoardCardFile" SET name = $1, "updatedAt" = now() WHERE id = $2`, cleanName(name), r.id);
  return view((await prisma.$queryRawUnsafe(`SELECT * FROM "BoardCardFile" WHERE id = $1`, r.id))[0]);
}

async function remove(ref, id, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const r = await row(ref, id, prisma);
  await prisma.$executeRawUnsafe(`DELETE FROM "BoardCardFile" WHERE id = $1`, r.id);
  if (r.key) await bucket.remove([r.key]).catch(err => console.error('[Card files] Could not delete', r.key, err.message));
  return { ok: true };
}

/**
 * Where to download a file from: { url } for a signed link to the bucket that saves under its
 * name, or { url: null } when it is kept here (read it with bytes()).
 */
async function download(ref, id, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const r = await row(ref, id, prisma);
  if (!r.key) return { url: null, name: r.name };
  return { url: await bucket.signedUrl(r.key, DOWNLOAD_FOR, new Date(), { download: r.name }), name: r.name };
}

/** A file kept in the row, for the download when there is no bucket. */
async function bytes(ref, id, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const r = await row(ref, id, prisma);
  const data = r.key ? await bucket.get(r.key) : r.data && Buffer.from(r.data);
  if (!data) throw new CardFileError(410, 'That file has gone missing from storage');
  return { name: r.name, mime: r.mime, data };
}

module.exports = { LIMITS, CardFileError, ensureSchema, cleanName, list, counts, add, rename, remove, download, bytes };
