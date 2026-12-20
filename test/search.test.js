// The search box on every page: how words and phrases match, who finds what, and where results lead.
// The database is PGlite.
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
const { PGlite } = require('@electric-sql/pglite');

process.env.TZ = 'UTC';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
const S = require('../src/search');
const P = require('../src/planning');
const C = require('../src/calendar');
const W = require('../src/whiteboards');
const B = require('../src/board/board');
const F = require('../src/board/card-files');
const FR = require('../src/feature-requests');

const OWNER = { id: 'u-owner', name: 'Olive', email: 'o@x', role: 'owner' };
const ANA = { id: 'u-ana', name: 'Ana', email: 'a@x', role: 'qa' };
const BEN = { id: 'u-ben', name: 'Ben', email: 'b@x', role: 'qa' };
const PLAN = { id: 'u-plan', name: 'Pat', email: 'p@x', role: 'planner' };

async function createDb() {
  const pg = new PGlite();
  await pg.exec(`SET TIME ZONE 'UTC';
    CREATE TABLE "User" (id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT, role TEXT NOT NULL, "pageAccess" TEXT[], "createdAt" TIMESTAMP NOT NULL DEFAULT now());
    INSERT INTO "User" (id, name, email, role) VALUES ('u-owner','Olive','o@x','owner'),('u-ana','Ana','a@x','qa'),('u-ben','Ben','b@x','qa'),('u-plan','Pat','p@x','planner');
    CREATE TABLE "Report" (id TEXT PRIMARY KEY, type TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', queued BOOLEAN NOT NULL DEFAULT false,
      "devNotes" TEXT, "discordUser" TEXT NOT NULL, "createdAt" TIMESTAMP NOT NULL);
    CREATE TABLE "Message" (id TEXT PRIMARY KEY, "reportId" TEXT NOT NULL, content TEXT NOT NULL, "authorName" TEXT NOT NULL, "createdAt" TIMESTAMP NOT NULL DEFAULT now());
    INSERT INTO "Report" VALUES
      ('r1','bug','Frost Wolf falls through the map','Place the Frost Wolf near the bridge.','open',false,'Collision box too small','mika','2026-01-01'),
      ('r2','bug','Lobby music stops','The wolf howls, then frost covers the lobby.','resolved',false,NULL,'sol','2026-03-01'),
      ('s1','suggestion','Add a Frost Wolf skin','A white one.','open',false,NULL,'sol','2026-02-01');
    INSERT INTO "Message" VALUES ('m1','r2','Is the Frost Wolf doing this?','Mika','2026-04-01');`);
  return {
    $queryRawUnsafe: async (sql, ...values) => (await pg.query(sql, values)).rows,
    $executeRawUnsafe: async (sql, ...values) => (await pg.query(sql, values)).affectedRows ?? 0,
  };
}
const ALL = ['bugs', 'suggestions', 'reports', 'assets', 'planning', 'whiteboard'];
const find = (db, user, q, more = {}) => S.search(user, { q, boxes: ALL, ...more }, db);
const block = (id, text, children = []) => ({ id, type: 'paragraph', props: {}, content: [{ type: 'text', text, styles: {} }], children });

test('words match from their start, and quotes are exact', () => {
  const hit = (q, text) => S.matcher(q).all(text);
  assert.deepEqual(S.parse('wolf "frost  wolf" Wolf “the map'), [{ text: 'wolf', exact: false }, { text: 'frost wolf', exact: true }, { text: 'the map', exact: true }]);
  assert.ok(hit('anim', 'New ANIMATION'));
  assert.ok(!hit('art', 'the party starts'), 'not from the middle of a word');
  assert.ok(hit('wolf frost', 'Frost and a wolf'), 'every word, in any order');
  assert.ok(!hit('wolf bear', 'a wolf'));
  assert.ok(hit('"frost wolf"', 'the Frost\nWolf.'));
  assert.ok(!hit('"frost wolf"', 'frost, then a wolf'));
  assert.ok(!hit('"frost wolf"', 'frost wolfpack'), 'whole words in quotes');
  assert.ok(hit("don't", 'Don’t'), 'either apostrophe');
  assert.ok(hit('v1.2(b', 'shipped v1.2(b) today'), 'typed as it is, not as a pattern');
  assert.ok(!hit('v1.2', 'v132'));
  assert.deepEqual(S.parse('% _ "" ...'), []);
});

test('a snippet is around the match, and near is the line it is on', () => {
  const r = S.around(`${'before '.repeat(40)}\nthe Frost Wolf line\n${'after '.repeat(60)}`, S.matcher('"frost wolf"'));
  assert.equal(r.near, 'the Frost Wolf line');
  assert.match(r.snippet, /^… .*Frost Wolf.* …$/);
  assert.ok(r.snippet.length < 260);
});

