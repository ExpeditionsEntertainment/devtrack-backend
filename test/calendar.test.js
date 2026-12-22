// The Planning calendar: repeats and skipped days, wall times across daylight saving, who sees and
// changes events, database dates, Discord reminders, the feed for other calendar apps, and the routes.
// The database is PGlite.

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { PGlite } = require('@electric-sql/pglite');

process.env.TZ = 'UTC';
const P = require('../src/planning');
const C = require('../src/calendar');
const { planningRouter, calendarFeedRouter } = require('../src/routes/planning');

async function createDb() {
  const pg = new PGlite();
  await pg.exec(`SET TIME ZONE 'UTC'`);
  await pg.exec(`CREATE TABLE "User" (id TEXT PRIMARY KEY, name TEXT, role TEXT, "pageAccess" TEXT[] DEFAULT '{}', "discordId" TEXT);
    INSERT INTO "User" VALUES ('u-owner', 'Owner', 'owner', '{}', '100000000000000001'), ('u-mia', 'Mia', 'engineer', '{planning}', '100000000000000002'),
      ('u-leo', 'Leo', 'engineer', '{planning}', NULL), ('u-ivy', 'Ivy', 'qa', '{}', NULL);
    CREATE TABLE "BoardCard" (id TEXT PRIMARY KEY, identifier TEXT, name TEXT, kind TEXT, rarity TEXT, archived BOOLEAN DEFAULT false, "updatedAt" TIMESTAMP DEFAULT now());
    CREATE TABLE "BoardCardTask" (id TEXT PRIMARY KEY, "cardId" TEXT, status TEXT);`);
  return {
    $queryRawUnsafe: async (sql, ...values) => (await pg.query(sql, values)).rows,
    $executeRawUnsafe: async (sql, ...values) => (await pg.query(sql, values)).affectedRows ?? 0,
  };
}

const mia = { id: 'u-mia', name: 'Mia', role: 'engineer' };
const leo = { id: 'u-leo', name: 'Leo', role: 'engineer' };
const ivy = { id: 'u-ivy', name: 'Ivy', role: 'qa' };
const days = (ev, from, to) => C.occurrences(ev, from, to).map(o => o.on);
const base = { allDay: true, tz: 'UTC', skip: [] };

test('repeats land on the right days, stop at their end and leave skipped days out', () => {
  const weekly = { ...base, start: '2026-12-05', end: '2026-12-05', repeat: { freq: 'weekly', interval: 1, days: [3, 6], until: '2026-12-26' }, skip: ['2026-12-16'] };
  assert.deepEqual(days(weekly, '2026-12-01', '2027-01-31'), ['2026-12-05', '2026-12-09', '2026-12-12', '2026-12-19', '2026-12-23', '2026-12-26']);

  const fortnightly = { ...base, start: '2026-12-01', end: '2026-12-01', repeat: { freq: 'weekly', interval: 2, days: [2] } };
  assert.deepEqual(days(fortnightly, '2026-12-01', '2026-12-31'), ['2026-12-01', '2026-12-15', '2026-12-29']);

  // On the 31st: months without one are skipped, as other calendars do.
  const monthEnd = { ...base, start: '2026-10-31', end: '2026-10-31', repeat: { freq: 'monthly', interval: 1, by: 'date' } };
  assert.deepEqual(days(monthEnd, '2026-10-01', '2027-03-31'), ['2026-10-31', '2026-12-31', '2027-01-31', '2027-03-31']);

  // "The last Saturday": the 26th of December 2026 is its month's 4th and last, so 5 counts as the last one.
  const lastSaturday = { ...base, start: '2026-10-31', end: '2026-10-31', repeat: { freq: 'monthly', interval: 1, by: 'weekday' } };
  assert.deepEqual(days(lastSaturday, '2026-10-01', '2027-01-31'), ['2026-10-31', '2026-11-28', '2026-12-26', '2027-01-30']);
  const secondTuesday = { ...base, start: '2026-12-08', end: '2026-12-08', repeat: { freq: 'monthly', interval: 1, by: 'weekday' } };
  assert.deepEqual(days(secondTuesday, '2026-12-01', '2027-02-28'), ['2026-12-08', '2027-01-12', '2027-02-09']);

  const leap = { ...base, start: '2028-02-29', end: '2028-02-29', repeat: { freq: 'yearly', interval: 1 } };
  assert.deepEqual(days(leap, '2028-01-01', '2033-12-31'), ['2028-02-29', '2032-02-29']);

  // A daily event started years ago still reaches today, and a two-day one shows when it is under way.
  const old = { ...base, start: '2019-01-01', end: '2019-01-02', repeat: { freq: 'daily', interval: 3 } };
  // (2,901 days after it began is the 11th, so the one from the 8th is over by the 10th.)
  assert.deepEqual(C.occurrences(old, '2026-12-09', '2026-12-12').map(o => [o.start, o.end]),
    [['2026-12-08', '2026-12-09'], ['2026-12-11', '2026-12-12']]);
});

