const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const notes = require('../src/report-notes');
const pay = require('../src/tester-pay');
const notifier = require('../src/discord-notifier');

const inQa = { status: 'reviewing', queued: false, devNotes: 'Race on teleport', testerNotes: 'The lobby now waits 3 seconds' };
const sort = (isDev, body, existing = inQa) => notes.sortNotes({ isDev, existing, body });

test('a tester failing QA never touches the dev notes', () => {
  assert.deepEqual(sort(false, { status: 'in_progress', qaNotes: ' Still broken ' }), { devNotes: undefined, testerNotes: undefined, qaNotes: 'Still broken' });
  // A tab opened before the split sends what failed as dev notes.
  assert.deepEqual(sort(false, { status: 'in_progress', devNotes: 'Still broken' }), { devNotes: undefined, testerNotes: undefined, qaNotes: 'Still broken' });
  // A fail with nothing written clears what an earlier round said.
  assert.equal(sort(false, { status: 'in_progress' }).qaNotes, null);
  assert.equal(sort(false, { status: 'on_hold', qaNotes: 'x' }).qaNotes, undefined);
});

test('only developers change dev and tester notes; saving them unchanged is fine for anyone', () => {
  assert.match(sort(false, { devNotes: 'mine now' }).error, /dev notes/);
  assert.match(sort(false, { testerNotes: 'mine now' }).error, /tester notes/);
  assert.deepEqual(sort(false, { devNotes: 'Race on teleport ', testerNotes: inQa.testerNotes }), { devNotes: undefined, testerNotes: undefined, qaNotes: undefined });
  assert.deepEqual(sort(true, { devNotes: 'New', testerNotes: ' Waits 5 seconds ' }), { devNotes: 'New', testerNotes: 'Waits 5 seconds', qaNotes: undefined });
  assert.equal(sort(true, { testerNotes: '  ' }).testerNotes, null, 'cleared');
  assert.equal(sort(true, { testerNotes: 'x'.repeat(5000) }).testerNotes.length, notes.MAX_TESTER_NOTES);
  // QA still write notes when they accept a report or decline one.
  assert.equal(sort(false, { status: 'open', devNotes: 'Look at spawns' }, { status: 'open', queued: true }).devNotes, 'Look at spawns');
  assert.equal(sort(false, { status: 'declined', devNotes: 'Duplicate' }).devNotes, 'Duplicate');
});

async function createDb() {
  const pg = new PGlite();
  const parsers = { 1114: value => new Date(`${value.replace(' ', 'T')}Z`) };
  const prisma = {
    $queryRawUnsafe: async (sql, ...values) => (await pg.query(sql, values, { parsers })).rows,
    $executeRawUnsafe: async (sql, ...values) => (await pg.query(sql, values, { parsers })).affectedRows ?? 0,
  };
  await pg.exec(`SET TIME ZONE 'UTC';
    CREATE TABLE "Report" (id TEXT PRIMARY KEY, title TEXT, type TEXT, "bugLevel" TEXT, status TEXT, "devNotes" TEXT, "discordUserId" TEXT, "discordUser" TEXT, "discordThreadId" TEXT);
    CREATE TABLE "ReportHistory" (id SERIAL PRIMARY KEY, "reportId" TEXT, action TEXT, "createdAt" TIMESTAMP(3));
    INSERT INTO "Report" VALUES ('r1','No UI','bug','minor','reviewing','Race on teleport','u-ana','Ana','t1');`);
  await pay.ensureTables(prisma);
  const row = async () => (await prisma.$queryRawUnsafe(`SELECT * FROM "Report" WHERE id = 'r1'`))[0];
  return { prisma, row };
}

test('what a tester wrote is saved with who and when, beside the dev notes', async () => {
  const { prisma, row } = await createDb();
  await notes.saveQaNotes(prisma, 'r1', { text: 'Still no UI', result: 'failed', by: 'Quinn' });
  let r = await row();
  assert.deepEqual([r.devNotes, r.qaNotes, r.qaNotesBy, r.qaNotesResult], ['Race on teleport', 'Still no UI', 'Quinn', 'failed']);
  assert.ok(r.qaNotesAt instanceof Date);
  await notes.saveQaNotes(prisma, 'r1', { text: '', result: 'passed', by: 'Quinn' });
  r = await row();
  assert.deepEqual([r.devNotes, r.qaNotes, r.qaNotesBy, r.qaNotesResult, r.qaNotesAt], ['Race on teleport', null, null, null, null]);
});

test('tester notes go to the thread and ping whoever has the check', async t => {
  const { prisma, row } = await createDb();
  const sent = [];
  t.mock.method(notifier, 'testerNotes', async payload => { sent.push(payload); });

  await notes.tellTesters(prisma, await row(), 'Dee');
  assert.equal(sent.length, 0, 'nothing written, nothing posted');

  await prisma.$executeRawUnsafe(`UPDATE "Report" SET "testerNotes" = 'Waits 3 seconds'`);
  await notes.tellTesters(prisma, await row(), 'Dee');
  assert.deepEqual([sent[0].threadId, sent[0].notes, sent[0].by, sent[0].pingUserId], ['t1', 'Waits 3 seconds', 'Dee', null]);

  // The reporter is asked, then it opens up, then someone takes it.
  const { check } = await pay.onStatusChange(prisma, await row(), 'in_progress');
  await notes.tellTesters(prisma, await row(), 'Dee');
  assert.equal(sent[1].pingUserId, 'u-ana');
  await prisma.$executeRawUnsafe(`UPDATE "ReportQaCheck" SET "messageId" = 'm1', "requestedAt" = NOW() - INTERVAL '2 hours'`);
  assert.equal((await pay.dueForEscalation(prisma)).checks[0].testerNotes, 'Waits 3 seconds');
  await pay.markEscalated(prisma, check.id, { channelId: 'c9', messageId: 'm9' });
  await notes.tellTesters(prisma, await row(), 'Dee');
  assert.deepEqual([sent[2].pingUserId, sent[2].escalationChannelId, sent[2].escalationMessageId], [null, 'c9', 'm9']);
  await pay.take(prisma, check.id, { discordUserId: 'u-ben', discordUserName: 'Ben' });
  await notes.tellTesters(prisma, await row(), 'Dee');
  assert.equal(sent[3].pingUserId, 'u-ben');
});
