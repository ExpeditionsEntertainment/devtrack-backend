// Asking for an asset from Planning: what it's for is worked out from the page, it waits on the
// Assets board in the order it came in, and it's taken on or turned down. The database is PGlite.

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { PGlite } = require('@electric-sql/pglite');

process.env.TZ = 'UTC';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
const P = require('../src/planning');
const B = require('../src/board/board');
const R = require('../src/asset-requests');
const { planningRouter } = require('../src/routes/planning');

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const owner = { id: 'u-owner', name: 'Owner', role: 'owner' };
const mia = { id: 'u-mia', name: 'Mia', role: 'engineer' }; // sees the Assets board
const leo = { id: 'u-leo', name: 'Leo', role: 'engineer' }; // doesn't
const text = t => ({ type: 'text', text: t, styles: {} });
const block = (id, type, t, children = [], props = {}) => ({ id, type, props, content: t ? [text(t)] : [], children });
const noStore = { keyFromUrl: () => null, get: async () => null };

async function setup() {
  const pg = new PGlite();
  await pg.exec(`SET TIME ZONE 'UTC'`);
  await pg.exec(`CREATE TABLE "User" (id TEXT PRIMARY KEY, name TEXT, role TEXT, "pageAccess" TEXT[] DEFAULT '{}');
    INSERT INTO "User" VALUES ('u-owner', 'Owner', 'owner', '{}'), ('u-mia', 'Mia', 'engineer', '{assets}'), ('u-leo', 'Leo', 'engineer', '{}')`);
  const db = {
    $queryRawUnsafe: async (sql, ...values) => (await pg.query(sql, values)).rows,
    $executeRawUnsafe: async (sql, ...values) => (await pg.query(sql, values)).affectedRows ?? 0,
  };
  const winter = await B.createUpdate('Winter Update [6.0]', db);
  const spring = await B.createUpdate('Spring Update [7.0]', db);
  const rukia = await B.createCard({ name: 'Rukia', rarity: 'Mythic', updateId: winter.id }, 'Owner', db);
  const aizen = await B.createCard({ name: 'Aizen', updateId: spring.id }, 'Owner', db);
  const space = await P.createSpace(owner, { name: 'Updates', icon: '🚀' }, db);
  for (const id of ['u-mia', 'u-leo']) await P.setMember(owner, space.id, id, 'editor', db);
  const top = await P.createPage(owner, space.id, {
    title: 'Update 6.0 Winter',
    doc: [block('h1', 'heading', 'New units', [], { level: 2 }), block('h2', 'heading', 'Aizen', [], { level: 3 }), block('p1', 'paragraph', 'A throne of ice'),
      block('h3', 'heading', 'Events', [], { level: 2 }), block('t1', 'toggleListItem', 'Snowball fight', [block('p2', 'paragraph', 'A snowball launcher prop')])],
  }, db);
  const units = await P.createPage(owner, space.id, {
    parentId: top.id, title: 'Units', kind: 'database',
    schema: { titleName: 'Unit', properties: [
      { id: 'card', name: 'Card', type: 'card' }, { id: 'rarity', name: 'Rarity', type: 'select', options: [{ id: 'm', name: 'Mythic', color: 'red' }] },
      { id: 'lead', name: 'Lead', type: 'person' }, { id: 'shiny', name: 'Has shiny', type: 'checkbox' }, { id: 'cost', name: 'Cost', type: 'number' }] },
  }, db);
  const row = await P.createPage(owner, space.id, { parentId: units.id, title: 'Ice queen', props: { card: rukia.identifier, rarity: 'm', lead: 'u-mia', shiny: true } }, db);
  const inner = await P.createPage(owner, space.id, { parentId: row.id, title: 'Aura ideas', doc: [block('b1', 'paragraph', 'Falling petals of frost')] }, db);
  return { db, winter, spring, rukia, aizen, space, top, units, row, inner };
}

