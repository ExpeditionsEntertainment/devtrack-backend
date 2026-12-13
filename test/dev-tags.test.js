const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const devTags = require('../src/dev-tags');

async function createDb() {
  const pg = new PGlite();
  const prisma = {
    $queryRawUnsafe: async (sql, ...values) => (await pg.query(sql, values)).rows,
    $executeRawUnsafe: async (sql, ...values) => (await pg.query(sql, values)).affectedRows ?? 0,
  };
  await pg.exec(`CREATE TABLE "Report" ("id" TEXT PRIMARY KEY, "discordThreadId" TEXT);
    INSERT INTO "Report" VALUES ('r1','t1'), ('r2','t2'), ('r3', NULL);`);
  return prisma;
}

test('dev tags are saved per forum post, and only changes are reported', async () => {
  const prisma = await createDb();
  assert.deepEqual(await devTags.setForThreads(prisma, [{ threadId: 't1', devTags: ['Ricky', 'Bryan', 'Ricky', ' '] }, { threadId: 't9', devTags: ['Yose'] }]), ['r1']);
  const tagsOf = async id => (await prisma.$queryRawUnsafe(`SELECT "devTags" FROM "Report" WHERE id = $1`, id))[0].devTags;
  assert.deepEqual(await tagsOf('r1'), ['Bryan', 'Ricky']);
  assert.deepEqual(await tagsOf('r2'), []);
  // Same tags again: nothing changes. Removing them all clears the list.
  assert.deepEqual(await devTags.setForThreads(prisma, [{ threadId: 't1', devTags: ['Ricky', 'Bryan'] }]), []);
  assert.deepEqual(await devTags.setForThreads(prisma, [{ threadId: 't1', devTags: [] }, { threadId: '', devTags: ['Vaayu'] }]), ['r1']);
  assert.deepEqual(await tagsOf('r1'), []);
});

test('the dev names can be added to and taken off, and the first four are only filled in once', async () => {
  const prisma = await createDb();
  assert.deepEqual(await devTags.listNames(prisma), ['Bryan', 'Ricky', 'Vaayu', 'Yose']);
  assert.deepEqual(await devTags.addName(prisma, '  Udi ', 'Olive'), ['Bryan', 'Ricky', 'Udi', 'Vaayu', 'Yose']);
  await assert.rejects(devTags.addName(prisma, 'udi'), { status: 409, message: 'Udi is already on the list' });
  await assert.rejects(devTags.addName(prisma, '  '), { status: 400 });
  await assert.rejects(devTags.addName(prisma, { name: 'x' }), { status: 400 });
  await assert.rejects(devTags.addName(prisma, 'x'.repeat(21)), { status: 400 });
  assert.deepEqual(await devTags.removeName(prisma, 'yose'), ['Bryan', 'Ricky', 'Udi', 'Vaayu']);
  // A restart: the same database through a new client does not bring Yose back.
  const again = { ...prisma };
  assert.deepEqual(await devTags.listNames(again), ['Bryan', 'Ricky', 'Udi', 'Vaayu']);
  for (const n of ['Bryan', 'Ricky', 'Udi', 'Vaayu']) await devTags.removeName(again, n);
  assert.deepEqual(await devTags.listNames({ ...prisma }), []);
});
