// Version history: which versions of a page, a database and a whiteboard are kept, putting one
// back, bringing back deleted boards and teamspaces, and the daily thinning. The database is PGlite.

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { PGlite } = require('@electric-sql/pglite');

process.env.TZ = 'UTC';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
const H = require('../src/history');
const P = require('../src/planning');
const W = require('../src/whiteboards');
const { whiteboardRouter } = require('../src/routes/whiteboards');
const { planningRouter } = require('../src/routes/planning');

async function createDb() {
  const pg = new PGlite();
  await pg.exec(`SET TIME ZONE 'UTC'`);
  await pg.exec(`CREATE TABLE "User" (id TEXT PRIMARY KEY, name TEXT, role TEXT, "pageAccess" TEXT[] DEFAULT '{}');
    INSERT INTO "User" VALUES ('u-mia', 'Mia', 'engineer', '{}'), ('u-leo', 'Leo', 'engineer', '{}'), ('u-ivy', 'Ivy', 'qa', '{}');`);
  return {
    $queryRawUnsafe: async (sql, ...values) => (await pg.query(sql, values)).rows,
    $executeRawUnsafe: async (sql, ...values) => (await pg.query(sql, values)).affectedRows ?? 0,
  };
}
const mia = { id: 'u-mia', name: 'Mia', role: 'engineer' };
const leo = { id: 'u-leo', name: 'Leo', role: 'engineer' };
const ivy = { id: 'u-ivy', name: 'Ivy', role: 'qa' };
const owner = { id: 'u-owner', name: 'Owner', role: 'owner' };
const block = (id, text) => ({ id, type: 'paragraph', props: {}, content: [{ type: 'text', text, styles: {} }], children: [] });
const blocks = (n, from = 0) => Array.from({ length: n }, (_, i) => block(`b${from + i}`, `Line ${from + i}`));
const later = (db, minutes) => db.$executeRawUnsafe(`UPDATE "ItemVersion" SET "keptAt" = "keptAt" - ($1 || ' minutes')::interval, "leftAt" = "leftAt" - ($1 || ' minutes')::interval`, String(minutes));

async function space(db) {
  const s = await P.createSpace(mia, { name: 'Updates' }, db);
  await P.setMember(mia, s.id, 'u-leo', 'editor', db);
  await P.setMember(mia, s.id, 'u-ivy', 'viewer', db);
  return s;
}

test('a page: someone clears it, and the version before comes back', async () => {
  const db = await createDb();
  const s = await space(db);
  const p = await P.createPage(mia, s.id, { title: 'Plan', icon: '🎄', doc: blocks(12) }, db);
  await P.updatePage(leo, p.id, { title: 'lol', doc: [], baseVersion: 0 }, db);
  const h = await P.pageVersions(ivy, p.id, db);
  assert.equal(h.canRestore, false);
  assert.equal(h.current.by, 'Leo');
  assert.deepEqual(h.versions.map(v => [v.by, v.changedBy, v.note]), [['Mia', 'Leo', 'cleared everything on it']]);
  const [v] = h.versions;
  assert.equal((await P.pageVersion(ivy, p.id, v.id, db)).state.doc.length, 12);
  await assert.rejects(P.restoreVersion(ivy, p.id, v.id, db), { status: 403 });
  await assert.rejects(P.restoreVersion(mia, p.id, 'nope', db), { status: 404 });

  const back = await P.restoreVersion(mia, p.id, v.id, db);
  assert.deepEqual([back.title, back.icon, back.doc.length, back.version, back.updatedBy], ['Plan', '🎄', 12, 2, 'Mia']);
  // Leo's version was kept too, so this can be undone.
  const after = await P.pageVersions(mia, p.id, db);
  assert.equal(after.versions[0].note, 'put an older version back');
  assert.equal((await P.restoreVersion(mia, p.id, after.versions[0].id, db)).title, 'lol');
});

