// card-files.js
// Storage on an Assets card: any files, put there by hand (the Storage strip on each card),
// renamed and downloaded from the page. Not tied to a task.
//
// The files go to the bucket (bucket.js) under board-files/<card>/<id>; the row keeps the name
// people see, so renaming never touches the file. A download is a short-lived signed link straight
// to the bucket that saves under the current name, so big files never pass through this server.
// With no bucket set up (the local demo, tests) small files are kept in the row instead.
//
// Tags sort the files: one list for the whole board (a name and a colour), so "Final" made on one
// card can go on any card's files. A file can carry any number of them.

const crypto = require('node:crypto');
const { getPrisma, newId } = require('../assets/db');
const bucket = require('../bucket');

const LIMITS = { bytes: 200 * 1024 * 1024, bytesInDb: 10 * 1024 * 1024, name: 160, perCard: 500, tagName: 32, tags: 100 };
const TAG_COLORS = ['slate', 'red', 'orange', 'amber', 'green', 'teal', 'blue', 'violet', 'pink'];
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
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "BoardFileTag" (
    "id" TEXT PRIMARY KEY, "name" TEXT NOT NULL, "color" TEXT NOT NULL, "createdAt" TIMESTAMP NOT NULL DEFAULT now())`);
  await prisma.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "BoardFileTag_name" ON "BoardFileTag" (lower(name))`);
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "BoardCardFileTag" (
    "fileId" TEXT NOT NULL, "tagId" TEXT NOT NULL, PRIMARY KEY ("fileId", "tagId"))`);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "BoardCardFileTag_tag" ON "BoardCardFileTag" ("tagId")`);
  ready.add(prisma);
}

/** A file name as people typed it: no folders, no control characters, not empty, not too long. */
function cleanName(name) {
  const n = String(name ?? '').replace(/[\\/]/g, '-').replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
  if (!n) throw new CardFileError(400, 'Give the file a name');
  if (n.length > LIMITS.name) throw new CardFileError(400, `Keep the name under ${LIMITS.name} characters`);
  return n;
}

const view = (r, tags = []) => ({ id: r.id, name: r.name, mime: r.mime, size: Number(r.size), by: r.by || null, tags, createdAt: r.createdAt, updatedAt: r.updatedAt });

/** The tag ids on each of these files, by file id. */
async function tagsOf(ids, prisma) {
  const out = new Map(ids.map(id => [id, []]));
  if (!ids.length) return out;
  const rows = await prisma.$queryRawUnsafe(`SELECT ft."fileId", ft."tagId" FROM "BoardCardFileTag" ft JOIN "BoardFileTag" t ON t.id = ft."tagId"
    WHERE ft."fileId" = ANY($1::text[]) ORDER BY lower(t.name)`, ids);
  for (const r of rows) out.get(r.fileId)?.push(r.tagId);
  return out;
}
async function one(id, prisma) {
  const [r] = await prisma.$queryRawUnsafe(`SELECT * FROM "BoardCardFile" WHERE id = $1`, id);
  return view(r, (await tagsOf([id], prisma)).get(id));
}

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
  const rows = await prisma.$queryRawUnsafe(`SELECT id, name, mime, size, by, "createdAt", "updatedAt" FROM "BoardCardFile"
    WHERE "cardId" = $1 ORDER BY "createdAt" DESC, name`, card);
  const tags = await tagsOf(rows.map(r => r.id), prisma);
  return rows.map(r => view(r, tags.get(r.id)));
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
  return one(id, prisma);
}

async function rename(ref, id, name, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const r = await row(ref, id, prisma);
  await prisma.$executeRawUnsafe(`UPDATE "BoardCardFile" SET name = $1, "updatedAt" = now() WHERE id = $2`, cleanName(name), r.id);
  return one(r.id, prisma);
}

