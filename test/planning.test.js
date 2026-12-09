// The Planning page: teamspaces and who can see them, nested pages, saving, the trash,
// mentions of pages and Assets cards, and the HTTP routes. The database is PGlite.

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { PGlite } = require('@electric-sql/pglite');

process.env.TZ = 'UTC';
const P = require('../src/planning');
const { planningRouter } = require('../src/routes/planning');

async function createDb() {
  const pg = new PGlite();
  await pg.exec(`SET TIME ZONE 'UTC'`);
  await pg.exec(`CREATE TABLE "User" (id TEXT PRIMARY KEY, name TEXT, role TEXT, "pageAccess" TEXT[] DEFAULT '{}');
    INSERT INTO "User" VALUES ('u-owner', 'Owner', 'owner', '{}'), ('u-mia', 'Mia', 'engineer', '{assets}'),
      ('u-leo', 'Leo', 'engineer', '{}'), ('u-ivy', 'Ivy', 'qa', '{}');
    CREATE TABLE "BoardCard" (id TEXT PRIMARY KEY, identifier TEXT, name TEXT, kind TEXT, rarity TEXT, archived BOOLEAN DEFAULT false, "updatedAt" TIMESTAMP DEFAULT now());
    CREATE TABLE "BoardCardTask" (id TEXT PRIMARY KEY, "cardId" TEXT, status TEXT);
    INSERT INTO "BoardCard" (id, identifier, name, kind, rarity) VALUES ('c1', 'ASS-7', 'Ember Knight', 'unit', 'mythic');
    INSERT INTO "BoardCardTask" VALUES ('t1', 'c1', 'done'), ('t2', 'c1', 'in_progress');`);
  return {
    $queryRawUnsafe: async (sql, ...values) => (await pg.query(sql, values)).rows,
    $executeRawUnsafe: async (sql, ...values) => (await pg.query(sql, values)).affectedRows ?? 0,
  };
}

const owner = { id: 'u-owner', name: 'Owner', role: 'owner' };
const mia = { id: 'u-mia', name: 'Mia', role: 'engineer' };
const leo = { id: 'u-leo', name: 'Leo', role: 'engineer' };
const ivy = { id: 'u-ivy', name: 'Ivy', role: 'qa' };
const para = (...content) => ({ id: Math.random().toString(36).slice(2), type: 'paragraph', props: {}, content, children: [] });

test('a teamspace is seen only by its members, and by site admins', async () => {
  const db = await createDb();
  const updates = await P.createSpace(mia, { name: '  Updates ', icon: '🚀', color: 'teal' }, db);
  assert.equal(updates.name, 'Updates');
  assert.equal(updates.role, 'admin');
  assert.deepEqual((await P.spaces(leo, db)).map(s => s.name), []);
  assert.deepEqual((await P.spaces(owner, db)).map(s => [s.name, s.role]), [['Updates', 'admin']]);

  await P.setMember(mia, updates.id, 'u-leo', 'viewer', db);
  assert.deepEqual((await P.spaces(leo, db)).map(s => [s.name, s.role]), [['Updates', 'viewer']]);
  await assert.rejects(P.createPage(leo, updates.id, { title: 'Nope' }, db), { status: 403 });
  await assert.rejects(P.setMember(leo, updates.id, 'u-ivy', 'editor', db), { status: 403 });
  await assert.rejects(P.pages(ivy, updates.id, db), { status: 404 });
  await assert.rejects(P.updateSpace(leo, updates.id, { name: 'Mine' }, db), { status: 403 });
});

test('a teamspace keeps one admin of its own, and anyone can leave', async () => {
  const db = await createDb();
  const s = await P.createSpace(mia, { name: 'Engineering' }, db);
  await assert.rejects(P.setMember(mia, s.id, 'u-mia', 'editor', db), /someone else an admin/);
  await assert.rejects(P.removeMember(mia, s.id, 'u-mia', db), /someone else an admin/);
  await P.setMember(mia, s.id, 'u-leo', 'editor', db);
  await P.removeMember(leo, s.id, 'u-leo', db);
  assert.deepEqual((await P.members(mia, s.id, db)).map(m => [m.name, m.role]), [['Mia', 'admin']]);
  await assert.rejects(P.setMember(mia, s.id, 'u-nobody', 'editor', db), { status: 404 });
  await assert.rejects(P.setMember(mia, s.id, 'u-leo', 'boss', db), { status: 400 });
});

