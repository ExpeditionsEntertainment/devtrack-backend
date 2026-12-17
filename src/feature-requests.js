// feature-requests.js
// Feature requests: anyone signed in can send one from the button on every page (words, and
// a few pictures); admins see them all on the Admin page and mark where each one stands.
// Everyone can look back at their own requests and see where each one stands.
//
// Pictures are kept with the request as data URLs, the way the Whiteboard keeps its pictures,
// so there is nothing else to set up. Only raster images: an SVG can carry script.

const { getPrisma, newId } = require('./assets/db');

const LIMITS = {
  text: 4000,
  images: 4,
  imageBytes: 3 * 1024 * 1024,
  perDay: 20,
};
const IMAGE = /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;
const STATUSES = ['new', 'planned', 'done', 'declined'];

class RequestError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const ready = new WeakSet();
async function ensureSchema(prisma = getPrisma()) {
  if (ready.has(prisma)) return;
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "FeatureRequest" (
    "id" TEXT PRIMARY KEY,
    "text" TEXT NOT NULL,
    "images" JSONB NOT NULL DEFAULT '[]'::jsonb,
    "page" TEXT,
    "userId" TEXT,
    "userName" TEXT,
    "status" TEXT NOT NULL DEFAULT 'new',
    "statusBy" TEXT,
    "createdAt" TIMESTAMP NOT NULL DEFAULT now(),
    "updatedAt" TIMESTAMP NOT NULL DEFAULT now()
  )`);
  ready.add(prisma);
}

const json = v => (typeof v === 'string' ? JSON.parse(v) : v);
const bytesOf = dataURL => Math.floor((dataURL.length - dataURL.indexOf(',') - 1) * 3 / 4);

const view = r => ({
  id: r.id, text: r.text, page: r.page || null, userId: r.userId || null, userName: r.userName || 'Someone',
  status: r.status, statusBy: r.statusBy || null, images: (json(r.images) || []).length,
  createdAt: r.createdAt, updatedAt: r.updatedAt,
});

/** A new request from user: { text, images: [dataURL], page }. */
async function create(user, { text, images = [], page } = {}, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const words = String(text ?? '').trim();
  if (!words) throw new RequestError(400, 'Say what you would like added');
  if (words.length > LIMITS.text) throw new RequestError(400, `Keep it under ${LIMITS.text} characters`);
  if (!Array.isArray(images)) throw new RequestError(400, 'images must be a list');
  if (images.length > LIMITS.images) throw new RequestError(400, `Add ${LIMITS.images} pictures at most`);
  for (const img of images) {
    if (typeof img !== 'string' || !IMAGE.test(img)) throw new RequestError(400, 'Pictures must be PNG, JPEG, WebP or GIF');
    if (bytesOf(img) > LIMITS.imageBytes) throw new RequestError(413, 'One of the pictures is too big. Try a smaller one.');
  }
  const [{ n }] = await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "FeatureRequest" WHERE "userId" = $1 AND "createdAt" > now() - interval '1 day'`, String(user?.id || ''));
  if (n >= LIMITS.perDay) throw new RequestError(429, 'That is a lot of requests for one day. Try again tomorrow.');
  const id = newId();
  const where = typeof page === 'string' && page.startsWith('/') ? page.slice(0, 200) : null;
  await prisma.$executeRawUnsafe(`INSERT INTO "FeatureRequest" (id, text, images, page, "userId", "userName") VALUES ($1, $2, $3::jsonb, $4, $5, $6)`,
    id, words, JSON.stringify(images), where, user?.id ? String(user.id) : null, user?.name || user?.email || null);
  const [r] = await prisma.$queryRawUnsafe(`SELECT * FROM "FeatureRequest" WHERE id = $1`, id);
  return view(r);
}

/** Every request, newest first, without its pictures (images is how many there are). */
async function list(prisma = getPrisma()) {
  await ensureSchema(prisma);
  const rows = await prisma.$queryRawUnsafe(`SELECT * FROM "FeatureRequest" ORDER BY "createdAt" DESC LIMIT 1000`);
  return rows.map(view);
}

/** The requests one person sent, newest first, without pictures. */
async function mine(user, prisma = getPrisma()) {
  await ensureSchema(prisma);
  if (!user?.id) return [];
  const rows = await prisma.$queryRawUnsafe(`SELECT * FROM "FeatureRequest" WHERE "userId" = $1 ORDER BY "createdAt" DESC LIMIT 200`, String(user.id));
  return rows.map(view);
}

/** A request's pictures; with ownerId, only if that person sent it (anyone else gets 404). */
async function images(id, prisma = getPrisma(), ownerId = null) {
  await ensureSchema(prisma);
  const [r] = await prisma.$queryRawUnsafe(`SELECT images FROM "FeatureRequest" WHERE id = $1${ownerId === null ? '' : ' AND "userId" = $2'}`,
    ...[String(id || ''), ...(ownerId === null ? [] : [String(ownerId)])]);
  if (!r) throw new RequestError(404, 'No such request');
  return json(r.images) || [];
}

async function setStatus(user, id, status, prisma = getPrisma()) {
  await ensureSchema(prisma);
  if (!STATUSES.includes(status)) throw new RequestError(400, `status must be one of: ${STATUSES.join(', ')}`);
  const rows = await prisma.$queryRawUnsafe(`UPDATE "FeatureRequest" SET status = $2, "statusBy" = $3, "updatedAt" = now() WHERE id = $1 RETURNING *`,
    String(id || ''), status, user?.name || null);
  if (!rows.length) throw new RequestError(404, 'No such request');
  return view(rows[0]);
}

async function remove(id, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const n = await prisma.$executeRawUnsafe(`DELETE FROM "FeatureRequest" WHERE id = $1`, String(id || ''));
  if (!n) throw new RequestError(404, 'No such request');
}

module.exports = { LIMITS, STATUSES, RequestError, ensureSchema, create, list, mine, images, setStatus, remove };