/** Put exactly these tags on a file (ids from the board's tag list). */
async function setTags(ref, id, tagIds, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const r = await row(ref, id, prisma);
  const want = [...new Set((Array.isArray(tagIds) ? tagIds : []).map(String))];
  if (want.length) {
    const known = await prisma.$queryRawUnsafe(`SELECT id FROM "BoardFileTag" WHERE id = ANY($1::text[])`, want);
    if (known.length !== want.length) throw new CardFileError(400, 'One of those tags was just deleted: pick again');
  }
  await prisma.$executeRawUnsafe(`DELETE FROM "BoardCardFileTag" WHERE "fileId" = $1`, r.id);
  for (const t of want) await prisma.$executeRawUnsafe(`INSERT INTO "BoardCardFileTag" ("fileId", "tagId") VALUES ($1, $2)`, r.id, t);
  return one(r.id, prisma);
}

// The board's tag list.
const tagView = r => ({ id: r.id, name: r.name, color: r.color, files: r.files ?? 0 });
function cleanTag({ name, color } = {}, partial = false) {
  const out = {};
  if (!partial || name !== undefined) {
    const n = String(name ?? '').replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
    if (!n) throw new CardFileError(400, 'Give the tag a name');
    if (n.length > LIMITS.tagName) throw new CardFileError(400, `Keep tag names under ${LIMITS.tagName} characters`);
    out.name = n;
  }
  if (!partial || color !== undefined) out.color = TAG_COLORS.includes(color) ? color : TAG_COLORS[0];
  return out;
}
async function sameName(name, except, prisma) {
  const [r] = await prisma.$queryRawUnsafe(`SELECT id FROM "BoardFileTag" WHERE lower(name) = lower($1) AND id <> $2`, name, except || '');
  if (r) throw new CardFileError(409, `There's already a tag called "${name}"`);
}
async function tagList(prisma = getPrisma()) {
  await ensureSchema(prisma);
  return (await prisma.$queryRawUnsafe(`SELECT t.*, (SELECT count(*)::int FROM "BoardCardFileTag" ft WHERE ft."tagId" = t.id) AS files
    FROM "BoardFileTag" t ORDER BY lower(t.name)`)).map(tagView);
}
async function tagAdd(body, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const t = cleanTag(body);
  await sameName(t.name, null, prisma);
  const [{ n }] = await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "BoardFileTag"`);
  if (n >= LIMITS.tags) throw new CardFileError(413, `The board can have up to ${LIMITS.tags} tags`);
  const id = newId();
  await prisma.$executeRawUnsafe(`INSERT INTO "BoardFileTag" (id, name, color) VALUES ($1, $2, $3)`, id, t.name, t.color);
  return tagView({ id, ...t, files: 0 });
}
async function tagEdit(id, body, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const [r] = await prisma.$queryRawUnsafe(`SELECT * FROM "BoardFileTag" WHERE id = $1`, String(id || ''));
  if (!r) throw new CardFileError(404, 'That tag was deleted');
  const t = { ...r, ...cleanTag(body, true) };
  await sameName(t.name, r.id, prisma);
  await prisma.$executeRawUnsafe(`UPDATE "BoardFileTag" SET name = $1, color = $2 WHERE id = $3`, t.name, t.color, r.id);
  return (await tagList(prisma)).find(x => x.id === r.id);
}
/** Delete a tag from the board, and so from every file that had it. The files stay. */
async function tagRemove(id, prisma = getPrisma()) {
  await ensureSchema(prisma);
  await prisma.$executeRawUnsafe(`DELETE FROM "BoardCardFileTag" WHERE "tagId" = $1`, String(id || ''));
  await prisma.$executeRawUnsafe(`DELETE FROM "BoardFileTag" WHERE id = $1`, String(id || ''));
  return { ok: true };
}

async function remove(ref, id, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const r = await row(ref, id, prisma);
  await prisma.$executeRawUnsafe(`DELETE FROM "BoardCardFileTag" WHERE "fileId" = $1`, r.id);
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

module.exports = { LIMITS, TAG_COLORS, CardFileError, ensureSchema, cleanName, list, counts, add, rename, setTags, remove, download, bytes, tagList, tagAdd, tagEdit, tagRemove };