test('pages nest, keep their order, and cannot go inside themselves', async () => {
  const db = await createDb();
  const s = await P.createSpace(mia, { name: 'Updates' }, db);
  const u6 = await P.createPage(mia, s.id, { title: 'Update 6.0 Winter', icon: '❄️' }, db);
  const u7 = await P.createPage(mia, s.id, { title: 'Update 7.0' }, db);
  const trial = await P.createPage(mia, s.id, { parentId: u6.id, title: 'God Goku Trial' }, db);
  const attack = await P.createPage(mia, s.id, { parentId: trial.id, title: 'Attack (1)' }, db);
  assert.deepEqual(attack.path.map(p => p.title), ['Update 6.0 Winter', 'God Goku Trial']);

  const { pages } = await P.pages(mia, s.id, db);
  assert.deepEqual(pages.filter(p => !p.parentId).map(p => p.title), ['Update 6.0 Winter', 'Update 7.0']);
  await assert.rejects(P.movePage(mia, u6.id, { parentId: attack.id }, db), /inside itself/);
  const moved = await P.movePage(mia, trial.id, { parentId: u7.id }, db);
  assert.equal(moved.parentId, u7.id);

  const other = await P.createSpace(mia, { name: 'Marketing' }, db);
  await assert.rejects(P.createPage(mia, other.id, { parentId: u6.id }, db), /another teamspace/);
});

test('a save that started from an old version is turned away with the newer copy', async () => {
  const db = await createDb();
  const s = await P.createSpace(mia, { name: 'Updates' }, db);
  await P.setMember(mia, s.id, 'u-leo', 'editor', db);
  const pg = await P.createPage(mia, s.id, { title: 'Update 6.0' }, db);
  const first = await P.updatePage(mia, pg.id, { doc: [para({ type: 'text', text: 'New units', styles: {} })], baseVersion: pg.version }, db);
  assert.equal(first.saved, true);
  assert.equal(first.version, pg.version + 1);
  await assert.rejects(P.updatePage(leo, pg.id, { doc: [para()], baseVersion: pg.version }, db), err => {
    assert.equal(err.status, 409);
    assert.equal(err.extra.page.doc[0].content[0].text, 'New units');
    return true;
  });
  const renamed = await P.updatePage(leo, pg.id, { title: 'Update 6.0 Winter' }, db);
  assert.equal(renamed.updatedBy, 'Leo');
  await assert.rejects(P.updatePage(mia, pg.id, { doc: { not: 'a list' } }, db), { status: 400 });
});

test('deleting a page takes its children to the trash, and restoring brings them back', async () => {
  const db = await createDb();
  const s = await P.createSpace(mia, { name: 'Updates' }, db);
  const a = await P.createPage(mia, s.id, { title: 'A' }, db);
  const b = await P.createPage(mia, s.id, { parentId: a.id, title: 'B' }, db);
  await P.createPage(mia, s.id, { parentId: b.id, title: 'C' }, db);
  await P.archivePage(mia, a.id, db);
  assert.equal((await P.pages(mia, s.id, db)).pages.length, 0);
  assert.deepEqual((await P.trash(mia, s.id, db)).map(p => p.title), ['A']);
  await assert.rejects(P.page(mia, b.id, db), { status: 404 });
  await P.restorePage(mia, a.id, db);
  assert.deepEqual((await P.pages(mia, s.id, db)).pages.map(p => p.title).sort(), ['A', 'B', 'C']);
});

test('restoring works when the deleted time has microseconds (as on the real database)', async () => {
  const db = await createDb();
  const s = await P.createSpace(mia, { name: 'Updates' }, db);
  const a = await P.createPage(mia, s.id, { title: 'A' }, db);
  await P.createPage(mia, s.id, { parentId: a.id, title: 'B' }, db);
  await P.archivePage(mia, a.id, db);
  await db.$executeRawUnsafe(`UPDATE "PlanPage" SET "archivedAt" = '2026-12-08 10:00:00.123456' WHERE "archivedAt" IS NOT NULL`);
  await P.restorePage(mia, a.id, db);
  assert.deepEqual((await P.pages(mia, s.id, db)).pages.map(p => p.title).sort(), ['A', 'B']);
  assert.equal((await P.trash(mia, s.id, db)).length, 0);
});