test('a timed repeat keeps its wall clock across daylight saving', () => {
  const ev = { allDay: false, tz: 'America/New_York', start: '2026-10-24T10:00', end: '2026-10-24T11:30', repeat: { freq: 'weekly', interval: 1, days: [6] }, skip: [] };
  const got = C.occurrences(ev, '2026-10-20', '2026-11-08');
  assert.deepEqual(got.map(o => o.start), ['2026-10-24T14:00:00.000Z', '2026-10-31T14:00:00.000Z', '2026-11-07T15:00:00.000Z']);
  assert.equal(got[2].end, '2026-11-07T16:30:00.000Z');
  assert.equal(C.remindAt({ allDay: true, tz: 'Europe/London', start: '2026-07-01' }, '2026-07-01', 1440).toISOString(), '2026-06-30T08:00:00.000Z');
});

test('events follow their teamspace: members see them, editors change them', async () => {
  const db = await createDb();
  const updates = await P.createSpace(mia, { name: 'Updates', color: 'teal' }, db);
  const secret = await P.createSpace(leo, { name: 'Leo only' }, db);
  const plan = await P.createPage(mia, updates.id, { title: 'Update 7 plan' }, db);
  const hidden = await P.createPage(leo, secret.id, { title: 'Hidden' }, db);
  await P.setMember(mia, updates.id, 'u-leo', 'viewer', db);

  const release = await C.createEvent(mia, {
    spaceId: updates.id, title: '  Update 7   release ', kind: 'release', allDay: false, start: '2026-12-19T10:00', tz: 'America/New_York',
    links: [{ kind: 'page', id: plan.id }, { kind: 'card', id: 'ass-7' }, { kind: 'page', id: plan.id }], people: ['u-mia', 'u-leo'], remind: [60, 1440],
    channelId: 'https://discord.com/channels/111111111111111111/222222222222222222',
  }, db);
  assert.equal(release.title, 'Update 7 release');
  assert.equal(release.end, '2026-12-19T11:00');
  assert.deepEqual(release.links, [{ kind: 'page', id: plan.id }, { kind: 'card', id: 'ASS-7' }]);
  assert.equal(release.channelId, '222222222222222222');
  assert.equal(release.pages[plan.id].title, 'Update 7 plan');

  await assert.rejects(C.createEvent(leo, { spaceId: updates.id, title: 'Nope', allDay: true, start: '2026-12-20', tz: 'UTC' }, db), { status: 403 });
  await assert.rejects(C.createEvent(ivy, { spaceId: updates.id, title: 'Nope', allDay: true, start: '2026-12-20', tz: 'UTC' }, db), { status: 404 });
  await assert.rejects(C.createEvent(mia, { spaceId: updates.id, title: 'Hidden link', allDay: true, start: '2026-12-20', tz: 'UTC', links: [{ kind: 'page', id: hidden.id }] }, db), { status: 404 });
  await assert.rejects(C.createEvent(mia, { spaceId: updates.id, title: 'Backwards', allDay: false, start: '2026-12-20T10:00', end: '2026-12-20T09:00', tz: 'UTC' }, db), /ends before/);
  await assert.rejects(C.createEvent(mia, { spaceId: updates.id, title: 'Where', allDay: true, start: '2026-12-20', tz: 'Mars/Base' }, db), /timezone/);
  await assert.rejects(C.updateEvent(leo, release.id, { title: 'Mine' }, db), { status: 403 });

  assert.deepEqual((await C.range(leo, { from: '2026-12-01', to: '2026-12-31' }, db)).events.map(e => e.title), ['Update 7 release']);
  assert.deepEqual((await C.range(ivy, { from: '2026-12-01', to: '2026-12-31' }, db)).events, []);
  assert.deepEqual((await C.ofPage(leo, plan.id, db)).map(e => e.title), ['Update 7 release']);
  assert.deepEqual((await C.search(leo, 'releas', db)).map(e => e.title), ['Update 7 release']);

  // A weekly shop rotation; one week skipped, then put back. Moving its first day forgets skipped days.
  const shop = await C.createEvent(mia, { spaceId: updates.id, title: 'Shop rotation', kind: 'shop', allDay: false, start: '2026-12-05T12:00', tz: 'UTC', repeat: { freq: 'weekly' } }, db);
  assert.deepEqual(shop.repeat, { freq: 'weekly', interval: 1, days: [6] });
  await C.updateEvent(mia, shop.id, { skipOn: '2026-12-12' }, db);
  const onDays = async () => (await C.range(mia, { from: '2026-12-01', to: '2026-12-20' }, db)).events.filter(e => e.id === shop.id).map(e => e.on);
  assert.deepEqual(await onDays(), ['2026-12-05', '2026-12-19']);
  await C.updateEvent(mia, shop.id, { unskipOn: '2026-12-12' }, db);
  assert.deepEqual(await onDays(), ['2026-12-05', '2026-12-12', '2026-12-19']);
  await C.updateEvent(mia, shop.id, { skipOn: '2026-12-12' }, db);
  assert.deepEqual((await C.updateEvent(mia, shop.id, { start: '2026-12-06T12:00', end: '2026-12-06T13:00', repeat: { freq: 'weekly', days: [0] } }, db)).skip, []);

  await C.deleteEvent(mia, shop.id, db);
  assert.equal((await C.range(mia, { from: '2026-12-01', to: '2026-12-20' }, db)).events.filter(e => e.id === shop.id).length, 0);
  await C.restoreEvent(mia, shop.id, db);
  assert.equal((await C.getEvent(mia, shop.id, db)).title, 'Shop rotation');
});

