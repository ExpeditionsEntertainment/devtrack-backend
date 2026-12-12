// sessions.js
// Who is signed in to DevTrack, from where, and when they were last on it.
//
//   "UserSession"   one row per sign-in (a JWT carries its id as `sid`): when, the IP, the place the IP is
//                   in (looked up here, offline: the IP never leaves DevTrack), the browser and device, and
//                   when it was last used. Signing out ends it; an admin can end it too, and then that
//                   token stops working.
//
// Tokens made before this (no `sid`) are tracked from the first time they're seen, keyed by a hash of
// the token, so they show up too ("signed in before sign-ins were kept").
//
// The place comes from GeoLite2 (MaxMind, via @ip-location-db): good to the city most of the time,
// only the country sometimes, and a VPN shows the VPN's place.

const crypto = require('crypto');
const { getPrisma } = require('./assets/db');

const ACTIVE_MINUTES = 15;         // used in the last 15 minutes: "active now"
const TOUCH_EVERY = 60 * 1000;     // write "last used" at most once a minute per session
const VISIT_GAP = 30 * 60 * 1000;  // back after 30 quiet minutes: a new visit, in the owner's Access tab
const TOKEN_DAYS = 7;              // how long a token lasts (auth.js signs them for 7d)
const KEEP_DAYS = 180;             // sign-ins older than this are cleared

const ready = new WeakSet();
async function ensureSchema(prisma = getPrisma()) {
  if (ready.has(prisma)) return;
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "UserSession" ("id" TEXT PRIMARY KEY, "userId" TEXT NOT NULL,
    "signedIn" BOOLEAN NOT NULL DEFAULT true, "createdAt" TIMESTAMP NOT NULL DEFAULT now(), "lastSeenAt" TIMESTAMP NOT NULL DEFAULT now(),
    "expiresAt" TIMESTAMP, "ip" TEXT, "lastIp" TEXT, "place" TEXT, "lastPlace" TEXT, "timezone" TEXT, "userAgent" TEXT, "device" TEXT,
    "endedAt" TIMESTAMP, "endedBy" TEXT, "requests" INTEGER NOT NULL DEFAULT 0)`);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "UserSession_user" ON "UserSession" ("userId", "lastSeenAt")`);
  ready.add(prisma);
}

// ── where and what ──

let reader = null;
let readerFailed = false;
async function place(ip) {
  if (!ip || readerFailed) return { place: null, timezone: null };
  const addr = String(ip).replace(/^::ffff:/, '');
  if (/^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1$|fc|fd|fe80)/i.test(addr)) return { place: 'Local network', timezone: null };
  try {
    if (!reader) {
      const maxmind = require('maxmind');
      const v4 = await maxmind.open(require.resolve('@ip-location-db/geolite2-city-mmdb/geolite2-city-ipv4.mmdb'));
      const v6 = await maxmind.open(require.resolve('@ip-location-db/geolite2-city-mmdb/geolite2-city-ipv6.mmdb'));
      reader = { v4, v6 };
    }
    const hit = (addr.includes(':') ? reader.v6 : reader.v4).get(addr);
    if (!hit) return { place: null, timezone: null };
    const country = countryName(hit.country_code);
    return { place: [hit.city, hit.state1, country].filter(Boolean).join(', ') || null, timezone: hit.timezone || null };
  } catch (err) {
    readerFailed = true;
    console.error('[Sessions] Looking up places failed:', err.message);
    return { place: null, timezone: null };
  }
}
function countryName(code) {
  if (!code) return null;
  try { return new Intl.DisplayNames(['en'], { type: 'region' }).of(code); } catch { return code; }
}

// "Chrome on Windows", "Safari on iPhone"...
function device(ua) {
  const s = String(ua || '');
  if (!s) return null;
  const browser = /Edg\//.test(s) ? 'Edge' : /OPR\/|Opera/.test(s) ? 'Opera' : /Firefox\//.test(s) ? 'Firefox'
    : /Chrome\//.test(s) ? 'Chrome' : /Safari\//.test(s) ? 'Safari' : /node|axios|curl/i.test(s) ? 'A script' : 'A browser';
  const os = /iPhone/.test(s) ? 'iPhone' : /iPad/.test(s) ? 'iPad' : /Android/.test(s) ? 'Android' : /Windows/.test(s) ? 'Windows'
    : /Mac OS X|Macintosh/.test(s) ? 'Mac' : /CrOS/.test(s) ? 'ChromeOS' : /Linux/.test(s) ? 'Linux' : null;
  return os ? `${browser} on ${os}` : browser;
}

