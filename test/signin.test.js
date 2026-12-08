// Signing in with Discord, the allow list, "Discord only" and private keys. The database is PGlite.

const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');

process.env.JWT_SECRET = 'test-secret';
process.env.PERSONAL_OWNER_DISCORD_ID = '111111111111111111';
const S = require('../src/signin');

async function createDb() {
  const pg = new PGlite();
  await pg.exec(`CREATE TABLE "User" (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL,
    "createdAt" TIMESTAMP NOT NULL DEFAULT now());
    INSERT INTO "User" (id, email, name, role, "createdAt") VALUES
      ('owner', 'o@x.test', 'Olive', 'owner', '2026-01-01'),
      ('eng', 'e@x.test', 'Eli', 'engineer', '2026-02-01'),
      ('bot', 'b@x.test', 'Junior', 'engineer', '2026-03-01');`);
  return {
    $queryRawUnsafe: async (sql, ...values) => (await pg.query(sql, values)).rows,
    $executeRawUnsafe: async (sql, ...values) => (await pg.query(sql, values)).affectedRows ?? 0,
  };
}

test('the owner gets their known Discord ID; others start with none', async () => {
  const db = await createDb();
  assert.equal(await S.discordIdOf('owner', db), '111111111111111111');
  assert.equal(await S.discordIdOf('eng', db), null);
  assert.equal((await S.userByDiscordId('111111111111111111', db)).name, 'Olive');
});

test('a Discord ID must be 17 to 20 digits, and only on one account', async () => {
  const db = await createDb();
  assert.deepEqual(S.cleanDiscordId(' 222222222222222222 '), { value: '222222222222222222' });
  assert.deepEqual(S.cleanDiscordId(''), { value: null });
  assert.ok(S.cleanDiscordId('eli#1234').error);
  assert.ok(S.cleanDiscordId('1234').error);
  await S.setDiscordId('eng', '222222222222222222', db);
  assert.equal((await S.userByDiscordId('222222222222222222', db)).id, 'eng');
  await assert.rejects(S.setDiscordId('bot', '222222222222222222', db), err => err.status === 409);
  await S.setDiscordId('eng', null, db);
  assert.equal(await S.userByDiscordId('222222222222222222', db), null);
  assert.equal(await S.userByDiscordId('999999999999999999', db), null);
});

test('"Discord only" is off until the owner turns it on', async () => {
  const db = await createDb();
  assert.equal(await S.discordOnly(db), false);
  await S.setDiscordOnly(true, 'Olive', db);
  assert.equal(await S.discordOnly(db), true);
  await S.setDiscordOnly(false, 'Olive', db);
  assert.equal(await S.discordOnly(db), false);
});

test('a private key stands for its account until it is removed; only its hash is kept', async () => {
  const db = await createDb();
  S._reset();
  const { key, id } = await S.createKey({ userId: 'bot', name: 'Codex Mac', by: 'Olive' }, db);
  assert.ok(S.isKey(key));
  assert.ok(!S.isKey('eyJhbGciOi.jwt.token'));
  const stored = await db.$queryRawUnsafe(`SELECT hash, hint FROM "ApiKey"`);
  assert.notEqual(stored[0].hash, key);
  assert.equal(stored[0].hint, key.slice(-4));
  assert.equal((await S.userForKey(key, db)).name, 'Junior');
  assert.equal(await S.userForKey(key + 'x', db), null);
  const listed = await S.listKeys(db);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].userName, 'Junior');
  assert.equal(listed[0].hash, undefined);
  assert.equal(await S.revokeKey(id, db), true);
  assert.equal(await S.userForKey(key, db), null);
  assert.equal((await S.listKeys(db)).length, 0);
  await assert.rejects(S.createKey({ userId: 'nobody' }, db), err => err.status === 404);
});

test('the return page must be on a dashboard site', () => {
  const origins = ['https://aedevtrack.netlify.app', 'https://aedevtrack-next.netlify.app'];
  assert.equal(S.safeReturn('https://aedevtrack.netlify.app/assets/?x=1#y', origins), 'https://aedevtrack.netlify.app/assets/');
  assert.equal(S.safeReturn('https://evil.example/', origins), null);
  assert.equal(S.safeReturn('https://aedevtrack.netlify.app.evil.example/', origins), null);
  assert.equal(S.safeReturn('javascript:alert(1)', origins), null);
  assert.equal(S.safeReturn('', origins), null);
});

test('the state checks out only with its own cookie, untouched and in time', () => {
  const now = Date.parse('2026-12-08T12:00:00Z');
  const { state, nonce } = S.makeState('https://aedevtrack.netlify.app/', now);
  assert.deepEqual(S.readState(state, nonce, now + 1000), { ok: true, to: 'https://aedevtrack.netlify.app/' });
  assert.equal(S.readState(state, 'other', now).ok, false);
  assert.equal(S.readState(state, undefined, now).ok, false);
  assert.equal(S.readState(state, nonce, now + 11 * 60 * 1000).reason, 'expired');
  const [body, sig] = state.split('.');
  const forged = Buffer.from(JSON.stringify({ to: 'https://evil.example/', n: nonce, exp: now + 60000 })).toString('base64url');
  assert.deepEqual(S.readState(`${forged}.${sig}`, nonce, now), { ok: false, to: null });
  assert.equal(S.readState(`${body}.x${sig.slice(1)}`, nonce, now).ok, false);
  assert.equal(S.readState('junk', nonce, now).ok, false);
});

test('a sign-in code works once, for a minute', () => {
  S._reset();
  const now = Date.now();
  const code = S.issueCode({ token: 't' }, now);
  assert.deepEqual(S.redeemCode(code, now + 1000), { token: 't' });
  assert.equal(S.redeemCode(code, now + 1000), null);
  const late = S.issueCode({ token: 't' }, now);
  assert.equal(S.redeemCode(late, now + 61 * 1000), null);
  assert.equal(S.redeemCode('', now), null);
});

test('Discord is asked who the person is with the code, and only for "identify"', async () => {
  process.env.DISCORD_CLIENT_ID = 'cid';
  process.env.DISCORD_CLIENT_SECRET = 'secret';
  const req = { protocol: 'https', get: () => 'api.example' };
  assert.match(S.authorizeUrl('st', req), /scope=identify&/);
  assert.match(S.authorizeUrl('st', req), /redirect_uri=https%3A%2F%2Fapi\.example%2Fapi%2Fauth%2Fdiscord%2Fcallback/);
  const calls = [];
  const fakeFetch = async (url, opts) => {
    calls.push({ url, opts });
    if (url.endsWith('/oauth2/token')) return { ok: true, json: async () => ({ access_token: 'at' }) };
    return { ok: true, json: async () => ({ id: '333333333333333333', username: 'kiko', global_name: 'Kiko' }) };
  };
  assert.deepEqual(await S.discordUser('abc', req, fakeFetch), { id: '333333333333333333', username: 'kiko', name: 'Kiko' });
  assert.equal(calls[0].opts.body.get('code'), 'abc');
  assert.equal(calls[1].opts.headers.Authorization, 'Bearer at');
  await assert.rejects(S.discordUser('bad', req, async () => ({ ok: false, status: 400 })));
  delete process.env.DISCORD_CLIENT_ID;
  delete process.env.DISCORD_CLIENT_SECRET;
  assert.equal(S.discordConfig().ready, false);
});