test('reports, suggestions and their conversations, best first or by date, and counted', async () => {
  const db = await createDb();
  const r = await find(db, OWNER, 'frost wolf');
  assert.deepEqual(r.missed, []);
  assert.deepEqual(r.counts, { bugs: 3, suggestions: 1 });
  assert.equal(r.results.at(-1).path, '/report/r2', 'words apart come after the phrase');
  assert.equal(r.results.find(x => x.where === 'Conversation').path, '/report/r2?tab=conversation');
  assert.equal(r.results.find(x => x.where === 'Conversation').by, 'Mika');
  assert.equal((await find(db, OWNER, '"frost wolf"')).total, 3);
  const times = async sort => (await find(db, OWNER, 'frost wolf', { sort })).results.map(x => x.at.slice(0, 7));
  assert.deepEqual(await times('oldest'), ['2026-01', '2026-02', '2026-03', '2026-04']);
  assert.deepEqual(await times('newest'), ['2026-04', '2026-03', '2026-02', '2026-01']);
  const one = await find(db, OWNER, 'frost wolf', { section: 'suggestions' });
  assert.equal(one.total, 1);
  assert.deepEqual(one.counts, { bugs: 3, suggestions: 1 }, 'the other filters keep their counts');
  assert.equal((await find(db, OWNER, 'collision')).results[0].where, 'Dev notes');
  assert.equal((await find(db, OWNER, 'frost mika')).total, 1, 'words may be spread over one report');
  assert.equal((await find(db, OWNER, 'x')).total, 0, 'one letter is not searched');
});

test('Planning is found only in your own teamspaces, at the block, and not once deleted', async () => {
  const db = await createDb();
  const mine = await P.createSpace(ANA, { name: 'Ana’s' }, db);
  const page = await P.createPage(ANA, mine.id, { title: 'Boss plan', doc: [block('b1', 'Nothing'), block('b2', 'Outer', [block('b3', 'The Kraken wakes')]), block('b4', 'Kraken again')] }, db);
  await C.createEvent(ANA, { spaceId: mine.id, title: 'Kraken day', start: '2026-05-04', end: '2026-05-04', allDay: true, tz: 'UTC', kind: 'other' }, db);
  const r = await find(db, ANA, 'kraken');
  assert.deepEqual(r.missed, []);
  assert.deepEqual(r.counts, { planning: 2, calendar: 1 });
  const b = r.results.find(x => x.block === 'b3');
  assert.equal(b.path, `/planning/p/${page.id}`);
  assert.equal(b.snippet, 'The Kraken wakes');
  assert.match(r.results.find(x => x.section === 'calendar').path, /^\/calendar\?event=.+&on=2026-05-04$/);
  assert.equal((await find(db, BEN, 'kraken')).total, 0, 'not a member');
  assert.equal((await find(db, OWNER, 'kraken')).total, 3, 'site admins see every teamspace');
  await P.createPage(ANA, mine.id, { title: 'Styled', doc: [{ id: 'x', type: 'paragraph', props: {}, content: [{ type: 'text', text: 'Le', styles: { bold: true } }, { type: 'text', text: 'viathan', styles: {} }], children: [] }] }, db);
  assert.equal((await find(db, ANA, '"leviathan"')).results[0]?.snippet, 'Leviathan', 'a half-bold word is still one word');
  assert.equal((await find(db, ANA, 'paragraph')).total, 0, 'the JSON around the words is not searched');
  await P.archivePage(ANA, page.id, db);
  assert.equal((await find(db, ANA, 'kraken')).total, 1);
});