const ipOf = req => (req.ip || req.socket?.remoteAddress || '').replace(/^::ffff:/, '') || null;
const legacyId = token => 'tok_' + crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 32);

// ── signing in and out ──

// A new sign-in: its id goes in the token as `sid`.
async function start(req, userId, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const id = crypto.randomUUID();
  const ip = ipOf(req);
  const where = await place(ip);
  const ua = String(req.headers?.['user-agent'] || '').slice(0, 400) || null;
  await prisma.$executeRawUnsafe(`INSERT INTO "UserSession" (id, "userId", "expiresAt", ip, "lastIp", place, "lastPlace", timezone, "userAgent", device, requests)
    VALUES ($1, $2, $3, $4, $4, $5, $5, $6, $7, $8, 1)`,
  id, userId, new Date(Date.now() + TOKEN_DAYS * 86400000), ip, where.place, where.timezone, ua, device(ua));
  return id;
}

async function end(sid, by, prisma = getPrisma()) {
  if (!sid) return false;
  await ensureSchema(prisma);
  const n = await prisma.$executeRawUnsafe(`UPDATE "UserSession" SET "endedAt" = now(), "endedBy" = $2 WHERE id = $1 AND "endedAt" IS NULL`, sid, by || null);
  ended.add(sid);
  return Number(n) > 0;
}

/** Signs someone out everywhere. */
async function endAll(userId, by, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const rows = await prisma.$queryRawUnsafe(`SELECT id FROM "UserSession" WHERE "userId" = $1 AND "endedAt" IS NULL`, userId);
  for (const r of rows) await end(r.id, by, prisma);
  return rows.length;
}

// Ended sessions, kept in memory so checking a request costs nothing. Loaded once, then added to.
const ended = new Set();
let endedLoaded = null;
function loadEnded(prisma) {
  if (!endedLoaded) {
    endedLoaded = ensureSchema(prisma)
      .then(() => prisma.$queryRawUnsafe(`SELECT id FROM "UserSession" WHERE "endedAt" IS NOT NULL AND ("expiresAt" IS NULL OR "expiresAt" > now())`))
      .then(rows => rows.forEach(r => ended.add(r.id)))
      .catch(err => { endedLoaded = null; console.error('[Sessions] Loading ended sessions failed:', err.message); });
  }
  return endedLoaded;
}

// The id a request's session goes by: the token's `sid`, or a hash of an older token.
const sidOf = (decoded, token) => decoded?.sid || legacyId(token);

// Is this session signed out? (Checked on every signed-in request.)
async function isEnded(sid, prisma = getPrisma()) {
  await loadEnded(prisma);
  return ended.has(sid);
}

// A signed-in request: notes when and from where, at most once a minute per session.
const touched = new Map();
async function touch(req, decoded, token, prisma = getPrisma()) {
  const sid = sidOf(decoded, token);
  const now = Date.now();
  const last = touched.get(sid) || 0;
  touched.set(sid, last && now - last < TOUCH_EVERY ? last : now);
  if (last && now - last < TOUCH_EVERY) return;
  if (touched.size > 5000) touched.clear();
  try {
    await ensureSchema(prisma);
    const ip = ipOf(req);
    const ua = String(req.headers?.['user-agent'] || '').slice(0, 400) || null;
    const updated = await prisma.$queryRawUnsafe(`WITH old AS (SELECT "lastSeenAt" FROM "UserSession" WHERE id = $1)
      UPDATE "UserSession" SET "lastSeenAt" = now(), requests = requests + 1,
      "lastIp" = $2, "lastPlace" = CASE WHEN "lastIp" IS DISTINCT FROM $2 THEN NULL ELSE "lastPlace" END WHERE id = $1
      RETURNING (SELECT "lastSeenAt" FROM old) AS prev`, sid, ip);
    const visit = detail => require('./access-log').record(req, { kind: 'visit', userId: decoded.id, detail }, prisma);
    if (!updated.length) {
      await visit('Already signed in when first seen');
      // An older token (or one from before this was kept): start tracking it now.
      const where = await place(ip);
      await prisma.$executeRawUnsafe(`INSERT INTO "UserSession" (id, "userId", "signedIn", "createdAt", "expiresAt", ip, "lastIp", place, "lastPlace", timezone, "userAgent", device, requests)
        VALUES ($1, $2, false, now(), $3, $4, $4, $5, $5, $6, $7, $8, 1) ON CONFLICT (id) DO NOTHING`,
      sid, decoded.id, decoded.exp ? new Date(decoded.exp * 1000) : null, ip, where.place, where.timezone, ua, device(ua));
    } else {
      if (updated[0].prev && now - new Date(updated[0].prev) > VISIT_GAP) await visit(null);
      const [row] = await prisma.$queryRawUnsafe(`SELECT "lastPlace", "lastIp" FROM "UserSession" WHERE id = $1`, sid);
      if (row && !row.lastPlace && row.lastIp) {
        const where = await place(row.lastIp);
        await prisma.$executeRawUnsafe(`UPDATE "UserSession" SET "lastPlace" = $2 WHERE id = $1`, sid, where.place);
      }
    }
  } catch (err) {
    console.error('[Sessions] Noting a request failed:', err.message);
  }
}

