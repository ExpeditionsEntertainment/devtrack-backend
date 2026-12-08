// signin.js
// Signing in with Discord, and who is let in.
//
//   - An account is let in with Discord only when an admin has put that person's Discord ID on it (Admin).
//     Anyone else who signs in with Discord is turned away and noted in the owner's Access tab.
//   - "Discord only" (owner, in Admin) turns email-and-password sign-in off for everyone. Until then both work,
//     so nobody is locked out while IDs are being added.
//   - Private keys are for scripts (the Codex helper): made by the owner for one account, shown once, kept
//     only as a hash, and sent as the bearer token in place of a sign-in.
//
// The flow: the dashboard sends the browser to GET /api/auth/discord?to=<the dashboard page>; Discord sends it
// back to /api/auth/discord/callback; that sends it on to the page with a one-minute, one-use code in the
// part of the address after "#", which never reaches a server; the page swaps the code for a sign-in.

const crypto = require('crypto');
const { getPrisma } = require('./assets/db');

const DISCORD_ID = /^\d{17,20}$/;
const STATE_MINUTES = 10;
const CODE_SECONDS = 60;
const KEY_PREFIX = 'dtk_';

const ready = new WeakSet();
async function ensureSchema(prisma = getPrisma()) {
  if (ready.has(prisma)) return;
  await prisma.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "discordId" TEXT`);
  await prisma.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "User_discordId" ON "User" ("discordId")`);
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "AuthSetting" ("key" TEXT PRIMARY KEY, "value" TEXT NOT NULL,
    "updatedAt" TIMESTAMP NOT NULL DEFAULT now(), "updatedBy" TEXT)`);
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "ApiKey" ("id" TEXT PRIMARY KEY, "userId" TEXT NOT NULL,
    "name" TEXT NOT NULL, "hash" TEXT NOT NULL UNIQUE, "hint" TEXT NOT NULL, "createdAt" TIMESTAMP NOT NULL DEFAULT now(),
    "createdBy" TEXT, "lastUsedAt" TIMESTAMP, "revokedAt" TIMESTAMP)`);
  // The owner's own Discord ID is already known (the personal assistant uses it), so the owner can sign in
  // with Discord straight away.
  const ownerId = String(process.env.PERSONAL_OWNER_DISCORD_ID || '').trim();
  if (DISCORD_ID.test(ownerId)) {
    await prisma.$executeRawUnsafe(`UPDATE "User" SET "discordId" = $1
      WHERE id = (SELECT id FROM "User" WHERE role = 'owner' ORDER BY "createdAt" ASC LIMIT 1)
        AND "discordId" IS NULL AND NOT EXISTS (SELECT 1 FROM "User" WHERE "discordId" = $1)`, ownerId);
  }
  ready.add(prisma);
}

// ── the Discord ID on an account ──

// '' or null clears it; anything else must look like a Discord ID. Returns { value } or { error }.
function cleanDiscordId(raw) {
  if (raw === null || raw === undefined) return { value: null };
  const s = String(raw).trim();
  if (!s) return { value: null };
  if (!DISCORD_ID.test(s)) return { error: 'A Discord ID is 17 to 20 digits (right-click the person in Discord, Copy User ID)' };
  return { value: s };
}

async function setDiscordId(userId, discordId, prisma = getPrisma()) {
  await ensureSchema(prisma);
  try {
    await prisma.$executeRawUnsafe(`UPDATE "User" SET "discordId" = $1 WHERE id = $2`, discordId, userId);
  } catch (err) {
    if (/unique|duplicate/i.test(err.message)) {
      const e = new Error('That Discord ID is already on another account');
      e.status = 409;
      throw e;
    }
    throw err;
  }
}

async function discordIdOf(userId, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const [row] = await prisma.$queryRawUnsafe(`SELECT "discordId" FROM "User" WHERE id = $1`, userId);
  return row?.discordId || null;
}

async function userByDiscordId(discordId, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const [row] = await prisma.$queryRawUnsafe(`SELECT id, email, name, role FROM "User" WHERE "discordId" = $1`, String(discordId));
  return row || null;
}

// ── "Discord only" ──

async function discordOnly(prisma = getPrisma()) {
  await ensureSchema(prisma);
  const [row] = await prisma.$queryRawUnsafe(`SELECT value FROM "AuthSetting" WHERE key = 'discordOnly'`);
  return row?.value === 'true';
}

async function setDiscordOnly(on, by, prisma = getPrisma()) {
  await ensureSchema(prisma);
  await prisma.$executeRawUnsafe(`INSERT INTO "AuthSetting" (key, value, "updatedAt", "updatedBy") VALUES ('discordOnly', $1, now(), $2)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, "updatedAt" = now(), "updatedBy" = EXCLUDED."updatedBy"`, on ? 'true' : 'false', by || null);
}

// ── Discord ──

function discordConfig() {
  const clientId = String(process.env.DISCORD_CLIENT_ID || '').trim();
  const clientSecret = String(process.env.DISCORD_CLIENT_SECRET || '').trim();
  return { clientId, clientSecret, ready: Boolean(clientId && clientSecret) };
}

function redirectUri(req) {
  return process.env.DISCORD_REDIRECT_URI || `${req.protocol}://${req.get('host')}/api/auth/discord/callback`;
}

// Where to send the browser back to: only a page on one of the dashboard sites.
function safeReturn(to, origins) {
  try {
    const url = new URL(String(to || ''));
    if (!origins.includes(url.origin)) return null;
    return url.origin + url.pathname;
  } catch {
    return null;
  }
}

const b64 = buf => Buffer.from(buf).toString('base64url');
const sign = text => crypto.createHmac('sha256', String(process.env.JWT_SECRET || '')).update(text).digest('base64url');

