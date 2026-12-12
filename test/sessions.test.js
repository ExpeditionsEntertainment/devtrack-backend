// Sign-ins: when and where each person signed in, which sessions are open, and signing one out.
// The database is PGlite.

const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');

process.env.TZ = 'UTC';
const S = require('../src/sessions');

async function createDb() {
  const pg = new PGlite();
  await pg.exec(`SET TIME ZONE 'UTC'`);
  return {
    $queryRawUnsafe: async (sql, ...values) => (await pg.query(sql, values)).rows,
    $executeRawUnsafe: async (sql, ...values) => (await pg.query(sql, values)).affectedRows ?? 0,
  };
}

const CHROME_WIN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const SAFARI_IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const req = (ip, ua) => ({ ip, headers: { 'user-agent': ua } });

test('the device reads as a browser on a system', () => {
  assert.equal(S.device(CHROME_WIN), 'Chrome on Windows');
  assert.equal(S.device(SAFARI_IPHONE), 'Safari on iPhone');
  assert.equal(S.device('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36 Edg/140.0'), 'Edge on Mac');
  assert.equal(S.device(''), null);
});

test('the place is looked up from the IP, offline', async () => {
  assert.match((await S.place('81.2.69.142')).place, /United Kingdom/);
  assert.equal((await S.place('192.168.1.20')).place, 'Local network');
  assert.equal((await S.place(null)).place, null);
});

test('a sign-in is kept with where and what; requests keep it active; signing out ends it', async () => {
  const prisma = await createDb();
  S._reset();
  const sid = await S.start(req('81.2.69.142', CHROME_WIN), 'u1', prisma);
  const phone = await S.start(req('192.168.1.20', SAFARI_IPHONE), 'u1', prisma);
  let r = await S.ofUser('u1', { currentSid: sid }, prisma);
  assert.equal(r.sessions.length, 2);
  const web = r.sessions.find(s => s.id === sid);
  assert.equal(web.state, 'active');
  assert.equal(web.current, true);
  assert.equal(web.device, 'Chrome on Windows');
  assert.match(web.place, /United Kingdom/);
  assert.equal(r.activeNow, 2);

  // A request from somewhere else: noted as where it was last used.
  await S.touch(req('8.8.8.8', CHROME_WIN), { id: 'u1', sid }, 'token-a', prisma);
  r = await S.ofUser('u1', {}, prisma);
  assert.equal(r.sessions.find(s => s.id === sid).lastIp, '8.8.8.8');
  assert.match(r.sessions.find(s => s.id === sid).lastPlace, /United States/);

  // Quiet for an hour: idle, not active.
  const later = new Date(Date.now() + 60 * 60000);
  r = await S.ofUser('u1', {}, prisma, later);
  assert.deepEqual(r.sessions.map(s => s.state), ['idle', 'idle']);
  assert.equal(r.open, 2);

  // An admin signs the phone out: it shows as signed out, and its token is refused from then on.
  assert.equal(await S.end(phone, 'Alex', prisma), true);
  assert.equal(await S.isEnded(phone, prisma), true);
  assert.equal(await S.isEnded(sid, prisma), false);
  r = await S.ofUser('u1', {}, prisma);
  assert.equal(r.sessions.find(s => s.id === phone).state, 'signed_out');
  assert.equal(r.sessions.find(s => s.id === phone).endedBy, 'Alex');
  // Still refused after a restart (loaded back from the database).
  S._reset();
  assert.equal(await S.isEnded(phone, prisma), true);

  const all = await S.summary(prisma);
  assert.equal(all.u1.activeNow, 1);
  assert.ok(all.u1.lastSignIn);
});

test('a token from before sign-ins were kept is tracked from the first time it is seen', async () => {
  const prisma = await createDb();
  S._reset();
  const decoded = { id: 'u2', exp: Math.floor(Date.now() / 1000) + 3600 };
  await S.touch(req('81.2.69.142', SAFARI_IPHONE), decoded, 'old-token', prisma);
  const r = await S.ofUser('u2', {}, prisma);
  assert.equal(r.sessions.length, 1);
  assert.equal(r.sessions[0].signedIn, false, 'not a sign-in we saw');
  assert.equal(r.sessions[0].id, S.sidOf(decoded, 'old-token'));
  assert.equal(r.sessions[0].device, 'Safari on iPhone');
  const all = await S.summary(prisma);
  assert.equal(all.u2.lastSignIn, null);
  assert.equal(all.u2.activeNow, 1);
});

test('sign-ins older than half a year are cleared', async () => {
  const prisma = await createDb();
  S._reset();
  const old = await S.start(req('8.8.8.8', CHROME_WIN), 'u3', prisma);
  await S.start(req('8.8.8.8', CHROME_WIN), 'u3', prisma);
  await prisma.$executeRawUnsafe(`UPDATE "UserSession" SET "lastSeenAt" = now() - interval '200 days' WHERE id = $1`, old);
  assert.equal(Number(await S.cleanup(prisma)), 1);
  assert.equal((await S.ofUser('u3', {}, prisma)).sessions.length, 1);
});

test('signing someone out everywhere ends all of their sessions and nobody else\'s', async () => {
  const db = await createDb();
  S._reset();
  const mine = [await S.start(req('127.0.0.1', CHROME_WIN), 'a', db), await S.start(req('127.0.0.1', SAFARI_IPHONE), 'a', db)];
  const other = await S.start(req('127.0.0.1', CHROME_WIN), 'b', db);
  assert.equal(await S.endAll('a', 'Olive', db), 2);
  for (const sid of mine) assert.equal(await S.isEnded(sid, db), true);
  assert.equal(await S.isEnded(other, db), false);
});