// ── reading them back ──

function view(s, now, currentSid) {
  const expired = s.expiresAt && new Date(s.expiresAt) <= now;
  const state = s.endedAt ? 'signed_out' : expired ? 'expired' : (now - new Date(s.lastSeenAt)) <= ACTIVE_MINUTES * 60000 ? 'active' : 'idle';
  return {
    id: s.id, state, current: s.id === currentSid, signedIn: s.signedIn,
    at: s.createdAt, lastSeenAt: s.lastSeenAt, expiresAt: s.expiresAt, endedAt: s.endedAt, endedBy: s.endedBy,
    ip: s.ip, place: s.place, lastIp: s.lastIp !== s.ip ? s.lastIp : null, lastPlace: s.lastIp !== s.ip ? s.lastPlace : null,
    timezone: s.timezone, device: s.device, userAgent: s.userAgent, requests: s.requests,
  };
}

// Every user's latest: last seen, where from, and how many sessions are open now. For the Admin list.
async function summary(prisma = getPrisma(), now = new Date()) {
  await ensureSchema(prisma);
  const rows = await prisma.$queryRawUnsafe(`SELECT DISTINCT ON ("userId") "userId", "lastSeenAt", COALESCE("lastPlace", place) AS place, device
    FROM "UserSession" ORDER BY "userId", "lastSeenAt" DESC`);
  const open = await prisma.$queryRawUnsafe(`SELECT "userId", count(*)::int AS n FROM "UserSession"
    WHERE "endedAt" IS NULL AND ("expiresAt" IS NULL OR "expiresAt" > $1) AND "lastSeenAt" > $2 GROUP BY "userId"`,
  now, new Date(now - ACTIVE_MINUTES * 60000));
  const logins = await prisma.$queryRawUnsafe(`SELECT DISTINCT ON ("userId") "userId", "createdAt" FROM "UserSession"
    WHERE "signedIn" ORDER BY "userId", "createdAt" DESC`);
  const out = {};
  for (const r of rows) out[r.userId] = { lastSeenAt: r.lastSeenAt, place: r.place, device: r.device, activeNow: 0, lastSignIn: null };
  for (const r of open) if (out[r.userId]) out[r.userId].activeNow = r.n;
  for (const r of logins) if (out[r.userId]) out[r.userId].lastSignIn = r.createdAt;
  return out;
}

// One user's sessions, newest first.
async function ofUser(userId, { currentSid, limit = 50 } = {}, prisma = getPrisma(), now = new Date()) {
  await ensureSchema(prisma);
  const rows = await prisma.$queryRawUnsafe(`SELECT * FROM "UserSession" WHERE "userId" = $1 ORDER BY "lastSeenAt" DESC LIMIT ${Math.min(200, Number(limit) || 50)}`, userId);
  const list = rows.map(s => view(s, now, currentSid));
  return { sessions: list, activeNow: list.filter(s => s.state === 'active').length, open: list.filter(s => s.state === 'active' || s.state === 'idle').length };
}

async function cleanup(prisma = getPrisma(), now = new Date()) {
  await ensureSchema(prisma);
  return prisma.$executeRawUnsafe(`DELETE FROM "UserSession" WHERE "lastSeenAt" < $1`, new Date(now - KEEP_DAYS * 86400000));
}

module.exports = { ensureSchema, start, end, endAll, touch, isEnded, sidOf, summary, ofUser, cleanup, device, place, ACTIVE_MINUTES, _reset: () => { ended.clear(); endedLoaded = null; touched.clear(); } };
