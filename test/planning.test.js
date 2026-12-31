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

test('a page moves to another teamspace with everything under it, given edit rights in both', async () => {
  const db = await createDb();
  const guild = await P.createSpace(mia, { name: 'Guild Rework' }, db);
  const master = await P.createSpace(mia, { name: 'Master Planner' }, db);
  await P.createPage(mia, master.id, { title: 'Already here' }, db);
  const page = await P.createPage(mia, guild.id, { title: 'Guild Rework' }, db);
  const sub = await P.createPage(mia, guild.id, { parentId: page.id, title: 'Ranks' }, db);
  const units = await P.createPage(mia, guild.id, { parentId: page.id, title: 'Perks', kind: 'database' }, db);
  const row = await P.createPage(mia, guild.id, { parentId: units.id, title: 'Faster raids' }, db);
  const binned = await P.createPage(mia, guild.id, { parentId: page.id, title: 'Old idea' }, db);
  await P.archivePage(mia, binned.id, db);

  // Leo can edit where it is but only view where it would go.
  await P.setMember(mia, guild.id, 'u-leo', 'editor', db);
  await P.setMember(mia, master.id, 'u-leo', 'viewer', db);
  await assert.rejects(P.movePage(leo, page.id, { spaceId: master.id }, db), { status: 403 });
  // Under a page of the teamspace it is leaving, but sent to another: refused.
  await assert.rejects(P.movePage(mia, sub.id, { spaceId: master.id, parentId: page.id }, db), /not in the teamspace/);

  const moved = await P.movePage(mia, page.id, { spaceId: master.id }, db);
  assert.deepEqual([moved.spaceId, moved.parentId, moved.fromSpaceId], [master.id, null, guild.id]);
  assert.deepEqual((await P.pages(mia, master.id, db)).pages.map(p => p.title).sort(), ['Already here', 'Guild Rework', 'Perks', 'Ranks']);
  assert.deepEqual((await P.pages(mia, guild.id, db)).pages, []);
  assert.equal((await P.page(mia, row.id, db)).spaceId, master.id, "a database's rows go with it");
  assert.deepEqual((await P.trash(mia, master.id, db)).map(p => p.title), ['Old idea'], 'and so does what was in the trash');
  assert.equal((await P.trash(mia, guild.id, db)).length, 0);

  // Into a page over there, and back again.
  const there = (await P.pages(mia, master.id, db)).pages.find(p => p.title === 'Already here');
  assert.equal((await P.movePage(mia, sub.id, { parentId: there.id }, db)).parentId, there.id);
  assert.equal((await P.movePage(mia, page.id, { spaceId: guild.id }, db)).spaceId, guild.id);
  assert.equal((await P.page(mia, sub.id, db)).spaceId, master.id, 'a page moved out from under it stays where it went');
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

test('whiteboards are offered by name, and only to people who can open Whiteboard', async () => {
  const W = require('../src/whiteboards');
  const db = await createDb();
  await db.$executeRawUnsafe(`UPDATE "User" SET "pageAccess" = '{whiteboard}' WHERE id = 'u-mia'`);
  const map = await W.create('Winter map', 'Owner', db);
  const shop = await W.create('Shop 100% layout', 'Owner', db);
  const names = async (user, q) => (await P.search(user, q, db)).boards.map(b => b.name).sort();

  assert.deepEqual(await names(mia, 'winter'), ['Winter map']);
  assert.deepEqual(await names(mia, '100%'), ['Shop 100% layout']);
  assert.deepEqual(await names(mia, 'nothing'), []);
  assert.deepEqual(await names(mia, ''), ['Shop 100% layout', 'Winter map']);
  assert.deepEqual(await names(mia, 'whiteboard'), ['Shop 100% layout', 'Winter map']);
  assert.deepEqual(await names(mia, 'whiteboard map'), ['Winter map']);
  assert.deepEqual(await names({ id: 'u-plan', role: 'planner' }, 'winter'), ['Winter map']);
  assert.deepEqual(await names(owner, 'winter'), ['Winter map']);
  assert.deepEqual(await names(leo, 'winter'), []);

  assert.deepEqual(await P.boards(leo, [map.id], db), { canOpen: false, boards: [] });
  await W.rename(map.id, { name: 'Frost map' }, db);
  assert.deepEqual(await P.boards(mia, [map.id], db), { canOpen: true, boards: [{ id: map.id, name: 'Frost map' }] });
  await W.remove(shop.id, 'Owner', db);
  assert.deepEqual(await P.boards(mia, [shop.id], db), { canOpen: true, boards: [] });
  assert.deepEqual(await names(mia, 'shop'), []);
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

test('Status: choices in three groups, a new database starts with one, and Select ↔ Status keeps the values', async () => {
  const db = await createDb();
  const s = await P.createSpace(mia, { name: 'Updates' }, db);
  const fresh = await P.createPage(mia, s.id, { title: 'Bugs', kind: 'database' }, db);
  const st = fresh.schema.properties[0];
  assert.equal(st.type, 'status');
  assert.deepEqual(st.options.map(o => [o.id, o.group]), [['todo', 'todo'], ['doing', 'doing'], ['done', 'done']]);
  assert.equal(fresh.schema.views.find(v => v.type === 'board').groupBy, 'status', 'a board groups by a Status');

  // Choices are put in their groups' order; a choice without a group is to do.
  const mixed = await P.updateSchema(mia, fresh.id, { ...fresh.schema, properties: [{ id: 'status', name: 'Status', type: 'status', options: [
    { id: 'shipped', name: 'Shipped', color: 'green', group: 'done' }, { id: 'wip', name: 'WIP', color: 'amber', group: 'doing' }, { id: 'idea', name: 'Idea' },
  ] }] }, db);
  assert.deepEqual(mixed.schema.properties[0].options.map(o => [o.id, o.group]), [['idea', 'todo'], ['wip', 'doing'], ['shipped', 'done']]);
  // An empty Status gets the usual three.
  const empty = await P.updateSchema(mia, fresh.id, { ...fresh.schema, properties: [{ id: 'status', name: 'Status', type: 'status' }] }, db);
  assert.deepEqual(empty.schema.properties[0].options.map(o => o.name), ['Not started', 'In progress', 'Done']);

  const units = await P.createPage(mia, s.id, { title: 'Units', kind: 'database', schema: UNITS }, db);
  const row = await P.createPage(mia, s.id, { parentId: units.id, title: 'Ember Knight', props: { rarity: 'myth' } }, db);
  const asStatus = { ...UNITS, properties: UNITS.properties.map(p => (p.id === 'rarity' ? { ...p, type: 'status' } : p)) };
  const saved = await P.updateSchema(mia, units.id, asStatus, db);
  assert.deepEqual(saved.schema.properties[0].options.map(o => o.group), ['todo', 'todo']);
  assert.equal(saved.schema.views.find(v => v.id === 'by').groupBy, 'rarity', 'still grouped by it');
  assert.deepEqual((await P.page(mia, row.id, db)).props, { rarity: 'myth' }, 'Select to Status keeps the value');
  assert.deepEqual((await P.setProps(mia, row.id, { rarity: 'leg' }, db)).props, { rarity: 'leg' });
  await assert.rejects(P.setProps(mia, row.id, { rarity: 'nope' }, db), { status: 400 });
  await P.updateSchema(mia, units.id, UNITS, db);
  assert.deepEqual((await P.page(mia, row.id, db)).props, { rarity: 'leg' }, 'and back again');
});

test('Files & media: a list of files by address, and uploads go to storage under the row', async () => {
  const db = await createDb();
  const s = await P.createSpace(mia, { name: 'Updates' }, db);
  const withFiles = { ...UNITS, properties: [...UNITS.properties, { id: 'art', name: 'Art', type: 'files' }],
    views: [...UNITS.views, { id: 'g', name: 'Art', type: 'gallery', cover: 'art' }, { id: 'g2', name: 'Bad', type: 'gallery', cover: 'cost' }] };
  const units = await P.createPage(mia, s.id, { title: 'Units', kind: 'database', schema: withFiles }, db);
  assert.deepEqual(units.schema.views.slice(2).map(v => v.cover), ['art', 'content'], 'a gallery can show a Files property, not a number');
  const row = await P.createPage(mia, s.id, { parentId: units.id, title: 'Ember Knight' }, db);

  const r = await P.setProps(mia, row.id, { art: [
    { url: 'https://cdn.example/ember%20knight.png', type: 'image/png', size: 2048, extra: 'dropped' },
    'https://cdn.example/sheet.pdf?v=2',
  ] }, db);
  assert.deepEqual(r.props.art, [
    { url: 'https://cdn.example/ember%20knight.png', name: 'ember knight.png', type: 'image/png', size: 2048 },
    { url: 'https://cdn.example/sheet.pdf?v=2', name: 'sheet.pdf' },
  ]);
  for (const bad of [{ art: ['javascript:alert(1)'] }, { art: [{ name: 'no address' }] }, { art: Array.from({ length: 21 }, (_, i) => `https://x.example/${i}.png`) }]) {
    await assert.rejects(P.setProps(mia, row.id, bad, db), { status: 400 }, JSON.stringify(bad).slice(0, 60));
  }
  assert.deepEqual((await P.setProps(mia, row.id, { art: [] }, db)).props.art, undefined, 'an empty list clears it');

  const stored = [];
  const store = { isConfigured: () => true, uploadBuffer: async (data, key, type) => { stored.push({ key, type, n: data.length }); return `https://media.example/${key}`; } };
  const up = await P.uploadFile(mia, row.id, { data: Buffer.from('png!'), name: 'Ember Knight (final).png', type: 'image/png' }, db, store);
  assert.equal(up.name, 'Ember Knight (final).png');
  assert.equal(up.type, 'image/png');
  assert.equal(up.size, 4);
  assert.match(stored[0].key, new RegExp(`^planning/${s.id}/${row.id}/[\\w-]+-Ember-Knight-final-.png$`));
  assert.equal(up.url, `https://media.example/${stored[0].key}`);
  // A web page is stored as plain text, so the bucket never serves it as one.
  assert.equal((await P.uploadFile(mia, row.id, { data: Buffer.from('<p>'), name: 'x.html', type: 'text/html' }, db, store)).type, 'text/plain');

  await assert.rejects(P.uploadFile(leo, row.id, { data: Buffer.from('x'), name: 'x' }, db, store), { status: 404 }, 'not in the teamspace');
  await P.setMember(mia, s.id, 'u-leo', 'viewer', db);
  await assert.rejects(P.uploadFile(leo, row.id, { data: Buffer.from('x'), name: 'x' }, db, store), { status: 403 }, 'a viewer');
  await assert.rejects(P.uploadFile(mia, row.id, { data: Buffer.alloc(0), name: 'x' }, db, store), { status: 400 });
  await assert.rejects(P.uploadFile(mia, row.id, { data: Buffer.from('x'), name: 'x' }, db, { isConfigured: () => false }), { status: 503 });
  const plain = await P.createPage(mia, s.id, { title: 'Notes' }, db);
  assert.match((await P.uploadFile(mia, plain.id, { data: Buffer.from('x'), name: 'x.png', type: 'image/png' }, db, store)).url, new RegExp(`/planning/${s.id}/${plain.id}/`), 'any page takes a picture');
  await assert.rejects(P.uploadFile(mia, units.id, { data: Buffer.from('x'), name: 'x' }, db, store), { status: 400 }, 'the database itself has no body');
  // Turning Files into Text clears it, as any other change of type does.
  await P.setProps(mia, row.id, { art: ['https://cdn.example/a.png'] }, db);
  await P.updateSchema(mia, units.id, { ...withFiles, properties: withFiles.properties.map(p => (p.id === 'art' ? { ...p, type: 'text' } : p)) }, db);
  assert.equal((await P.page(mia, row.id, db)).props.art, undefined);
});

test('the upload route takes the raw file and its name', async () => {
  const db = await createDb();
  const bucket = require('../src/bucket');
  const mem = require('./helpers/memory-bucket').memoryBucket();
  bucket.useStore(mem);
  const app = express();
  app.use('/api/plan', planningRouter({ guard: [(req, res, next) => { req.user = mia; next(); }], prisma: db }));
  const server = app.listen(0);
  const url = `http://127.0.0.1:${server.address().port}/api/plan`;
  try {
    const json = (path, body) => fetch(url + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json());
    const s = await json('/spaces', { name: 'Updates' });
    const units = await json(`/spaces/${s.id}/pages`, { title: 'Units', kind: 'database' });
    const row = await json(`/spaces/${s.id}/pages`, { parentId: units.id, title: 'Ember Knight' });
    const res = await fetch(`${url}/pages/${row.id}/files`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'x-file-type': 'image/png', 'x-file-name': encodeURIComponent('Ëmber art.png') }, body: 'PNGDATA' });
    assert.equal(res.status, 201);
    const out = await res.json();
    assert.deepEqual([out.name, out.type, out.size], ['Ëmber art.png', 'image/png', 7]);
    const [[key, file]] = [...mem.files];
    assert.equal(file.data.toString(), 'PNGDATA');
    assert.equal(file.type, 'image/png');
    assert.equal(out.url, bucket.urlFor(key), 'opened through /files');
  } finally {
    server.close();
    bucket.useStore(null);
  }
});

async function unitsWith(db, properties) {
  const s = await P.createSpace(mia, { name: 'Art' }, db);
  const d = await P.createPage(mia, s.id, { title: 'Units', kind: 'database' }, db);
  const { schema } = await P.updateSchema(mia, d.id, { ...d.schema, properties }, db);
  return { s, d, schema };
}

test('duplicating a row copies its values, body, icon and cover, right after the original', async () => {
  const db = await createDb();
  const { s, d } = await unitsWith(db, [{ id: 'cost', name: 'Cost', type: 'number' }]);
  const doc = [para({ type: 'text', text: 'Kit', styles: {} }), { type: 'image', props: { url: 'https://x.example/a.png' } }];
  const a = await P.createPage(mia, s.id, { parentId: d.id, title: 'Ember', icon: '🔥', doc, props: { cost: 5 } }, db);
  await P.createPage(mia, s.id, { parentId: d.id, title: 'Frost' }, db);
  await P.updatePage(mia, a.id, { cover: 'https://x.example/a.png' }, db);
  const copy = await P.duplicatePage(mia, a.id, db);
  assert.notEqual(copy.id, a.id);
  assert.deepEqual([copy.title, copy.icon, copy.cover, copy.props], ['Ember (copy)', '🔥', 'https://x.example/a.png', { cost: 5 }]);
  assert.deepEqual(copy.doc, doc);
  assert.deepEqual((await P.rows(mia, d.id, db)).rows.map(r => r.title), ['Ember', 'Ember (copy)', 'Frost']);
  await P.duplicatePage(mia, a.id, db);
  assert.equal((await P.rows(mia, d.id, db)).rows[3].title, 'Frost');
  // Changing the copy leaves the original alone, and a long name still fits.
  await P.setProps(mia, copy.id, { cost: 9 }, db);
  assert.equal((await P.page(mia, a.id, db)).props.cost, 5);
  await P.updatePage(mia, a.id, { title: 'x'.repeat(200) }, db);
  assert.equal((await P.duplicatePage(mia, a.id, db)).title.length, 200);
  await assert.rejects(P.duplicatePage(mia, d.id, db), { status: 400 });
  await P.setMember(mia, s.id, 'u-leo', 'viewer', db);
  await assert.rejects(P.duplicatePage(leo, a.id, db), { status: 403 });
  await assert.rejects(P.duplicatePage(ivy, a.id, db), { status: 404 });
});

test('the picture chosen for a card is its peek while it is on the page, nested ones too', async () => {
  const db = await createDb();
  const { s, d } = await unitsWith(db, []);
  const pic = n => ({ type: 'image', props: { url: `https://x.example/${n}.png` }, children: [] });
  const r = await P.createPage(mia, s.id, { parentId: d.id, title: 'Ember', doc: [pic('one'), { type: 'toggleListItem', content: [], children: [pic('two')] }, pic('three')] }, db);
  const peek = async () => (await P.rows(mia, d.id, db)).rows[0].peek;
  assert.deepEqual(await peek(), { image: 'https://x.example/one.png' });
  await P.updatePage(mia, r.id, { cover: 'https://x.example/two.png' }, db);
  assert.deepEqual(await peek(), { image: 'https://x.example/two.png' });
  await P.updatePage(mia, r.id, { doc: [pic('one'), pic('three')] }, db);
  assert.deepEqual(await peek(), { image: 'https://x.example/one.png' }, 'taken off the page: back to the first');
  await P.updatePage(mia, r.id, { cover: null }, db);
  assert.equal((await P.page(mia, r.id, db)).cover, null);
  await assert.rejects(P.updatePage(mia, r.id, { cover: 'javascript:alert(1)' }, db), { status: 400 });
});

test('choices: reordering keeps every value, deleting one clears it from every row, and the new colours are kept', async () => {
  const db = await createDb();
  const opt = (id, color = 'blue') => ({ id, name: id.toUpperCase(), color });
  const { s, d, schema } = await unitsWith(db, [
    { id: 'rarity', name: 'Rarity', type: 'select', options: [opt('a', 'brown'), opt('b', 'default'), opt('c', 'plaid')] },
    { id: 'tags', name: 'Tags', type: 'multi_select', options: [opt('a'), opt('b'), opt('c')] },
  ]);
  assert.deepEqual(schema.properties[0].options.map(o => o.color), ['brown', 'default', 'slate']);
  const add = (title, props) => P.createPage(mia, s.id, { parentId: d.id, title, props }, db);
  await add('1', { rarity: 'a', tags: ['c', 'a'] });
  await add('2', { rarity: 'b', tags: ['a'] });
  await add('3', {});
  const values = async () => (await P.rows(mia, d.id, db)).rows.map(r => r.props);
  const before = await values();
  const withOptions = fn => ({ ...schema, properties: schema.properties.map(p => ({ ...p, options: fn(p.options) })) });
  const out = await P.updateSchema(mia, d.id, withOptions(o => [...o].reverse()), db);
  assert.deepEqual(out.schema.properties[1].options.map(o => o.id), ['c', 'b', 'a']);
  assert.deepEqual(await values(), before);
  await P.updateSchema(mia, d.id, withOptions(o => o.filter(x => x.id !== 'a')), db);
  assert.deepEqual(await values(), [{ tags: ['c'] }, { rarity: 'b' }, {}]);
});

test('the duplicate route makes the copy', async () => {
  const db = await createDb();
  const { s, d } = await unitsWith(db, []);
  const r = await P.createPage(mia, s.id, { parentId: d.id, title: 'Ember' }, db);
  const app = express();
  app.use('/api/plan', planningRouter({ prisma: db, guard: [(req, _res, next) => { req.user = mia; next(); }] }));
  const server = app.listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/plan/pages/${r.id}/duplicate`, { method: 'POST' });
    assert.equal(res.status, 201);
    assert.equal((await res.json()).title, 'Ember (copy)');
  } finally { server.close(); }
});

test('a view keeps its filters, less the ones its properties no longer suit', async () => {
  const db = await createDb();
  const { d, schema } = await unitsWith(db, [
    { id: 'rarity', name: 'Rarity', type: 'select', options: [{ id: 'a', name: 'Rare', color: 'hotpink' }, { id: 'b', name: 'Epic', color: 'navy' }] },
    { id: 'cost', name: 'Cost', type: 'number' }, { id: 'due', name: 'Due', type: 'date' }, { id: 'ok', name: 'OK', type: 'checkbox' },
  ]);
  assert.deepEqual(schema.properties[0].options.map(o => o.color), ['hotpink', 'navy']);
  assert.equal(schema.views[0].filters, undefined);
  const save = async (next, filters) => (await P.updateSchema(mia, d.id, { ...next, views: [{ ...next.views[0], filters }] }, db)).schema;
  const good = [
    { prop: 'title', op: 'has', value: 'ember' }, { prop: 'rarity', op: 'any', value: ['a', 'b'] }, { prop: 'cost', op: 'gte', value: 300 },
    { prop: 'due', op: 'before', value: '2026-12-31' }, { prop: 'ok', op: 'yes', value: null }, { prop: 'cost', op: 'is', value: null },
  ];
  const kept = await save(schema, [...good, { prop: 'gone', op: 'is', value: 1 }, { prop: 'cost', op: 'has', value: '3' }, null]);
  assert.deepEqual(kept.views[0].filters, good, 'one still waiting for its value is kept');
  const less = { ...kept, properties: kept.properties.filter(p => p.id !== 'cost').map(p => (p.id === 'rarity' ? { ...p, options: p.options.slice(1) } : p.id === 'due' ? { ...p, type: 'text' } : p)) };
  assert.deepEqual((await save(less, good)).views[0].filters, [good[0], { prop: 'rarity', op: 'any', value: ['b'] }, good[4]]);
});

test('a card picture keeps where it was moved to, and a copy of the row has it too', async () => {
  const db = await createDb();
  const { s, d } = await unitsWith(db, []);
  const r = await P.createPage(mia, s.id, { parentId: d.id, title: 'Ember' }, db);
  const pos = { url: 'https://x.example/one.png', x: 12.345, y: 100, zoom: 1.5 };
  const saved = { ...pos, x: 12.35 };
  assert.deepEqual((await P.updatePage(mia, r.id, { coverPos: pos }, db)).coverPos, saved);
  assert.deepEqual((await P.rows(mia, d.id, db)).rows[0].coverPos, saved);
  assert.deepEqual((await P.duplicatePage(mia, r.id, db)).coverPos, saved);
  for (const bad of [{ ...pos, x: 101 }, { ...pos, zoom: 0 }, { ...pos, y: '5' }, { ...pos, url: 'javascript:1' }, { x: 1, y: 1, zoom: 1 }]) {
    await assert.rejects(P.updatePage(mia, r.id, { coverPos: bad }, db), { status: 400 });
  }
  assert.equal((await P.updatePage(mia, r.id, { coverPos: null }, db)).coverPos, null);
});

test('the cleanup keeps pictures that are in a page’s body, and drops ones taken out', async () => {
  const db = await createDb();
  const bucket = require('../src/bucket');
  const mem = require('./helpers/memory-bucket').memoryBucket();
  bucket.useStore(mem);
  try {
    const s = await P.createSpace(mia, { name: 'Notes' }, db);
    const a = await P.createPage(mia, s.id, { title: 'A' }, db);
    const b = await P.createPage(mia, s.id, { title: 'B' }, db);
    const up = () => P.uploadFile(mia, a.id, { data: Buffer.from('png'), name: 'image.png', type: 'image/png' }, db);
    const [own, moved, dropped] = [await up(), await up(), await up()];
    const pic = f => ({ type: 'image', props: { url: f.url }, children: [] });
    await P.updatePage(mia, a.id, { doc: [{ type: 'toggleListItem', content: [], children: [pic(own)] }] }, db);
    await P.updatePage(mia, b.id, { doc: [pic(moved)] }, db);
    for (const k of mem.files.keys()) mem.age(k, 2 * 86400000);
    assert.equal((await P.sweepFiles(db)).removed, 1);
    assert.deepEqual([...mem.files.keys()].map(bucket.urlFor).sort(), [own.url, moved.url].sort());
    assert.ok(![...mem.files.keys()].map(bucket.urlFor).includes(dropped.url));
  } finally { bucket.useStore(null); }
});

test('a shared link: that page only, read without signing in, turned off by its editors', async () => {
  const db = await createDb();
  const s = await P.createSpace(mia, { name: 'Updates' }, db);
  await P.setMember(mia, s.id, 'u-leo', 'viewer', db);
  const units = await P.createPage(mia, s.id, { title: 'Units', kind: 'database', schema: UNITS }, db);
  const row = await P.createPage(mia, s.id, { parentId: units.id, title: 'Gilgamesh', doc: [para({ type: 'text', text: 'Attacks', styles: {} })] }, db);
  await P.setProps(mia, row.id, { rarity: 'myth', tags: ['aoe'], card: 'ASS-7', owner: 'u-leo' }, db);
  const other = await P.createPage(mia, s.id, { title: 'Secret plans' }, db);

  assert.deepEqual(await P.shareOf(mia, row.id, db), { share: null });
  await assert.rejects(P.share(leo, row.id, db), { status: 403 }, 'a viewer can\'t share');
  await assert.rejects(P.share(ivy, row.id, db), { status: 404 }, 'nor someone outside the teamspace');
  await assert.rejects(P.share(mia, units.id, db), { status: 400 }, 'nor a whole database, yet');
  const { share } = await P.share(mia, row.id, db);
  assert.ok(share.token.length >= 30);
  assert.equal((await P.share(mia, row.id, db)).share.token, share.token, 'sharing again gives the same link');
  assert.equal((await P.shareOf(leo, row.id, db)).share.token, share.token, 'readers see it is shared');

  const seen = await P.shared(share.token, db);
  assert.equal(seen.title, 'Gilgamesh');
  assert.equal(seen.doc[0].content[0].text, 'Attacks');
  assert.deepEqual(Object.keys(seen).sort(), ['doc', 'icon', 'props', 'title', 'updatedAt'], 'nothing about the teamspace, the pages around it or who wrote it');
  const prop = id => seen.props.find(p => p.id === id);
  assert.equal(prop('rarity').value, 'myth');
  assert.equal(prop('rarity').options[0].name, 'Mythic');
  assert.deepEqual([prop('card').type, prop('card').value], ['text', 'ASS-7 · Ember Knight']);
  assert.deepEqual([prop('owner').type, prop('owner').value], ['text', 'Leo']);
  assert.equal(await P.shared('not-a-real-token-at-all-xx', db), null);
  assert.equal(await P.shared(other.id, db), null, 'a page id is not a link');

  // In the trash it stops; back out of it, it works again. Turned off, it's gone for good.
  await P.archivePage(mia, row.id, db);
  assert.equal(await P.shared(share.token, db), null);
  await P.restorePage(mia, row.id, db);
  assert.ok(await P.shared(share.token, db));
  await assert.rejects(P.unshare(leo, row.id, db), { status: 403 });
  await P.unshare(mia, row.id, db);
  assert.equal(await P.shared(share.token, db), null);
  const again = (await P.share(mia, row.id, db)).share.token;
  assert.notEqual(again, share.token, 'turned on again, it is a new link');
  assert.equal(await P.shared(share.token, db), null);
  await P.archiveSpace(mia, s.id, db);
  assert.equal(await P.shared(again, db), null, 'not once its teamspace is deleted');

  // Over HTTP: no sign-in needed, and kept out of search engines.
  const { sharedPageRouter } = require('../src/routes/planning');
  const app = express();
  app.use('/api/shared', sharedPageRouter({ prisma: db }));
  const server = app.listen(0);
  try {
    const base = `http://127.0.0.1:${server.address().port}/api/shared`;
    let r = await fetch(`${base}/${again}`);
    assert.equal(r.status, 404);
    await P.restoreSpace(mia, s.id, db);
    r = await fetch(`${base}/${again}`);
    assert.equal(r.status, 200);
    assert.equal((await r.json()).title, 'Gilgamesh');
    assert.match(r.headers.get('x-robots-tag'), /noindex/);
  } finally { server.close(); }
});