test('the trail, the section, the card and the update are worked out from where it was asked', async () => {
  const s = await setup();
  const c = await R.context(mia, s.inner.id, { block: 'b1' }, s.db);
  assert.deepEqual([c.space.name, ...c.pages.map(p => p.title)], ['Updates', 'Update 6.0 Winter', 'Units', 'Ice queen', 'Aura ideas']);
  assert.deepEqual(c.pages[2].props.map(p => [p.name, p.value]), [['Card', s.rukia.identifier], ['Rarity', 'Mythic'], ['Lead', 'Mia'], ['Has shiny', 'Yes']]);
  assert.equal(c.cardRef, s.rukia.identifier, 'the card of the row it is under');
  assert.equal(c.updateId, s.winter.id);

  // Under a heading with a unit's name: that unit, and its own update rather than the page's.
  const under = await R.context(mia, s.top.id, { block: 'p1' }, s.db);
  assert.deepEqual([under.section, under.cardRef, under.updateId], [['New units', 'Aizen'], s.aizen.identifier, s.spring.id]);
  // No unit near: the update comes from the page's name ("Update 6.0 Winter" is "Winter Update [6.0]").
  const loose = await R.context(mia, s.top.id, { block: 'p2' }, s.db);
  assert.deepEqual([loose.section, loose.cardRef, loose.updateId], [['Events', 'Snowball fight'], null, s.winter.id]);
});

test('a page saved without block ids (written outside the editor): the spot is found by its place', async () => {
  const s = await setup();
  const { id: _a, ...line } = block('x', 'paragraph', 'Ring cracks outwards');
  const { id: _b, ...toggle } = block('x', 'toggleListItem', 'VFX notes', [line]);
  const { id: _c, ...head } = block('x', 'heading', 'Attack (1)', [], { level: 3 });
  const p = await P.createPage(owner, s.space.id, { parentId: s.top.id, title: 'Trial', doc: [head, toggle] }, s.db);
  assert.deepEqual((await R.context(mia, p.id, { block: 'made-up-by-the-editor', at: '1.0' }, s.db)).section, ['Attack (1)', 'VFX notes']);
  assert.deepEqual((await R.context(mia, p.id, { block: 'made-up-by-the-editor', at: '7' }, s.db)).section, []);
});

test('someone who can\'t open the board sees no card names their page doesn\'t say', async () => {
  const s = await setup();
  const c = await R.context(leo, s.inner.id, { block: 'b1' }, s.db);
  assert.deepEqual(c.cards.map(x => [x.ref, x.name]), [[s.rukia.identifier, null]]);
  assert.equal((await R.context(leo, s.top.id, { block: 'p1' }, s.db)).cards[0].name, 'Aizen');
  const ask = { pageId: s.top.id, title: 'Launcher', noImage: true, details: 'A snowball launcher held in two hands' };
  await assert.rejects(R.create(leo, { ...ask, cardRef: s.rukia.identifier }, s.db, noStore), { status: 400 });
  await assert.rejects(R.create({ id: 'u-x', role: 'qa' }, ask, s.db, noStore), { status: 404 });
  await P.setMember(owner, s.space.id, 'u-leo', 'viewer', s.db);
  await assert.rejects(R.create(leo, ask, s.db, noStore), { status: 403 });
});