test('mentions of pages and cards are kept as links, and shown only to people who can see them', async () => {
  const db = await createDb();
  const s = await P.createSpace(mia, { name: 'Updates' }, db);
  const unit = await P.createPage(mia, s.id, { title: 'Goku God' }, db);
  const update = await P.createPage(mia, s.id, {
    title: 'Update 6.0',
    doc: [para({ type: 'pageLink', props: { pageId: unit.id } }, { type: 'cardLink', props: { ref: 'ass-7' } })],
  }, db);
  assert.deepEqual(P.linksIn(update.doc), [['page', unit.id], ['card', 'ASS-7']]);
  assert.deepEqual((await P.page(mia, unit.id, db)).backlinks.map(p => p.title), ['Update 6.0']);
  assert.deepEqual((await P.backlinks(mia, 'card', 'ASS-7', db)).map(p => p.title), ['Update 6.0']);
  assert.deepEqual(await P.backlinks(leo, 'card', 'ASS-7', db), []);

  // Mia has the Assets box ticked; Leo doesn't, so he isn't offered cards.
  const found = await P.search(mia, 'ember', db);
  assert.deepEqual(found.cards.map(c => c.ref), ['ASS-7']);
  assert.deepEqual((await P.search(mia, '7', db)).cards.map(c => c.name), ['Ember Knight']);
  assert.deepEqual((await P.search(mia, 'goku', db)).pages.map(p => p.title), ['Goku God']);
  assert.deepEqual((await P.search(leo, 'ember', db)).cards, []);
  assert.deepEqual(await P.cards(mia, ['ASS-7'], db), [{ ref: 'ASS-7', name: 'Ember Knight', kind: 'unit', rarity: 'mythic', tasks: 2, done: 1 }]);
});