test('dates in databases show on the calendar', async () => {
  const db = await createDb();
  const s = await P.createSpace(mia, { name: 'Updates' }, db);
  const units = await P.createPage(mia, s.id, { title: 'Units', kind: 'database' }, db);
  await P.updateSchema(mia, units.id, { ...units.schema, properties: [...units.schema.properties, { id: 'due', name: 'Due', type: 'date' }, { id: 'note', name: 'Note', type: 'text' }] }, db);
  const ember = await P.createPage(mia, s.id, { parentId: units.id, title: 'Ember Knight' }, db);
  const frost = await P.createPage(mia, s.id, { parentId: units.id, title: 'Frost Monk' }, db);
  await P.setProps(mia, ember.id, { due: '2026-12-18', note: '2026-12-18' }, db);
  await P.setProps(mia, frost.id, { due: '2027-02-01' }, db);
  const { dates } = await C.range(mia, { from: '2026-12-01', to: '2026-12-31' }, db);
  assert.deepEqual(dates.map(d => [d.title, d.date, d.propName, d.databaseTitle]), [['Ember Knight', '2026-12-18', 'Due', 'Units']]);
  assert.deepEqual((await C.range(leo, { from: '2026-12-01', to: '2026-12-31' }, db)).dates, []);
});

test('reminders go out once, to people with Discord and the channel', async () => {
  const db = await createDb();
  const s = await P.createSpace(mia, { name: 'Live ops' }, db);
  await P.setMember(mia, s.id, 'u-leo', 'editor', db);
  const ev = await C.createEvent(mia, {
    spaceId: s.id, title: 'Maintenance', kind: 'maintenance', allDay: false, start: '2026-12-20T15:00', end: '2026-12-20T16:00', tz: 'UTC',
    people: ['u-mia', 'u-leo'], remind: [0, 60], channelId: '222222222222222222',
  }, db);
  await C.createEvent(mia, { spaceId: s.id, title: 'Nobody to tell', allDay: false, start: '2026-12-20T15:00', tz: 'UTC', remind: [60] }, db);

  const sent = [];
  const deliver = async payload => { sent.push(payload); };
  assert.equal(await C.sendReminders(db, new Date('2026-12-20T13:59:00Z'), deliver), 0);
  assert.equal(await C.sendReminders(db, new Date('2026-12-20T14:00:30Z'), deliver), 1);
  assert.equal(await C.sendReminders(db, new Date('2026-12-20T14:01:00Z'), deliver), 0);
  assert.deepEqual(sent[0].userIds, ['100000000000000002']);
  assert.equal(sent[0].channelId, '222222222222222222');
  assert.equal(sent[0].soon, 'in 1 hour');
  assert.match(sent[0].url, new RegExp(`/calendar\\?event=${ev.id}&on=2026-12-20$`));
  // Long after it was due (the server was down), it is let go rather than sent late.
  assert.equal(await C.sendReminders(db, new Date('2026-12-20T15:30:00Z'), deliver), 0);
});