test('saving as you type keeps one version every ten minutes, and always one before a big deletion', async () => {
  const db = await createDb();
  const s = await space(db);
  const p = await P.createPage(mia, s.id, { title: 'Notes', doc: blocks(10) }, db);
  for (let i = 1; i <= 5; i++) await P.updatePage(mia, p.id, { doc: blocks(10 + i) }, db);
  const count = async () => (await P.pageVersions(mia, p.id, db)).versions.length;
  assert.equal(await count(), 1);
  await later(db, 11);
  await P.updatePage(mia, p.id, { doc: blocks(16) }, db);
  assert.equal(await count(), 2);
  await P.updatePage(mia, p.id, { doc: blocks(15) }, db);
  assert.equal(await count(), 2, 'one line gone is an ordinary edit');
  await P.updatePage(mia, p.id, { doc: blocks(8) }, db);
  assert.equal((await P.pageVersions(mia, p.id, db)).versions[0].note, 'removed 7 blocks');
  // Nothing is kept of a page with nothing on it.
  const empty = await P.createPage(mia, s.id, {}, db);
  await P.updatePage(mia, empty.id, { doc: blocks(1) }, db);
  assert.equal((await P.pageVersions(mia, empty.id, db)).versions.length, 0);
});

test('a database: a deleted property comes back with its values, and newer values stay', async () => {
  const db = await createDb();
  const s = await space(db);
  const opts = ['a', 'b', 'c'].map(id => ({ id, name: id.toUpperCase(), color: 'blue' }));
  const schema = { titleName: 'Name', properties: [{ id: 'note', name: 'Note', type: 'text' }, { id: 'tags', name: 'Tags', type: 'multi_select', options: opts }, { id: 'n', name: 'Cost', type: 'number' }], views: [{ id: 't', name: 'Table', type: 'table' }] };
  const d = await P.createPage(mia, s.id, { title: 'Units', kind: 'database', schema }, db);
  const r1 = await P.createPage(mia, s.id, { parentId: d.id, title: 'Ember', props: { note: 'keep me', tags: ['a', 'b'], n: 5 } }, db);
  const r2 = await P.createPage(mia, s.id, { parentId: d.id, title: 'Frost', props: { note: 'me too', n: 7 } }, db);
  // Leo deletes a property and a choice, and then someone changes a value.
  await P.updateSchema(leo, d.id, { ...schema, properties: [{ ...schema.properties[1], options: opts.slice(1) }, schema.properties[2]] }, db);
  await P.setProps(mia, r1.id, { n: 50 }, db);
  assert.deepEqual((await P.rows(mia, d.id, db)).rows.map(r => r.props), [{ tags: ['b'], n: 50 }, { n: 7 }]);
  const { versions } = await P.pageVersions(mia, d.id, db);
  assert.equal(versions[0].note, 'deleted the property “Note”');
  const seen = await P.pageVersion(mia, d.id, versions[0].id, db);
  assert.equal(seen.state.rowCount, 2);
  assert.equal(seen.state.rows, undefined);
  const back = await P.restoreVersion(mia, d.id, versions[0].id, db);
  assert.deepEqual(back.schema.properties.map(p => p.id), ['note', 'tags', 'n']);
  const rows = new Map((await P.rows(mia, d.id, db)).rows.map(r => [r.id, r.props]));
  assert.deepEqual(rows.get(r1.id), { note: 'keep me', tags: ['b', 'a'], n: 50 });
  assert.deepEqual(rows.get(r2.id), { note: 'me too', n: 7 });
});

test('a row\'s values go back with it, without the ones its database no longer has', async () => {
  const db = await createDb();
  const s = await space(db);
  const schema = { properties: [{ id: 'x', name: 'X', type: 'text' }, { id: 'y', name: 'Y', type: 'text' }], views: [] };
  const d = await P.createPage(mia, s.id, { kind: 'database', schema }, db);
  const r = await P.createPage(mia, s.id, { parentId: d.id, title: 'Row', props: { x: 'one', y: 'two' } }, db);
  await P.setProps(leo, r.id, { x: 'junk' }, db);
  await P.updateSchema(mia, d.id, { ...schema, properties: [schema.properties[0]] }, db);
  const [v] = (await P.pageVersions(mia, r.id, db)).versions;
  assert.deepEqual((await P.restoreVersion(mia, r.id, v.id, db)).props, { x: 'one' });
});