test('a picture is needed, or No image ticked with a real description', async () => {
  const s = await setup();
  const ask = { pageId: s.inner.id, blockId: 'b1', title: 'Frost petals', cardRef: s.rukia.identifier, updateId: s.winter.id };
  await assert.rejects(R.create(mia, ask, s.db, noStore), /Add a picture, or tick No image/);
  await assert.rejects(R.create(mia, { ...ask, noImage: true, details: 'petals' }, s.db, noStore), /describe it in detail/);
  await assert.rejects(R.create(mia, { ...ask, images: [{ data: 'data:image/svg+xml;base64,AAAA' }] }, s.db, noStore), /PNG, JPEG/);
  await assert.rejects(R.create(mia, { ...ask, images: [{ data: PNG }, { data: 'data:image/png;base64,AAAA' }] }, s.db, noStore), { status: 400 });
  const [{ n }] = await s.db.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "BoardImage"`);
  assert.equal(n, 0, 'a request that fails leaves no pictures behind');

  // Pasted, kept in our bucket (copied), and from elsewhere (a link).
  const store = { keyFromUrl: u => (u.startsWith('https://files.test/') ? u.slice(19) : null), get: async k => (k === 'planning/a/b.png' ? Buffer.from(PNG.split(',')[1], 'base64') : null) };
  await R.create(mia, { ...ask, images: [{ data: PNG }, { url: 'https://files.test/planning/a/b.png' }, { url: 'https://files.test/private/receipt.png' }, { url: 'https://example.test/x.png' }] }, s.db, store);
  const [r] = (await R.list(s.db)).open;
  assert.equal(r.images.length, 2);
  assert.deepEqual(r.links, ['https://files.test/private/receipt.png', 'https://example.test/x.png']);
  assert.deepEqual([r.by, r.context.update, r.context.card.name, r.context.card.rarity], ['Mia', 'Winter Update [6.0]', 'Rukia', 'Mythic']);
});

test('requests wait oldest first; one is taken on onto a card, a task or a new card', async () => {
  const s = await setup();
  const ask = title => R.create(mia, { pageId: s.inner.id, blockId: 'b1', title, details: 'Petals of frost that fall around her', images: [{ data: PNG }], cardRef: s.rukia.identifier }, s.db, noStore);
  const [a, b, c] = [await ask('First'), await ask('Second'), await ask('Third')];
  assert.deepEqual((await R.list(s.db)).open.map(r => r.title), ['First', 'Second', 'Third']);
  assert.equal(await R.openCount(s.db), 3);

  const done = await R.accept(a.id, { card: s.rukia.identifier, name: 'Frost petals' }, 'Owner', s.db);
  const unit = (await B.board(s.db)).cards.find(x => x.id === s.rukia.id);
  const task = unit.tasks.find(t => t.identifier === done.resultRef);
  assert.deepEqual([task.name, task.status, task.images.length], ['Frost petals', 'untasked', 1]);
  assert.match(task.notes, /Asset request from Mia: First\nPetals of frost.*\nFrom: Updates › Update 6\.0 Winter › Units › Ice queen › Aura ideas/);
  await assert.rejects(R.accept(a.id, { card: s.rukia.identifier }, 'Mia', s.db), /Owner already took this on/);

  const aura = unit.tasks.find(t => t.name === 'Mesh').subtasks.find(t => t.name === 'Aura');
  await B.setNotes(aura.id, 'Keep it subtle', 'Owner', s.db);
  await R.accept(b.id, { task: aura.identifier }, 'Owner', s.db);
  const after = (await B.board(s.db)).cards.find(x => x.id === s.rukia.id).tasks.find(t => t.name === 'Mesh').subtasks.find(t => t.id === aura.id);
  assert.match(after.notes, /^Keep it subtle\n\nAsset request from Mia: Second/);
  assert.equal(after.images.length, 1);

  await assert.rejects(R.accept(c.id, { card: 'ASS-9999' }, 'Owner', s.db), { status: 404 });
  assert.equal(await R.openCount(s.db), 1, 'one that could not be placed keeps waiting');
  const made = await R.accept(c.id, { newCard: { name: 'Frost Petal', kind: 'misc', category: 'Prop', updateId: s.winter.id, tasks: ['Mesh', 'Texture'] } }, 'Owner', s.db);
  const prop = (await B.board(s.db)).cards.find(x => x.identifier === made.resultRef);
  assert.deepEqual([prop.kind, prop.category, prop.update.name, prop.tasks.length, prop.images.length, made.kind], ['misc', 'Prop', 'Winter Update [6.0]', 2, 1, 'card']);
  const l = await R.list(s.db);
  assert.deepEqual([l.open.length, l.handled.map(r => r.title)], [0, ['Third', 'Second', 'First']]);
});

test('turning one down takes a reason, the planner sees it, and it can come back', async () => {
  const s = await setup();
  const r = await R.create(leo, { pageId: s.top.id, title: 'Launcher', noImage: true, details: 'A snowball launcher held in two hands' }, s.db, noStore);
  await assert.rejects(R.decline(r.id, ' ', 'Owner', s.db), /Say why/);
  await R.decline(r.id, 'We have one from last year', 'Owner', s.db);
  assert.deepEqual((await R.ofPage(leo, s.top.id, s.db)).map(x => [x.title, x.status, x.reply]), [['Launcher', 'declined', 'We have one from last year']]);
  assert.equal((await R.reopen(r.id, s.db)).status, 'new');
});

test('asset types: three to start with, anyone asking can add one, and a request keeps its type', async () => {
  const s = await setup();
  assert.deepEqual((await R.types(s.db)).map(t => t.name), ['Enemy', 'Icon', 'Model']);
  const vfx = await R.addType(mia, '  VFX  ', s.db);
  assert.equal(vfx.name, 'VFX');
  assert.equal((await R.addType(leo, 'vfx', s.db)).id, vfx.id, 'the same name in another case is the same type');
  await assert.rejects(R.addType(mia, '   ', s.db), { status: 400 });
  assert.deepEqual((await R.types(s.db)).map(t => t.name), ['Enemy', 'Icon', 'Model', 'VFX']);

  const r = await R.create(mia, { pageId: s.inner.id, title: 'Frost aura', images: [{ data: PNG }], assetType: 'vfx' }, s.db, noStore);
  assert.equal(r.assetType, 'VFX', 'kept as the list spells it');
  await assert.rejects(R.create(mia, { pageId: s.inner.id, title: 'X', images: [{ data: PNG }], assetType: 'Sound' }, s.db, noStore), { status: 400 });
  const old = await R.create(mia, { pageId: s.inner.id, title: 'No type', images: [{ data: PNG }] }, s.db, noStore);
  assert.equal(old.assetType, null, 'a request from before types still goes through');
  assert.equal((await R.list(s.db)).open.find(x => x.id === r.id).assetType, 'VFX');
});

test('whoever sent a request can fix it while it waits; nobody else, and not once it is dealt with', async () => {
  const s = await setup();
  const r = await R.create(mia, { pageId: s.inner.id, title: 'Frost arua', details: 'Blue', images: [{ data: PNG }], assetType: 'Icon' }, s.db, noStore);
  const mine = (await R.ofPage(mia, s.inner.id, s.db)).find(x => x.id === r.id);
  assert.deepEqual([mine.canEdit, mine.details, mine.assetType], [true, 'Blue', 'Icon']);
  assert.equal((await R.ofPage(leo, s.inner.id, s.db)).find(x => x.id === r.id).canEdit, false);

  const fixed = await R.edit(mia, r.id, { title: ' Frost  aura ', assetType: 'Model' }, s.db);
  assert.deepEqual([fixed.title, fixed.details, fixed.assetType, !!fixed.editedAt], ['Frost aura', 'Blue', 'Model', true]);
  await assert.rejects(R.edit(leo, r.id, { title: 'Mine now' }, s.db), { status: 403 });
  assert.equal((await R.edit(owner, r.id, { details: 'Pale blue' }, s.db)).details, 'Pale blue', 'a site admin can tidy it up too');
  await assert.rejects(R.edit(mia, r.id, { title: '  ' }, s.db), { status: 400 });
  await assert.rejects(R.edit(mia, r.id, { assetType: 'Nope' }, s.db), { status: 400 });

  // Described without a picture: the description still has to say enough.
  const described = await R.create(mia, { pageId: s.inner.id, title: 'Snow', details: 'A long enough description here', noImage: true }, s.db, noStore);
  await assert.rejects(R.edit(mia, described.id, { details: 'Too short' }, s.db), { status: 400 });

  await R.decline(r.id, 'Not this update', 'Owner', s.db);
  await assert.rejects(R.edit(mia, r.id, { title: 'Again' }, s.db), { status: 409 });
  assert.equal((await R.ofPage(mia, s.inner.id, s.db)).find(x => x.id === r.id).canEdit, false);
});

test('from a whiteboard: the board, its section, the unit and the update go along', async () => {
  const W = require('../src/whiteboards');
  const s = await setup();
  const board = await W.create('Icons', 'Leo', s.db, null, [], [s.spring.id, s.spring.id, 'gone']);
  assert.deepEqual(board.updateIds, [s.spring.id], 'no repeats, and none that are not on the Assets board');
  const el = (id, extra) => ({ id, version: 1, versionNonce: 1, index: `a${id}`, x: 0, y: 0, ...extra });
  await W.save(board.id, { elements: [el('f', { type: 'frame', name: 'Rukia' }), el('i', { type: 'image', frameId: 'f' }), el('j', { type: 'image' }), el('t', { type: 'text', text: 'Aizen' })], baseVersion: 0 }, 'Leo', s.db);

  // In a section with a unit's name: that unit and its own update. Leo can't open the Assets board, but the section says it.
  const c = await R.boardContext(leo, board.id, ['i'], s.db);
  assert.deepEqual([c.board.name, c.section, c.cardRef, c.updateId], ['Icons', ['Rukia'], s.rukia.identifier, s.winter.id]);
  assert.deepEqual(c.cards.map(x => x.name), ['Rukia']);
  // Text picked along with it names the unit too; on its own, the board's one update.
  assert.equal((await R.boardContext(mia, board.id, ['j', 't'], s.db)).cardRef, s.aizen.identifier);
  const loose = await R.boardContext(mia, board.id, ['j'], s.db);
  assert.deepEqual([loose.section, loose.cardRef, loose.updateId], [[], null, s.spring.id]);

  const made = await R.create(leo, { boardId: board.id, elementIds: ['i'], title: 'Ability icon', images: [{ data: PNG }], cardRef: c.cardRef, updateId: c.updateId, assetType: 'icon' }, s.db, noStore);
  assert.deepEqual([made.boardId, made.pageId, made.assetType], [board.id, null, 'Icon']);
  assert.deepEqual((await R.ofBoard(leo, board.id, s.db)).map(r => [r.title, r.status, r.elements]), [['Ability icon', 'new', ['i']]]);
  const [waiting] = (await R.list(s.db)).open;
  assert.deepEqual([waiting.context.board.name, waiting.images.length], ['Icons', 1]);
  const taken = await R.accept(made.id, { card: s.rukia.identifier }, 'Owner', s.db);
  const task = await B.findTask(taken.resultRef, s.db);
  const [note] = await s.db.$queryRawUnsafe('SELECT text FROM "BoardNote" WHERE "issueId" = $1', task.id);
  assert.match(note.text, new RegExp(`From: Whiteboard “Icons” › Rukia\\n.*/whiteboard/${board.id}\\?find=i`));
  await assert.rejects(R.create(leo, { boardId: 'nope', title: 'X', images: [{ data: PNG }] }, s.db, noStore), { status: 404 });
});

test('Planning\'s own route never takes a whiteboard, which has its own access', async t => {
  const s = await setup();
  const W = require('../src/whiteboards');
  const { whiteboardRouter } = require('../src/routes/whiteboards');
  const board = await W.create('Icons', 'Leo', s.db);
  const app = express();
  const guard = [(req, _res, next) => { req.user = leo; next(); }];
  app.use('/api/plan', planningRouter({ guard, prisma: s.db }));
  app.use('/api/whiteboards', whiteboardRouter({ guard, prisma: s.db }));
  const server = app.listen(0);
  t.after(() => server.close());
  const post = (path, body) => fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const body = { boardId: board.id, title: 'Icon', noImage: true, details: 'A round icon with a snowflake on it' };
  assert.notEqual((await post('/api/plan/asset-requests', body)).status, 201);
  assert.equal((await post(`/api/whiteboards/${board.id}/asset-requests`, body)).status, 201);
  const get = async path => (await fetch(`http://127.0.0.1:${server.address().port}${path}`)).json();
  assert.deepEqual((await get('/api/whiteboards/updates')).map(u => u.name).sort(), ['Spring Update [7.0]', 'Winter Update [6.0]']);
  assert.equal((await get('/api/whiteboards/asset-types')).length, 3);
  assert.equal((await get(`/api/whiteboards/${board.id}/asset-requests`)).length, 1);
});