// The state Discord hands back: where to return to, and a nonce that must match the cookie set on this browser,
// so a sign-in started somewhere else can't be finished here.
function makeState(to, now = Date.now()) {
  const nonce = b64(crypto.randomBytes(16));
  const body = b64(JSON.stringify({ to, n: nonce, exp: now + STATE_MINUTES * 60 * 1000 }));
  return { state: `${body}.${sign(body)}`, nonce };
}

// The return page alone (for sending an error back to), and whether the rest checks out.
function readState(state, cookieNonce, now = Date.now()) {
  const [body, sig] = String(state || '').split('.');
  if (!body || !sig) return { ok: false, to: null };
  const expected = sign(body);
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return { ok: false, to: null };
  let data;
  try { data = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return { ok: false, to: null }; }
  if (!data || typeof data.to !== 'string') return { ok: false, to: null };
  if (data.exp < now) return { ok: false, to: data.to, reason: 'expired' };
  if (!cookieNonce || cookieNonce !== data.n) return { ok: false, to: data.to, reason: 'expired' };
  return { ok: true, to: data.to };
}

function authorizeUrl(state, req) {
  const { clientId } = discordConfig();
  const q = new URLSearchParams({ response_type: 'code', client_id: clientId, scope: 'identify', state, redirect_uri: redirectUri(req), prompt: 'none' });
  return `https://discord.com/oauth2/authorize?${q}`;
}

// Swaps Discord's code for who the person is. Only their ID and name are asked for ("identify").
async function discordUser(code, req, fetchImpl = fetch) {
  const { clientId, clientSecret } = discordConfig();
  const tokenRes = await fetchImpl('https://discord.com/api/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code: String(code), redirect_uri: redirectUri(req), client_id: clientId, client_secret: clientSecret }),
  });
  if (!tokenRes.ok) throw new Error(`Discord said ${tokenRes.status} to the code`);
  const { access_token: accessToken } = await tokenRes.json();
  const meRes = await fetchImpl('https://discord.com/api/users/@me', { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!meRes.ok) throw new Error(`Discord said ${meRes.status} to who-is-this`);
  const me = await meRes.json();
  return { id: String(me.id), username: me.username || null, name: me.global_name || me.username || null };
}

// One-use codes that carry a finished sign-in from the callback to the page.
const codes = new Map();
function issueCode(payload, now = Date.now()) {
  for (const [k, v] of codes) if (v.exp < now) codes.delete(k);
  const code = b64(crypto.randomBytes(24));
  codes.set(code, { payload, exp: now + CODE_SECONDS * 1000 });
  return code;
}
function redeemCode(code, now = Date.now()) {
  const hit = codes.get(String(code || ''));
  if (!hit) return null;
  codes.delete(String(code));
  return hit.exp >= now ? hit.payload : null;
}

// ── private keys ──

const hashKey = key => crypto.createHash('sha256').update(String(key)).digest('hex');
const isKey = token => typeof token === 'string' && token.startsWith(KEY_PREFIX);

async function createKey({ userId, name, by }, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const [user] = await prisma.$queryRawUnsafe(`SELECT id, name FROM "User" WHERE id = $1`, userId);
  if (!user) { const e = new Error('No such account'); e.status = 404; throw e; }
  const key = KEY_PREFIX + b64(crypto.randomBytes(32));
  const id = crypto.randomUUID();
  const label = String(name || '').trim().slice(0, 60) || `${user.name}'s key`;
  await prisma.$executeRawUnsafe(`INSERT INTO "ApiKey" (id, "userId", name, hash, hint, "createdBy") VALUES ($1, $2, $3, $4, $5, $6)`,
    id, userId, label, hashKey(key), key.slice(-4), by || null);
  return { key, id };
}

async function listKeys(prisma = getPrisma()) {
  await ensureSchema(prisma);
  return prisma.$queryRawUnsafe(`SELECT k.id, k."userId", u.name AS "userName", k.name, k.hint, k."createdAt", k."createdBy", k."lastUsedAt"
    FROM "ApiKey" k LEFT JOIN "User" u ON u.id = k."userId" WHERE k."revokedAt" IS NULL ORDER BY k."createdAt" DESC`);
}

async function revokeKey(id, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const n = await prisma.$executeRawUnsafe(`UPDATE "ApiKey" SET "revokedAt" = now() WHERE id = $1 AND "revokedAt" IS NULL`, id);
  return n > 0;
}

const lastTouched = new Map();
async function userForKey(key, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const [row] = await prisma.$queryRawUnsafe(`SELECT k.id AS "keyId", u.id, u.email, u.name, u.role
    FROM "ApiKey" k JOIN "User" u ON u.id = k."userId" WHERE k.hash = $1 AND k."revokedAt" IS NULL`, hashKey(key));
  if (!row) return null;
  if (Date.now() - (lastTouched.get(row.keyId) || 0) > 60 * 1000) {
    lastTouched.set(row.keyId, Date.now());
    prisma.$executeRawUnsafe(`UPDATE "ApiKey" SET "lastUsedAt" = now() WHERE id = $1`, row.keyId).catch(() => {});
  }
  return { id: row.id, email: row.email, name: row.name, role: row.role, keyId: row.keyId };
}

module.exports = {
  ensureSchema, cleanDiscordId, setDiscordId, discordIdOf, userByDiscordId,
  discordOnly, setDiscordOnly,
  discordConfig, redirectUri, safeReturn, makeState, readState, authorizeUrl, discordUser, issueCode, redeemCode,
  isKey, createKey, listKeys, revokeKey, userForKey,
  STATE_MINUTES,
  _reset() { codes.clear(); lastTouched.clear(); },
};