test('a deleted teamspace comes back for its admins only', async () => {
  const db = await createDb();
  const s = await space(db);
  await P.createPage(mia, s.id, { title: 'Plan' }, db);
  await P.archiveSpace(mia, s.id, db);
  assert.deepEqual(await P.spaces(mia, db), []);
  assert.deepEqual(await P.deletedSpaces(leo, db), []);
  await assert.rejects(P.restoreSpace(leo, s.id, db), { status: 404 });
  assert.deepEqual((await P.deletedSpaces(owner, db)).map(x => [x.name, x.archivedBy, x.pages, x.members]), [['Updates', 'Mia', 1, 3]]);
  assert.equal((await P.restoreSpace(mia, s.id, db)).pages, 1);
  assert.deepEqual((await P.spaces(leo, db)).map(x => x.name), ['Updates']);
  assert.deepEqual(await P.deletedSpaces(mia, db), []);
});

const el = (id, version, extra = {}) => ({ id, type: 'rectangle', version, versionNonce: 100, index: `a${id}`, x: 0, y: 0, ...extra });

test('a whiteboard: wiped, then put back so that every open copy takes it', async () => {
  const db = await createDb();
  const b = await W.create('Map', 'Mia', db);
  const drawn = Array.from({ length: 8 }, (_, i) => el(String(i), 2));
  await W.save(b.id, { elements: drawn, app: { viewBackgroundColor: '#ffffff' }, baseVersion: 0 }, 'Mia', db);
  assert.equal((await W.versions(b.id, db)).versions.length, 0, 'nothing to keep of an empty board');
  const wiped = [...drawn.map(e => ({ ...e, isDeleted: true, version: 3 })), el('z', 1)];
  await W.save(b.id, { elements: wiped, app: { viewBackgroundColor: '#ff0000' }, baseVersion: 1 }, 'Leo', db);
  const { versions } = await W.versions(b.id, db);
  assert.deepEqual(versions.map(v => [v.by, v.changedBy, v.note]), [['Mia', 'Leo', 'cleared everything on it']]);
  assert.equal((await W.version(b.id, versions[0].id, db)).state.elements.length, 8);

  const back = await W.restoreVersion(b.id, versions[0].id, 'Mia', db);
  assert.equal(back.shapes, 8);
  assert.equal(back.version, 3);
  assert.equal(back.app.viewBackgroundColor, '#ffffff');
  // Merged into Leo's open copy, the restored shapes win and the new one goes.
  const merged = W.merge(wiped, back.elements).elements;
  assert.deepEqual(merged.filter(e => !e.isDeleted).map(e => e.id), drawn.map(e => e.id));
  assert.equal((await W.versions(b.id, db)).versions[0].note, 'put an older version back');
  await assert.rejects(W.restoreVersion(b.id, 'nope', 'Mia', db), { status: 404 });
});

test('two people drawing at once do not fill the history', async () => {
  const db = await createDb();
  const b = await W.create('Map', 'Mia', db);
  for (let i = 0; i < 20; i++) await W.save(b.id, { elements: [el(String(i), 1)] }, i % 2 ? 'Mia' : 'Leo', db);
  assert.equal((await W.versions(b.id, db)).versions.length, 1);
});