test('over HTTP, with pictures bigger than a page may be', async () => {
  const s = await setup();
  const app = express();
  app.use('/api/plan', planningRouter({ prisma: s.db, guard: [(req, _res, next) => { req.user = mia; next(); }] }));
  const server = app.listen(0);
  try {
    const base = `http://127.0.0.1:${server.address().port}/api/plan`;
    const c = await (await fetch(`${base}/pages/${s.inner.id}/asset-context?block=b1`)).json();
    assert.equal(c.cardRef, s.rukia.identifier);
    const big = `data:image/png;base64,${Buffer.concat([Buffer.from(PNG.split(',')[1], 'base64'), Buffer.alloc(4e6)]).toString('base64')}`;
    const post = body => fetch(`${base}/asset-requests`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal((await post({ pageId: s.inner.id, title: 'Petals', images: [{ data: big }] })).status, 201);
    const bad = await post({ pageId: s.inner.id, title: 'Petals' });
    assert.deepEqual([bad.status, (await bad.json()).error], [400, 'Add a picture, or tick No image and describe it']);
    assert.equal((await (await fetch(`${base}/pages/${s.inner.id}/asset-requests`)).json()).length, 1);
    const send = (method, path, body) => fetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.deepEqual((await (await fetch(`${base}/asset-types`)).json()).map(t => t.name), ['Enemy', 'Icon', 'Model']);
    assert.equal((await (await send('POST', '/asset-types', { name: 'Map' })).json()).name, 'Map');
    const made = await (await post({ pageId: s.inner.id, title: 'Petal', images: [{ data: PNG }], assetType: 'Map' })).json();
    const patched = await send('PATCH', `/asset-requests/${made.id}`, { title: 'Petals' });
    assert.deepEqual([patched.status, (await patched.json()).title], [200, 'Petals']);
  } finally { server.close(); }
});