test('the feed for other calendar apps', async () => {
  const db = await createDb();
  const s = await P.createSpace(mia, { name: 'Updates' }, db);
  const shop = await C.createEvent(mia, { spaceId: s.id, title: 'Shop, rotation; weekly', kind: 'shop', allDay: false, start: '2026-12-05T12:00', end: '2026-12-05T13:00', tz: 'America/New_York', repeat: { freq: 'weekly', days: [6], until: '2027-03-01' } }, db);
  await C.updateEvent(mia, shop.id, { skipOn: '2026-12-12' }, db);
  await C.createEvent(mia, { spaceId: s.id, title: 'Winter event', kind: 'event', allDay: true, start: '2026-12-20', end: '2026-12-27', tz: 'UTC' }, db);

  const token = await C.feedToken(mia, {}, db);
  assert.equal(await C.feedToken(mia, {}, db), token);
  const ics = await C.feed(await C.feedUser(token, db), db, new Date('2026-12-15T00:00:00Z'));
  assert.match(ics, /^BEGIN:VCALENDAR\r\n/);
  assert.match(ics, /DTSTART;TZID=America\/New_York:20261205T120000\r\n/);
  assert.match(ics, /RRULE:FREQ=WEEKLY;BYDAY=SA;UNTIL=20270302T045900Z\r\n/);
  assert.match(ics, /EXDATE;TZID=America\/New_York:20261212T120000\r\n/);
  assert.match(ics, /SUMMARY:Shop\\, rotation\\; weekly\r\n/);
  assert.match(ics, /DTSTART;VALUE=DATE:20261220\r\nDTEND;VALUE=DATE:20261228\r\n/);

  assert.equal(await C.feedUser('nope', db), null);
  const fresh = await C.feedToken(mia, { reset: true }, db);
  assert.notEqual(fresh, token);
  assert.equal(await C.feedUser(token, db), null);
  // Without Planning on their account, their address stops working.
  await db.$executeRawUnsafe(`UPDATE "User" SET "pageAccess" = '{}' WHERE id = 'u-mia'`);
  assert.equal(await C.feedUser(fresh, db), null);
});

test('the calendar routes', async () => {
  // Counted from today: "the next time it happens" is only looked for from today on.
  const inDays = n => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
  const [from, on, to] = [inDays(20), inDays(30), inDays(40)];
  const db = await createDb();
  let as = mia;
  const app = express();
  app.use('/api/plan', planningRouter({ guard: [(req, res, next) => { req.user = as; next(); }], prisma: db }));
  app.use('/api/calendar-feed', calendarFeedRouter({ prisma: db }));
  const server = app.listen(0);
  const url = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, body) => {
    const r = await fetch(`${url}/api/plan${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  try {
    const space = (await call('POST', '/spaces', { name: 'Updates' })).body;
    const page = (await call('POST', `/spaces/${space.id}/pages`, { title: 'Plan' })).body;
    const made = await call('POST', '/calendar/events', { spaceId: space.id, title: 'Playtest', kind: 'playtest', allDay: true, start: on, tz: 'UTC', links: [{ kind: 'page', id: page.id }] });
    assert.equal(made.status, 201);
    assert.equal((await call('GET', `/calendar?from=${from}&to=${to}`)).body.events[0].title, 'Playtest');
    assert.equal((await call('GET', `/calendar?from=${to}&to=${from}`)).status, 400);
    assert.deepEqual((await call('GET', `/calendar/lookup?ids=${made.body.id}`)).body.map(e => e.next.on), [on]);
    assert.deepEqual((await call('GET', `/pages/${page.id}/events`)).body.map(e => e.title), ['Playtest']);
    assert.deepEqual((await call('GET', '/search?q=play')).body.events.map(e => e.title), ['Playtest']);
    assert.equal((await call('PATCH', `/calendar/events/${made.body.id}`, { title: 'Big playtest' })).body.title, 'Big playtest');

    const { token } = (await call('GET', '/calendar/feed')).body;
    const ics = await fetch(`${url}/api/calendar-feed/${token}.ics`);
    assert.equal(ics.status, 200);
    assert.match(ics.headers.get('content-type'), /text\/calendar/);
    assert.match(await ics.text(), /SUMMARY:Big playtest/);
    assert.equal((await fetch(`${url}/api/calendar-feed/not-a-real-token-at-all.ics`)).status, 404);

    as = leo;
    assert.equal((await call('GET', `/calendar/events/${made.body.id}`)).status, 404);
    assert.equal((await call('DELETE', `/calendar/events/${made.body.id}`)).status, 404);
    as = mia;
    assert.equal((await call('DELETE', `/calendar/events/${made.body.id}`)).status, 200);
    assert.equal((await call('GET', `/calendar/events/${made.body.id}`)).status, 404);
  } finally {
    server.close();
  }
});