test('the daily thinning: a week of everything, then one a day, and ninety days in all', async () => {
  const db = await createDb();
  const s = await space(db);
  const p = await P.createPage(mia, s.id, { title: 'Plan', doc: blocks(3) }, db);
  await H.ensureSchema(db);
  const now = new Date('2026-12-12T12:00:00Z');
  const add = (id, at, note = null) => db.$executeRawUnsafe(`INSERT INTO "ItemVersion" (id, kind, "itemId", data, hash, "leftAt", "keptAt", note)
    VALUES ($1, 'page', $2, '', $1, $3::timestamp, $3::timestamp, $4)`, id, p.id, at, note);
  await add('new1', '2026-12-11 09:00'); await add('new2', '2026-12-11 10:00');
  await add('old1', '2026-11-20 09:00'); await add('old2', '2026-11-20 10:00'); await add('oldBig', '2026-11-20 08:00', 'removed 9 blocks');
  await add('gone', '2026-08-01 10:00', 'removed 9 blocks');
  assert.equal(await H.cleanup(db, now), 2);
  assert.deepEqual((await H.list(db, 'page', p.id)).map(v => v.id), ['new2', 'new1', 'old2', 'oldBig']);
});

test('a picture an older version shows is not cleared from the bucket', async () => {
  const db = await createDb();
  const s = await space(db);
  const p = await P.createPage(mia, s.id, { title: 'Pics' }, db);
  const key = `planning/${s.id}/${p.id}/abc-pic.png`;
  await P.updatePage(mia, p.id, { doc: [{ id: 'i', type: 'image', props: { url: `https://files.test/files/${key}` } }] }, db);
  await P.updatePage(leo, p.id, { doc: [] }, db);
  const removed = [];
  const store = { isConfigured: () => true, list: async () => [{ key, size: 1, at: new Date(0) }, { key: `planning/${s.id}/${p.id}/other.png`, size: 1, at: new Date(0) }], remove: async k => { removed.push(...k); } };
  await P.sweepFiles(db, new Date(), store);
  assert.deepEqual(removed, [`planning/${s.id}/${p.id}/other.png`]);
});

test('the routes', async () => {
  const db = await createDb();
  const app = express();
  const guard = [(req, _res, next) => { req.user = mia; next(); }];
  app.use('/api/plan', planningRouter({ guard, prisma: db }));
  app.use('/api/whiteboards', whiteboardRouter({ guard, prisma: db }));
  const server = app.listen(0);
  try {
    const call = async (method, path, body) => {
      const r = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, data: await r.json() };
    };
    const board = (await call('POST', '/whiteboards', { name: 'Map' })).data;
    await call('PUT', `/whiteboards/${board.id}/scene`, { elements: [el('1', 1)], baseVersion: 0 });
    await call('PUT', `/whiteboards/${board.id}/scene`, { elements: [el('1', 2, { isDeleted: true })], baseVersion: 1 });
    const [v] = (await call('GET', `/whiteboards/${board.id}/versions`)).data.versions;
    assert.equal((await call('POST', `/whiteboards/${board.id}/versions/${v.id}/restore`)).data.shapes, 1);
    await call('DELETE', `/whiteboards/${board.id}`);
    assert.deepEqual((await call('GET', '/whiteboards/deleted')).data.map(b => [b.name, b.updatedBy]), [['Map', 'Mia']]);
    assert.equal((await call('POST', `/whiteboards/${board.id}/restore`)).data.shapes, 1);
    assert.equal((await call('POST', `/whiteboards/${board.id}/restore`)).status, 404);

    const s = (await call('POST', '/plan/spaces', { name: 'Updates' })).data;
    const p = (await call('POST', `/plan/spaces/${s.id}/pages`, { title: 'Plan', doc: blocks(2) })).data;
    await call('PATCH', `/plan/pages/${p.id}`, { doc: [] });
    const [pv] = (await call('GET', `/plan/pages/${p.id}/versions`)).data.versions;
    assert.equal((await call('GET', `/plan/pages/${p.id}/versions/${pv.id}`)).data.state.doc.length, 2);
    assert.equal((await call('POST', `/plan/pages/${p.id}/versions/${pv.id}/restore`)).data.doc.length, 2);
    await call('DELETE', `/plan/spaces/${s.id}`);
    assert.equal((await call('GET', '/plan/deleted-spaces')).data.length, 1);
    assert.equal((await call('POST', `/plan/spaces/${s.id}/restore`)).data.pages, 1);
  } finally { server.close(); }
});