test('the routes check who is asking, and a 409 carries the newer copy', async () => {
  const db = await createDb();
  let as = mia;
  const app = express();
  app.use('/api/plan', planningRouter({ guard: [(req, res, next) => { req.user = as; next(); }], prisma: db }));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api/plan`;
  const call = async (method, path, body) => {
    const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  try {
    const space = await call('POST', '/spaces', { name: 'Updates' });
    assert.equal(space.status, 201);
    const page = await call('POST', `/spaces/${space.body.id}/pages`, { title: 'Update 8.0' });
    assert.equal(page.status, 201);
    assert.equal((await call('PATCH', `/pages/${page.body.id}`, { doc: [], baseVersion: 0 })).status, 200);
    const stale = await call('PATCH', `/pages/${page.body.id}`, { doc: [], baseVersion: 0 });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.page.version, 1);

    as = leo;
    assert.equal((await call('GET', `/pages/${page.body.id}`)).status, 404);
    assert.deepEqual((await call('GET', '/spaces')).body, []);
    as = mia;
    assert.equal((await call('PUT', `/spaces/${space.body.id}/members/u-leo`, { role: 'viewer' })).status, 200);
    as = leo;
    assert.equal((await call('GET', `/pages/${page.body.id}`)).body.role, 'viewer');
    assert.equal((await call('DELETE', `/pages/${page.body.id}`)).status, 403);
  } finally {
    server.close();
  }
});

// ── databases ──

const UNITS = {
  titleName: 'Unit',
  properties: [
    { id: 'rarity', name: 'Rarity', type: 'select', options: [{ id: 'myth', name: 'Mythic', color: 'red' }, { id: 'leg', name: 'Legendary', color: 'amber' }] },
    { id: 'tags', name: 'Tags', type: 'multi_select', options: [{ id: 'aoe', name: 'AoE', color: 'blue' }, { id: 'dps', name: 'DPS', color: 'pink' }] },
    { id: 'card', name: 'Card', type: 'card' },
    { id: 'cost', name: 'Cost', type: 'number' },
    { id: 'shiny', name: 'Shiny', type: 'checkbox' },
    { id: 'due', name: 'Due', type: 'date' },
    { id: 'owner', name: 'Owner', type: 'person' },
  ],
  views: [{ id: 'all', name: 'All units', type: 'table' }, { id: 'by', name: 'By rarity', type: 'board', groupBy: 'rarity' }],
};

test('a database starts with Status, a table and a board, and its rows stay out of the sidebar', async () => {
  const db = await createDb();
  const s = await P.createSpace(mia, { name: 'Updates' }, db);
  const units = await P.createPage(mia, s.id, { title: 'Units', kind: 'database' }, db);
  assert.equal(units.kind, 'database');
  assert.deepEqual(units.schema.properties.map(p => p.name), ['Status']);
  assert.deepEqual(units.schema.views.map(v => [v.type, v.groupBy]), [['table', null], ['board', 'status']]);
  const row = await P.createPage(mia, s.id, { parentId: units.id, title: 'Ember Knight', props: { status: 'doing' } }, db);
  assert.deepEqual(row.props, { status: 'doing' });
  assert.equal(row.database.id, units.id);
  assert.deepEqual((await P.pages(mia, s.id, db)).pages.map(p => p.title), ['Units']);
  assert.equal((await P.spaces(mia, db))[0].pages, 1);
  const out = await P.rows(mia, units.id, db);
  assert.deepEqual(out.rows.map(r => [r.title, r.props.status]), [['Ember Knight', 'doing']]);
  await assert.rejects(P.createPage(mia, s.id, { parentId: units.id, kind: 'database' }, db), { status: 400 });
  await assert.rejects(P.createPage(mia, s.id, { title: 'Loose', props: { status: 'doing' } }, db), { status: 400 });
});

test('row values are checked against their property, merged, and cleared with null', async () => {
  const db = await createDb();
  const s = await P.createSpace(mia, { name: 'Updates' }, db);
  const units = await P.createPage(mia, s.id, { title: 'Units', kind: 'database', schema: UNITS }, db);
  const row = await P.createPage(mia, s.id, { parentId: units.id, title: 'Ember Knight' }, db);
  let r = await P.setProps(mia, row.id, { rarity: 'myth', tags: ['aoe', 'dps', 'aoe'], cost: '450', shiny: true, due: '2026-12-31', owner: 'u-leo' }, db);
  assert.deepEqual(r.props, { rarity: 'myth', tags: ['aoe', 'dps'], cost: 450, shiny: true, due: '2026-12-31', owner: 'u-leo' });
  r = await P.setProps(mia, row.id, { cost: null, rarity: 'leg' }, db);
  assert.deepEqual(r.props, { rarity: 'leg', tags: ['aoe', 'dps'], shiny: true, due: '2026-12-31', owner: 'u-leo' });
  for (const bad of [{ rarity: 'nope' }, { tags: ['aoe', 'x'] }, { cost: 'lots' }, { due: '31/12/2026' }, { owner: 'u-ghost' }, { card: 'not a card' }, { missing: 1 }]) {
    await assert.rejects(P.setProps(mia, row.id, bad, db), { status: 400 }, JSON.stringify(bad));
  }
  await assert.rejects(P.setProps(leo, row.id, { cost: 1 }, db), { status: 404 });
  const plain = await P.createPage(mia, s.id, { title: 'Notes' }, db);
  await assert.rejects(P.setProps(mia, plain.id, { cost: 1 }, db), { status: 400 });
});

test('a Card property links the row to the card, both ways', async () => {
  const db = await createDb();
  const s = await P.createSpace(mia, { name: 'Updates' }, db);
  const units = await P.createPage(mia, s.id, { title: 'Units', kind: 'database', schema: UNITS }, db);
  const row = await P.createPage(mia, s.id, { parentId: units.id, title: 'Ember Knight', props: { card: 'ass-7' } }, db);
  assert.equal(row.props.card, 'ASS-7');
  assert.deepEqual(row.cards.map(c => [c.ref, c.name, c.done, c.tasks]), [['ASS-7', 'Ember Knight', 1, 2]]);
  assert.deepEqual((await P.backlinks(mia, 'card', 'ASS-7', db)).map(p => p.title), ['Ember Knight']);
  const out = await P.rows(mia, units.id, db);
  assert.deepEqual(out.cards.map(c => c.ref), ['ASS-7']);
  // Leo can't see the board, so he gets no card details, even once he is in the teamspace.
  await P.setMember(mia, s.id, 'u-leo', 'viewer', db);
  assert.deepEqual((await P.rows(leo, units.id, db)).cards, []);
  await P.setProps(mia, row.id, { card: null }, db);
  assert.deepEqual(await P.backlinks(mia, 'card', 'ASS-7', db), []);
});

test('a gallery view, and each row’s peek: its first image, else its first lines', async () => {
  const db = await createDb();
  const s = await P.createSpace(mia, { name: 'Updates' }, db);
  const gallery = { ...UNITS, views: [{ id: 'g', name: '', type: 'gallery' }, { id: 'g2', name: 'Plain', type: 'gallery', cover: 'none' }] };
  const units = await P.createPage(mia, s.id, { title: 'Units', kind: 'database', schema: gallery }, db);
  assert.deepEqual(units.schema.views.map(v => [v.type, v.name, v.cover]), [['gallery', 'Gallery', 'content'], ['gallery', 'Plain', 'none']]);
  const img = { id: 'i1', type: 'image', props: { url: 'https://cdn.example/femto.png' }, content: [], children: [] };
  const check = (text, checked) => ({ id: text, type: 'checkListItem', props: { checked }, content: [{ type: 'text', text, styles: {} }], children: [] });
  await P.createPage(mia, s.id, { parentId: units.id, title: 'Femto', doc: [para({ type: 'text', text: 'Lore', styles: {} }), img] }, db);
  await P.createPage(mia, s.id, { parentId: units.id, title: 'Kafka', doc: [check('Model', true), check('VFX', false)] }, db);
  await P.createPage(mia, s.id, { parentId: units.id, title: 'Empty' }, db);
  const out = await P.rows(mia, units.id, db);
  assert.deepEqual(out.rows.map(r => [r.title, r.peek]), [
    ['Femto', { image: 'https://cdn.example/femto.png' }],
    ['Kafka', { lines: [{ type: 'checkListItem', text: 'Model', checked: true }, { type: 'checkListItem', text: 'VFX', checked: false }] }],
    ['Empty', null],
  ]);
  assert.equal(out.rows[0].doc, undefined, 'the rows list does not carry whole pages');
  await assert.rejects(P.updateSchema(mia, units.id, { ...gallery, views: [{ id: 'x', type: 'calendar' }] }, db), { status: 400 });
  // /gallery makes a database that opens on a gallery, with the usual Status, table and board behind it.
  const made = await P.createPage(mia, s.id, { title: '', kind: 'database', start: 'gallery' }, db);
  assert.deepEqual(made.schema.views.map(v => v.type), ['gallery', 'table', 'board']);
  assert.deepEqual(made.schema.properties.map(p => p.name), ['Status']);
});

test('deleting a property, or changing its type, clears its values', async () => {
  const db = await createDb();
  const s = await P.createSpace(mia, { name: 'Updates' }, db);
  const units = await P.createPage(mia, s.id, { title: 'Units', kind: 'database', schema: UNITS }, db);
  const row = await P.createPage(mia, s.id, { parentId: units.id, title: 'Ember Knight', props: { card: 'ASS-7', cost: 5, rarity: 'myth' } }, db);
  const next = { ...UNITS, properties: UNITS.properties.filter(p => p.id !== 'card').map(p => (p.id === 'cost' ? { ...p, type: 'text' } : p)) };
  const saved = await P.updateSchema(mia, units.id, next, db);
  assert.equal(saved.schema.properties.find(p => p.id === 'cost').type, 'text');
  const after = await P.page(mia, row.id, db);
  assert.deepEqual(after.props, { rarity: 'myth' });
  assert.deepEqual(await P.backlinks(mia, 'card', 'ASS-7', db), []);
  // A board grouped by a property that is no longer a select is grouped by nothing.
  const regrouped = await P.updateSchema(mia, units.id, { ...next, properties: next.properties.filter(p => p.id !== 'rarity') }, db);
  assert.equal(regrouped.schema.views.find(v => v.id === 'by').groupBy, null);
  for (const bad of [{ properties: [{ id: 'a', name: 'A', type: 'colour' }] }, { properties: [{ id: 'a', name: 'A', type: 'text' }, { id: 'a', name: 'B', type: 'text' }] }, { views: [{ id: 'v', type: 'calendar' }] }]) {
    await assert.rejects(P.updateSchema(mia, units.id, bad, db), { status: 400 }, JSON.stringify(bad));
  }
  await assert.rejects(P.updateSchema(mia, row.id, next, db), { status: 400 });
});

test('the database routes', async () => {
  const db = await createDb();
  const app = express();
  let as = mia;
  app.use('/api/plan', planningRouter({ guard: [(req, res, next) => { req.user = as; next(); }], prisma: db }));
  const server = app.listen(0);
  const url = `http://127.0.0.1:${server.address().port}/api/plan`;
  const call = async (method, path, body) => {
    const res = await fetch(url + path, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  try {
    const s = (await call('POST', '/spaces', { name: 'Updates' })).body;
    const units = (await call('POST', `/spaces/${s.id}/pages`, { title: 'Units', kind: 'database' })).body;
    const row = (await call('POST', `/spaces/${s.id}/pages`, { parentId: units.id, title: 'Ember Knight' })).body;
    assert.equal((await call('PATCH', `/pages/${row.id}/props`, { status: 'done' })).body.props.status, 'done');
    assert.equal((await call('PATCH', `/pages/${row.id}/props`, { status: 'nope' })).status, 400);
    const schema = { ...units.schema, properties: [...units.schema.properties, { id: 'card', name: 'Card', type: 'card' }] };
    assert.equal((await call('PUT', `/pages/${units.id}/schema`, schema)).status, 200);
    const list = (await call('GET', `/pages/${units.id}/rows`)).body;
    assert.deepEqual(list.schema.properties.map(p => p.id), ['status', 'card']);
    assert.deepEqual(list.rows.map(r => r.props), [{ status: 'done' }]);
    as = ivy;
    assert.equal((await call('GET', `/pages/${units.id}/rows`)).status, 404);
  } finally {
    server.close();
  }
});