test('the Assets board: cards, tasks, notes, files; and the Whiteboard’s text', async () => {
  const db = await createDb();
  const { identifier } = await B.createCard({ name: 'Zephyr', kind: 'unit', tasks: ['Mesh'] }, 'Olive', db).then(async c => ({ identifier: c.identifier || c.ref || (await db.$queryRawUnsafe('SELECT identifier FROM "BoardCard"'))[0].identifier }));
  const [card] = await db.$queryRawUnsafe('SELECT id FROM "BoardCard"');
  const [task] = await db.$queryRawUnsafe('SELECT id, identifier FROM "BoardCardTask"');
  await B.setNotes(card.id, 'Use a teal palette', 'Olive', db);
  await B.setNotes(task.id, 'teal horns', 'Olive', db);
  await B.deliver(task.identifier, { url: 'https://discord.com/channels/1/2/3', files: ['teal_horns.blend'], by: 'Olive' }, db);
  await F.ensureSchema(db);
  await db.$executeRawUnsafe(`INSERT INTO "BoardCardFile" (id, "cardId", name, by, mime, size) VALUES ('f1', $1, 'teal reference.png', 'Olive', 'image/png', 1)`, card.id);
  const r = await find(db, OWNER, 'teal');
  assert.deepEqual(r.missed, []);
  assert.deepEqual(r.results.map(x => x.path).sort(), [`/assets?card=${identifier}`, `/assets?item=${task.identifier}`, `/assets?item=${task.identifier}`, `/assets?storage=${identifier}`].sort());
  assert.equal((await find(db, OWNER, 'zephyr', { section: 'assets' })).results[0].path, `/assets?card=${identifier}`);
  await B.archiveCard(identifier, db);
  assert.equal((await find(db, OWNER, 'teal')).total, 0, 'a removed card takes everything on it');

  const board = await W.create('Teal map', 'Olive', db);
  await W.save(board.id, { elements: [
    { id: 't1', type: 'text', text: 'Teal\nlagoon', originalText: 'Teal lagoon', version: 1, versionNonce: 1, index: 'a1' },
    { id: 't2', type: 'text', text: 'Teal gone', version: 1, versionNonce: 1, index: 'a2', isDeleted: true }], baseVersion: 0 }, 'Olive', db);
  const w = await find(db, OWNER, 'teal');
  assert.deepEqual(w.counts, { whiteboard: 2 });
  assert.ok(w.results.some(x => x.path === `/whiteboard/${board.id}?find=t1` && x.snippet === 'Teal lagoon'));
});

test('each person finds only what their pages show', async () => {
  const db = await createDb();
  await FR.create(ANA, { text: 'Please add a frost theme' }, db);
  await W.create('Frost board', 'Olive', db);
  await B.createCard({ name: 'Frost Giant', kind: 'misc' }, 'Olive', db);
  const sections = async (user, boxes) => { const r = await S.search(user, { q: 'frost', boxes }, db); assert.deepEqual(r.missed, []); return Object.keys(r.counts).sort(); };
  assert.deepEqual(await sections(OWNER, []), ['admin', 'assets', 'bugs', 'suggestions', 'whiteboard'], 'owners open everything');
  assert.deepEqual(await sections(ANA, ['bugs']), ['bugs']);
  assert.deepEqual(await sections(ANA, ['suggestions', 'assets']), ['assets', 'suggestions']);
  assert.deepEqual(await sections(ANA, ['admin']), [], 'a ticked Admin box alone does not show requests');
  assert.deepEqual(await sections(ANA, []), []);
  assert.deepEqual(await sections(PLAN, ['bugs', 'assets']), ['whiteboard'], 'planners: Planning and the Whiteboard only');
  const r = await S.search(ANA, { q: 'frost', boxes: ['bugs'], section: 'assets' }, db);
  assert.equal(r.total, 0, 'asking for a section by name does not open it');
});

test('one part failing leaves the rest, and says so', async () => {
  const db = await createDb();
  await db.$executeRawUnsafe('DROP TABLE "Message"');
  const error = console.error; console.error = () => {};
  try {
    const r = await find(db, OWNER, 'frost wolf');
    assert.equal(r.total, 3);
    assert.deepEqual(r.missed, ['bug conversations', 'suggestion conversations']);
  } finally { console.error = error; }
});

test('the route reads the ticked pages fresh, and needs a login', async () => {
  const db = await createDb();
  const sessions = require('../src/sessions');
  const was = { isEnded: sessions.isEnded, touch: sessions.touch };
  sessions.isEnded = async () => false; sessions.touch = async () => {};
  const { searchRouter } = require('../src/routes/search');
  const app = express();
  app.use('/api/search', searchRouter({ prisma: db }));
  const server = await new Promise(done => { const s = app.listen(0, () => done(s)); });
  try {
    const get = (q, user) => fetch(`http://127.0.0.1:${server.address().port}/api/search?${q}`, user && { headers: { Authorization: `Bearer ${jwt.sign(user, process.env.JWT_SECRET)}` } });
    assert.equal((await get('q=frost')).status, 401);
    assert.deepEqual((await (await get('q=frost', ANA)).json()).counts, { bugs: 3 }, 'a QA account starts with Bugs and Planning');
    await db.$executeRawUnsafe(`UPDATE "User" SET "pageAccess" = ARRAY['suggestions'] WHERE id = 'u-ana'`);
    assert.deepEqual((await (await get('q=frost', ANA)).json()).counts, { suggestions: 1 });
    assert.equal((await get('q[a]=1&section=x&offset=zzz', ANA)).status, 200);
  } finally { server.close(); Object.assign(sessions, was); }
});
