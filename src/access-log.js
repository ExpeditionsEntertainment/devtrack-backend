// access-log.js
// Every attempt to get into DevTrack, for the owner's Access tab: sign-ins that worked and ones that
// didn't, signing out, opening DevTrack, and requests that were turned away (no token, a bad or expired
// token, a signed-out session, a page the person can't see, too many tries).
//
//   "AccessEvent"  one row per event: when, what, who (the account, when it's known; otherwise the email
//                  that was typed, if any), the IP, its place (looked up offline, see sessions.js), the device,
//                  and the address asked for. The same thing from the same IP within 10 minutes adds to the
//                  row's count instead of adding a row, so a script hammering away is one line, not thousands.
//
// Passwords are never kept, only that one was wrong.

const { getPrisma } = require('./assets/db');
const { place, device } = require('./sessions');

const KEEP_DAYS = 180;
const MERGE_MINUTES = 10;
const KINDS = {
  signin: true, signin_failed: false, signout: true, visit: true,
  rejected: false, denied: false, rate_limited: false,
};

const ready = new WeakSet();
async function ensureSchema(prisma = getPrisma()) {
  if (ready.has(prisma)) return;
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "AccessEvent" ("id" BIGSERIAL PRIMARY KEY,
    "at" TIMESTAMP NOT NULL DEFAULT now(), "lastAt" TIMESTAMP NOT NULL DEFAULT now(), "count" INTEGER NOT NULL DEFAULT 1,
    "kind" TEXT NOT NULL, "ok" BOOLEAN NOT NULL, "userId" TEXT, "attempt" TEXT, "ip" TEXT, "place" TEXT, "device" TEXT,
    "method" TEXT, "path" TEXT, "detail" TEXT)`);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "AccessEvent_at" ON "AccessEvent" ("lastAt" DESC)`);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "AccessEvent_user" ON "AccessEvent" ("userId", "lastAt" DESC)`);
  ready.add(prisma);
}

const ipOf = req => (req.ip || req.socket?.remoteAddress || '').replace(/^::ffff:/, '') || null;
const pathOf = req => String(req.originalUrl || req.url || '').split('?')[0].slice(0, 200) || null;
const cut = (s, n) => (s == null || s === '' ? null : String(s).slice(0, n));

// Recent rows by what they're about, so a repeat adds to the count.
const recent = new Map();

// Note an event. Never throws: keeping the log must not get in the way of the request.
async function record(req, { kind, userId = null, attempt = null, detail = null }, prisma = getPrisma()) {
  try {
    await ensureSchema(prisma);
    const ip = ipOf(req);
    const path = pathOf(req);
    // A token that stopped working is turned away on every call the page makes: one row, not one per address.
    const key = [kind, userId, attempt, ip, kind === 'rejected' ? '' : path, detail].join('|');
    const now = Date.now();
    const hit = recent.get(key);
    if (hit && now - hit.at < MERGE_MINUTES * 60000) {
      const n = await prisma.$executeRawUnsafe(`UPDATE "AccessEvent" SET count = count + 1, "lastAt" = now() WHERE id = $1`, hit.id);
      if (Number(n)) return;
    }
    const ua = String(req.headers?.['user-agent'] || '');
    const where = await place(ip);
    const [row] = await prisma.$queryRawUnsafe(`INSERT INTO "AccessEvent" (kind, ok, "userId", attempt, ip, place, device, method, path, detail)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
    kind, KINDS[kind] !== false, userId, cut(attempt, 120)?.toLowerCase() ?? null, ip, where.place, device(ua), cut(req.method, 10), path, cut(detail, 200));
    if (recent.size > 5000) recent.clear();
    recent.set(key, { id: row.id, at: now });
  } catch (err) {
    console.error('[Access] Keeping an access event failed:', err.message);
  }
}

// Requests that were turned away but not noted where it happened (a 401, 403 or 429 from any route).
function middleware(req, res, next) {
  res.on('finish', () => {
    if (res.locals.accessNoted || ![401, 403, 429].includes(res.statusCode)) return;
    if (req.method === 'OPTIONS') return;
    const kind = res.statusCode === 403 ? 'denied' : res.statusCode === 429 ? 'rate_limited' : 'rejected';
    record(req, { kind, userId: req.user?.id || req.accessUserId || null, detail: res.locals.accessDetail || null });
  });
  next();
}

// The owner's Access tab: newest first, with who each one was.
async function list({ filter = 'all', user = null, before = null, limit = 100 } = {}, prisma = getPrisma(), now = new Date()) {
  await ensureSchema(prisma);
  const where = [];
  const values = [];
  const add = v => { values.push(v); return `$${values.length}`; };
  if (filter === 'problems') where.push('NOT e.ok');
  else if (filter === 'signins') where.push(`e.kind IN ('signin', 'signin_failed', 'signout')`);
  else if (filter === 'visits') where.push(`e.kind = 'visit'`);
  else if (KINDS[filter] !== undefined) where.push(`e.kind = ${add(filter)}`);
  if (user === 'unknown') where.push('e."userId" IS NULL');
  else if (user) where.push(`e."userId" = ${add(user)}`);
  if (before) where.push(`e.id < ${add(Number(before))}`);
  const n = Math.min(300, Math.max(1, Number(limit) || 100));
  const rows = await prisma.$queryRawUnsafe(`SELECT e.*, u.name AS "userName", u.email AS "userEmail", u.role AS "userRole"
    FROM "AccessEvent" e LEFT JOIN "User" u ON u.id = e."userId"
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY e.id DESC LIMIT ${n}`, ...values);
  const events = rows.map(r => ({
    id: String(r.id), at: r.at, lastAt: r.lastAt, count: r.count, kind: r.kind, ok: r.ok,
    userId: r.userId, userName: r.userName || null, userEmail: r.userEmail || null, attempt: r.attempt,
    ip: r.ip, place: r.place, device: r.device, method: r.method, path: r.path, detail: r.detail,
  }));
  const day = new Date(now - 86400000);
  const [s] = await prisma.$queryRawUnsafe(`SELECT
      COALESCE(sum(count) FILTER (WHERE kind = 'signin_failed'), 0)::int AS "failedSignIns",
      COALESCE(sum(count) FILTER (WHERE NOT ok AND "userId" IS NULL), 0)::int AS "unknown",
      COALESCE(sum(count) FILTER (WHERE kind = 'signin'), 0)::int AS "signIns",
      count(DISTINCT ip) FILTER (WHERE NOT ok)::int AS "badIps"
    FROM "AccessEvent" WHERE "lastAt" > $1`, day);
  return { events, last24h: s, next: rows.length === n ? String(rows[rows.length - 1].id) : null };
}

async function cleanup(prisma = getPrisma(), now = new Date()) {
  await ensureSchema(prisma);
  return prisma.$executeRawUnsafe(`DELETE FROM "AccessEvent" WHERE "lastAt" < $1`, new Date(now - KEEP_DAYS * 86400000));
}

module.exports = { ensureSchema, record, middleware, list, cleanup, KINDS, _reset: () => recent.clear() };
