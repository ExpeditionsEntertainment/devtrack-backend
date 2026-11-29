// The owner's Access tab: every sign-in attempt and every request turned away. The database is PGlite.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PGlite } = require('@electric-sql/pglite');

process.env.TZ = 'UTC';
const A = require('../src/access-log');
const S = require('../src/sessions');

async function createDb() {
  const pg = new PGlite();
  await pg.exec(`SET TIME ZONE 'UTC'`);
  await pg.exec(`CREATE TABLE "User" (id TEXT PRIMARY KEY, name TEXT, email TEXT, role TEXT)`);
  await pg.exec(`INSERT INTO "User" VALUES ('u1', 'Vaayu', 'vaayu@example.test', 'engineer')`);
  return {
    $queryRawUnsafe: async (sql, ...values) => (await pg.query(sql, values)).rows,
    $executeRawUnsafe: async (sql, ...values) => (await pg.query(sql, values)).affectedRows ?? 0,
  };
}
const CHROME_WIN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const req = (ip, path = '/api/auth/login', method = 'POST') => ({ ip, method, originalUrl: path, headers: { 'user-agent': CHROME_WIN } });

test('sign-in attempts are labelled with the account, or kept as unknown with the place', async () => {
  const prisma = await createDb();
  A._reset();
  await A.record(req('81.2.69.142'), { kind: 'signin', userId: 'u1', attempt: 'Vaayu@example.test' }, prisma);
  await A.record(req('8.8.8.8'), { kind: 'signin_failed', userId: 'u1', attempt: 'vaayu@example.test', detail: 'Wrong password' }, prisma);
  await A.record(req('8.8.8.8'), { kind: 'signin_failed', attempt: 'admin@example.test', detail: 'No account with that email' }, prisma);

  const r = await A.list({}, prisma);
  assert.equal(r.events.length, 3);
  const [unknown, wrong, ok] = r.events;
  assert.equal(unknown.userName, null);
  assert.equal(unknown.attempt, 'admin@example.test');
  assert.match(unknown.place, /United States/);
  assert.equal(unknown.ok, false);
  assert.equal(wrong.userName, 'Vaayu');
  assert.equal(wrong.detail, 'Wrong password');
  assert.equal(ok.ok, true);
  assert.equal(ok.attempt, 'vaayu@example.test', 'kept lower case');
  assert.equal(ok.device, 'Chrome on Windows');
  assert.match(ok.place, /United Kingdom/);

  assert.deepEqual(r.last24h, { failedSignIns: 2, unknown: 1, signIns: 1, badIps: 1 });
  assert.equal((await A.list({ filter: 'problems' }, prisma)).events.length, 2);
  assert.equal((await A.list({ user: 'unknown' }, prisma)).events.length, 1);
  assert.equal((await A.list({ user: 'u1' }, prisma)).events.length, 2);
});

test('the same thing again from the same place adds to the count', async () => {
  const prisma = await createDb();
  A._reset();
  for (let i = 0; i < 5; i++) await A.record(req('8.8.8.8', `/api/reports/${i}`, 'GET'), { kind: 'rejected', detail: 'Not signed in' }, prisma);
  await A.record(req('1.1.1.1', '/api/reports', 'GET'), { kind: 'rejected', detail: 'Not signed in' }, prisma);
  const r = await A.list({}, prisma);
  assert.deepEqual(r.events.map(e => e.count), [1, 5]);
});

test('requests turned away anywhere are noted, with whose token it was when that is known', async () => {
  const prisma = await createDb();
  A._reset();
  const { setPrisma } = require('../src/assets/db');
  setPrisma(prisma);
  const turnAway = async (status, locals = {}, extra = {}) => {
    const r = { ...req('8.8.8.8', '/api/expenses', 'GET'), ...extra };
    const res = Object.assign(new EventEmitter(), { statusCode: status, locals });
    A.middleware(r, res, () => {});
    res.emit('finish');
    await new Promise(done => setTimeout(done, 50));
  };
  await turnAway(200);
  await turnAway(403, {}, { user: { id: 'u1' } });
  await turnAway(401, { accessDetail: 'Expired sign-in' }, { accessUserId: 'u1' });
  await turnAway(401, { accessNoted: true });
  const r = await A.list({}, prisma);
  assert.deepEqual(r.events.map(e => [e.kind, e.userName, e.detail]), [['rejected', 'Vaayu', 'Expired sign-in'], ['denied', 'Vaayu', null]]);
});

test('coming back after half an hour is a visit', async () => {
  const prisma = await createDb();
  A._reset();
  S._reset();
  const { setPrisma } = require('../src/assets/db');
  setPrisma(prisma);
  const sid = await S.start({ ip: '8.8.8.8', headers: { 'user-agent': CHROME_WIN } }, 'u1', prisma);
  await prisma.$executeRawUnsafe(`UPDATE "UserSession" SET "lastSeenAt" = now() - interval '2 hours' WHERE id = $1`, sid);
  await S.touch(req('8.8.8.8', '/api/reports', 'GET'), { id: 'u1', sid }, 'tok', prisma);
  S._reset();
  await S.touch(req('8.8.8.8', '/api/reports', 'GET'), { id: 'u1', sid }, 'tok', prisma); // a minute later: same visit
  const r = await A.list({ filter: 'visits' }, prisma);
  assert.equal(r.events.length, 1);
  assert.equal(r.events[0].userName, 'Vaayu');
});
