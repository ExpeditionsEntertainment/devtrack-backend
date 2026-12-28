// The Whiteboard page: boards, saving and merging scenes, pictures, previews, and the HTTP routes.
// The database is PGlite.

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
const { PGlite } = require('@electric-sql/pglite');

process.env.TZ = 'UTC';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
const W = require('../src/whiteboards');
const { whiteboardRouter } = require('../src/routes/whiteboards');

async function createDb() {
  const pg = new PGlite();
  await pg.exec(`SET TIME ZONE 'UTC'`);
  return {
    $queryRawUnsafe: async (sql, ...values) => (await pg.query(sql, values)).rows,
    $executeRawUnsafe: async (sql, ...values) => (await pg.query(sql, values)).affectedRows ?? 0,
  };
}

// An Excalidraw element, cut down to what the merge looks at.
const el = (id, version, extra = {}) => ({ id, type: 'rectangle', version, versionNonce: 100, index: `a${id}`, x: 0, y: 0, ...extra });
const PNG = 'data:image/png;base64,iVBORw0KGgo=';

test('merge keeps the newer copy of each element, and a tie goes the same way both times', () => {
  const stored = [el('1', 3), el('2', 1)];
  const { elements, changed } = W.merge(stored, [el('1', 2, { x: 99 }), el('2', 4, { x: 7 }), el('3', 1)]);
  assert.equal(changed, true);
  assert.deepEqual(elements.map(e => [e.id, e.version, e.x]), [['1', 3, 0], ['2', 4, 7], ['3', 1, 0]]);

  const a = el('1', 5, { versionNonce: 10, x: 1 });
  const b = el('1', 5, { versionNonce: 20, x: 2 });
  assert.equal(W.merge([a], [b]).elements[0].x, 1);
  assert.equal(W.merge([b], [a]).elements[0].x, 1);
  assert.equal(W.merge([a], [b]).changed, false);
});

test('merge stacks elements by their fractional index', () => {
  const { elements } = W.merge([el('b', 1, { index: 'a2' })], [el('a', 1, { index: 'a1' }), el('c', 1, { index: 'a3' })]);
  assert.deepEqual(elements.map(e => e.id), ['a', 'b', 'c']);
});

test('boards are made, listed, renamed and archived', async () => {
  const prisma = await createDb();
  await assert.rejects(W.create('   ', 'Olive', prisma), /name/);
  const a = await W.create('  Launch   plan ', 'Olive', prisma);
  assert.equal(a.name, 'Launch plan');
  assert.equal(a.version, 0);
  assert.equal(a.createdBy, 'Olive');
  const b = await W.create('Map ideas', 'Dana', prisma);
  await W.save(b.id, { elements: [el('1', 1), el('2', 1, { isDeleted: true })], baseVersion: 0 }, 'Dana', prisma);

  const list = await W.list(prisma);
  assert.deepEqual(list.map(x => x.name), ['Map ideas', 'Launch plan']);
  assert.equal(list[0].shapes, 1, 'deleted elements are not counted');
  assert.equal(list[0].elements, undefined, 'the list leaves scenes out');

  assert.equal((await W.rename(a.id, 'Launch day', prisma)).name, 'Launch day');
  await W.remove(a.id, 'Olive', prisma);
  assert.deepEqual((await W.list(prisma)).map(x => x.name), ['Map ideas']);
  await assert.rejects(W.get(a.id, prisma), err => err.status === 404);
});

test('two people saving from the same version both keep their work', async () => {
  const prisma = await createDb();
  const board = await W.create('Plan', 'Olive', prisma);
  const first = await W.save(board.id, { elements: [el('1', 1)], baseVersion: 0 }, 'Olive', prisma);
  assert.deepEqual([first.version, first.saved, first.elements], [1, true, undefined]);

  // Dana's copy is still at version 1 when Olive saves again, and Dana then saves her own shape.
  await W.save(board.id, { elements: [el('1', 2, { x: 50 })], baseVersion: 1 }, 'Olive', prisma);
  const dana = await W.save(board.id, { elements: [el('1', 1), el('2', 1)], baseVersion: 1 }, 'Dana', prisma);
  assert.equal(dana.version, 3);
  assert.deepEqual(dana.elements.map(e => [e.id, e.x]), [['1', 50], ['2', 0]], 'Dana gets Olive’s change back');

  const stored = await W.get(board.id, prisma);
  assert.deepEqual(stored.elements.map(e => [e.id, e.version]), [['1', 2], ['2', 1]]);
  assert.equal(stored.updatedBy, 'Dana');

  // Nothing new: no new version.
  const same = await W.save(board.id, { elements: [el('2', 1)], baseVersion: 3 }, 'Dana', prisma);
  assert.deepEqual([same.version, same.saved], [3, false]);
});

test('an open board catches up on just the shapes saved since its version', async () => {
  const prisma = await createDb();
  const board = await W.create('Catch up', 'Olive', prisma);
  await W.save(board.id, { elements: [el('1', 1), el('2', 1), el('3', 1)], baseVersion: 0 }, 'Olive', prisma);
  await W.save(board.id, { elements: [el('2', 2, { x: 5 })], baseVersion: 1 }, 'Olive', prisma);
  await W.save(board.id, { elements: [el('3', 2, { isDeleted: true }), el('4', 1)], baseVersion: 2 }, 'Dana', prisma);

  const two = await W.changes(board.id, 1, prisma);
  assert.equal(two.partial, true);
  assert.equal(two.version, 3);
  assert.deepEqual(two.elements.map(e => [e.id, e.version, !!e.isDeleted]), [['2', 2, false], ['3', 2, true], ['4', 1, false]], 'changed, deleted and new shapes, not the untouched one');
  assert.equal(two.updatedBy, 'Dana');
  assert.deepEqual((await W.changes(board.id, 3, prisma)).elements, [], 'up to date: nothing');
  // Further back than anyone noted (or a bad version): the whole scene.
  for (const since of [0 - 1, 'x', 99]) {
    const all = await W.changes(board.id, since, prisma);
    assert.deepEqual([all.partial, all.elements.length], [false, 4], String(since));
  }
  // A version put back doesn't go through save(), so the gap means the whole scene.
  const db2 = await createDb();
  const other = await W.create('Other', 'Olive', db2);
  await db2.$executeRawUnsafe(`UPDATE "Whiteboard" SET version = 5 WHERE id = $1`, other.id);
  assert.equal((await W.changes(other.id, 2, db2)).partial, false);
});

test('saves at the same moment are retried, not lost', async () => {
  const prisma = await createDb();
  const board = await W.create('Busy', 'Olive', prisma);
  await Promise.all(['a', 'b', 'c', 'd'].map(id => W.save(board.id, { elements: [el(id, 1)], baseVersion: 0 }, id, prisma)));
  const stored = await W.get(board.id, prisma);
  assert.deepEqual(stored.elements.map(e => e.id).sort(), ['a', 'b', 'c', 'd']);
  assert.equal(stored.version, 4);
});

test('saving checks what it is given', async () => {
  const prisma = await createDb();
  const board = await W.create('Checks', 'Olive', prisma);
  await assert.rejects(W.save(board.id, { elements: 'no' }, 'x', prisma), err => err.status === 400);
  await assert.rejects(W.save(board.id, { elements: [{ id: 'x' }] }, 'x', prisma), /version/);
  await assert.rejects(W.save('missing', { elements: [] }, 'x', prisma), err => err.status === 404);
  const big = [el('big', 1, { text: 'x'.repeat(W.LIMITS.sceneBytes) })];
  await assert.rejects(W.save(board.id, { elements: big, baseVersion: 0 }, 'x', prisma), err => err.status === 413);

  // The background colour is kept; anything else about the view is not.
  await W.save(board.id, { elements: [], app: { viewBackgroundColor: '#121212', zoom: 3, theme: 'dark' }, baseVersion: 0 }, 'x', prisma);
  assert.deepEqual((await W.get(board.id, prisma)).app, { viewBackgroundColor: '#121212' });
  await W.save(board.id, { elements: [], app: { viewBackgroundColor: 'red; drop' }, baseVersion: 1 }, 'x', prisma);
  assert.deepEqual((await W.get(board.id, prisma)).app, { viewBackgroundColor: '#121212' });
});

test('pictures are stored once each, by board, and only as raster images', async () => {
  const prisma = await createDb();
  const board = await W.create('Refs', 'Olive', prisma);
  const other = await W.create('Other', 'Olive', prisma);
  const r = await W.addFiles(board.id, [{ id: 'f1', mimeType: 'image/png', dataURL: PNG, created: 1700000000000 }], 'Olive', prisma);
  assert.deepEqual(r.saved, ['f1']);
  await W.addFiles(board.id, [{ id: 'f1', mimeType: 'image/png', dataURL: 'data:image/png;base64,AAAA' }], 'Dana', prisma);
  await assert.rejects(W.addFiles(board.id, [{ id: 'f2', mimeType: 'image/svg+xml', dataURL: 'data:image/svg+xml;base64,PHN2Zz4=' }], 'x', prisma), err => err.status === 415);
  await assert.rejects(W.addFiles(board.id, [{ id: 'f3', mimeType: 'image/png', dataURL: 'data:image/jpeg;base64,AAAA' }], 'x', prisma), /did not come through/);

  const got = await W.files(board.id, ['f1', 'nope'], prisma);
  assert.deepEqual(got, [{ id: 'f1', mimeType: 'image/png', dataURL: PNG, created: 1700000000000 }], 'the first copy stays');
  assert.deepEqual(await W.files(other.id, null, prisma), []);
  assert.deepEqual((await W.get(board.id, prisma)).fileIds, ['f1']);
});

test('the preview must be a small picture', async () => {
  const prisma = await createDb();
  const board = await W.create('Preview', 'Olive', prisma);
  await W.setPreview(board.id, PNG, prisma);
  assert.equal((await W.list(prisma))[0].preview, PNG);
  await assert.rejects(W.setPreview(board.id, 'javascript:alert(1)', prisma), /preview/);
  await assert.rejects(W.setPreview(board.id, `data:image/png;base64,${'A'.repeat(W.LIMITS.previewBytes)}`, prisma), /preview/);
  await W.setPreview(board.id, null, prisma);
  assert.equal((await W.list(prisma))[0].preview, null);
});

test('the routes: signed in with the Assets page, and every change announced', async t => {
  const prisma = await createDb();
  const events = require('../src/events');
  const heard = [];
  const real = events.broadcast;
  events.broadcast = (event, payload) => heard.push([event, payload.kind, payload.by]);
  t.after(() => { events.broadcast = real; });

  const app = express();
  app.use('/api/whiteboards', whiteboardRouter({ prisma }));
  const server = await new Promise(resolve => { const s = app.listen(0, () => resolve(s)); });
  t.after(() => server.close());
  const base = `http://localhost:${server.address().port}/api/whiteboards`;
  const token = role => jwt.sign({ id: `u-${role}`, name: role === 'admin' ? 'Ada Admin' : 'Quinn', role }, process.env.JWT_SECRET);
  const call = async (method, path, body, role = 'admin') => {
    const res = await fetch(`${base}${path}`, {
      method, headers: { 'Content-Type': 'application/json', ...(role ? { Authorization: `Bearer ${token(role)}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };

  assert.equal((await call('GET', '/', null, null)).status, 401);
  const created = await call('POST', '/', { name: 'Roadmap' });
  assert.equal(created.status, 201);
  const id = created.body.id;
  assert.equal(created.body.createdBy, 'Ada Admin');

  const saved = await call('PUT', `/${id}/scene`, { elements: [el('1', 1)], baseVersion: 0 });
  assert.deepEqual([saved.status, saved.body.version], [200, 1]);
  const files = await call('POST', `/${id}/files`, { files: [{ id: 'f1', mimeType: 'image/png', dataURL: PNG }] });
  assert.deepEqual(files.body.saved, ['f1']);
  assert.equal((await call('GET', `/${id}/files?ids=f1`)).body.files.length, 1);
  const board = await call('GET', `/${id}`);
  assert.deepEqual([board.body.version, board.body.elements.length, board.body.fileIds], [1, 1, ['f1']]);
  assert.equal((await call('PATCH', `/${id}`, { name: '' })).status, 400);
  assert.equal((await call('PATCH', `/${id}`, { name: 'Roadmap 2' })).body.name, 'Roadmap 2');
  const project = await call('POST', '/projects', { name: 'Launch' });
  assert.equal(project.status, 201);
  assert.equal((await call('PATCH', `/${id}`, { projectId: project.body.id })).body.projectId, project.body.id);
  assert.deepEqual((await call('GET', '/projects')).body.map(p => [p.name, p.boards]), [['Launch', 1]]);
  assert.equal((await call('PATCH', `/projects/${project.body.id}`, { name: 'Launch week' })).body.name, 'Launch week');
  assert.equal((await call('DELETE', `/projects/${project.body.id}`)).status, 200);
  assert.equal((await call('PUT', `/${id}/preview`, { dataURL: PNG })).status, 200);
  assert.equal((await call('DELETE', `/${id}`)).status, 200);
  assert.equal((await call('GET', `/${id}`)).status, 404);

  // A big scene gets past the body limit (the global 100 KB one is skipped for this path in index.js).
  const roomy = await call('POST', '/', { name: 'Roomy' });
  const wide = await call('PUT', `/${roomy.body.id}/scene`, { elements: [el('1', 1, { text: 'x'.repeat(500 * 1024) })], baseVersion: 0 });
  assert.equal(wide.status, 200);

  assert.deepEqual(heard.filter(([e]) => e === 'whiteboard.changed').map(([, kind]) => kind),
    ['created', 'scene', 'name', 'projects', 'name', 'projects', 'projects', 'preview', 'removed', 'created', 'scene']);
  assert.ok(heard.every(([, , by]) => by === 'Ada Admin'));
});

test('projects group boards; deleting one leaves its boards in none', async () => {
  const prisma = await createDb();
  const game = await W.createProject('  Anime   Expeditions ', 'Ada', prisma);
  assert.equal(game.name, 'Anime Expeditions');
  await assert.rejects(W.createProject('anime expeditions', 'Ada', prisma), { status: 409 });
  await assert.rejects(W.createProject('', 'Ada', prisma), { status: 400 });

  const a = await W.create('Unit refs', 'Ada', prisma, game.id);
  const b = await W.create('Loose ideas', 'Ada', prisma);
  assert.deepEqual([a.projectId, b.projectId], [game.id, null]);
  await assert.rejects(W.create('Lost', 'Ada', prisma, 'nope'), { status: 400 });

  // Moving keeps the name; renaming keeps the project.
  assert.equal((await W.rename(b.id, { projectId: game.id }, prisma)).projectId, game.id);
  const renamed = await W.rename(b.id, { name: 'Still loose' }, prisma);
  assert.deepEqual([renamed.name, renamed.projectId], ['Still loose', game.id]);
  assert.equal((await W.rename(b.id, { projectId: null }, prisma)).projectId, null);
  await assert.rejects(W.rename(b.id, {}, prisma), { status: 400 });

  assert.deepEqual((await W.projects(prisma)).map(p => [p.name, p.boards]), [['Anime Expeditions', 1]]);
  assert.equal((await W.renameProject(game.id, 'AE', prisma)).name, 'AE');
  await W.removeProject(game.id, prisma);
  assert.deepEqual(await W.projects(prisma), []);
  assert.equal((await W.list(prisma)).find(x => x.id === a.id).projectId, null);
  await assert.rejects(W.removeProject(game.id, prisma), { status: 404 });
});

test('categories: tidied, spelt like the ones already in use, and listed for filtering', async () => {
  const prisma = await createDb();
  const a = await W.create('Shop layout', 'Ada', prisma, null, [' UI ', 'Maps', 'ui']);
  assert.deepEqual(a.categories, ['UI', 'Maps']);
  const b = await W.create('Old', 'Ada', prisma);
  assert.deepEqual(b.categories, []);
  // "maps" is already "Maps" on another board.
  assert.deepEqual((await W.rename(b.id, { categories: ['maps', 'Units  rework'] }, prisma)).categories, ['Maps', 'Units rework']);
  assert.equal((await W.rename(b.id, { name: 'Still old' }, prisma)).categories.length, 2, 'renaming keeps them');
  assert.deepEqual(await W.categories(prisma), ['Maps', 'UI', 'Units rework']);
  assert.deepEqual((await W.list(prisma)).find(x => x.id === a.id).categories, ['UI', 'Maps']);

  await assert.rejects(W.rename(b.id, { categories: 'UI' }, prisma), { status: 400 });
  await assert.rejects(W.rename(b.id, { categories: ['x'.repeat(25)] }, prisma), { status: 400 });
  await assert.rejects(W.rename(b.id, { categories: Array.from({ length: 9 }, (_, i) => `c${i}`) }, prisma), { status: 400 });

  // A deleted board's categories aren't offered.
  await W.remove(a.id, 'Ada', prisma);
  assert.deepEqual(await W.categories(prisma), ['Maps', 'Units rework']);
});

test('cursors: passed on with the name, never stored', async t => {
  const prisma = await createDb();
  const events = require('../src/events');
  const heard = [];
  const real = events.broadcast;
  events.broadcast = (event, payload) => heard.push([event, payload]);
  t.after(() => { events.broadcast = real; });

  const app = express();
  app.use('/api/whiteboards', whiteboardRouter({ prisma }));
  const server = await new Promise(resolve => { const s = app.listen(0, () => resolve(s)); });
  t.after(() => server.close());
  const token = jwt.sign({ id: 'u-admin', name: 'Ada Admin', role: 'admin' }, process.env.JWT_SECRET);
  const point = (body, auth = true) => fetch(`http://localhost:${server.address().port}/api/whiteboards/b1/pointer`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body),
  }).then(r => r.status);

  assert.equal(await point({ x: 1, y: 2 }, false), 401);
  assert.equal(await point({ x: 'left', y: 2 }), 400);
  assert.equal(await point({ x: 10.123, y: -4, down: true }), 204);
  assert.equal(await point({ gone: true }), 204);
  assert.deepEqual(heard, [
    ['whiteboard.pointer', { id: 'b1', userId: 'u-admin', name: 'Ada Admin', x: 10.1, y: -4, down: true }],
    ['whiteboard.pointer', { id: 'b1', userId: 'u-admin', name: 'Ada Admin', gone: true }],
  ]);
});

// ── pictures in the bucket ──
const bucket = require('../src/bucket');
const { memoryBucket } = require('./helpers/memory-bucket');
const PNG_BYTES = Buffer.from(PNG.split(',')[1], 'base64');

test('with a bucket, pictures go there as image files and the row only says where', async t => {
  const mem = memoryBucket();
  bucket.useStore(mem);
  t.after(() => bucket.useStore(null));
  const prisma = await createDb();
  const board = await W.create('Refs', 'Olive', prisma);

  assert.deepEqual((await W.addFiles(board.id, [{ id: 'f1', mimeType: 'image/png', dataURL: PNG, created: 5 }], 'Olive', prisma)).saved, ['f1']);
  const [row] = await prisma.$queryRawUnsafe(`SELECT * FROM "WhiteboardFile"`);
  assert.equal(row.dataURL, null);
  assert.equal(row.size, PNG_BYTES.length);
  assert.ok(row.key.startsWith(`whiteboards/${board.id}/`));
  assert.deepEqual(mem.files.get(row.key).data, PNG_BYTES);
  assert.equal(mem.files.get(row.key).type, 'image/png');

  // The same picture again: the first copy stays, and nothing new lands in the bucket.
  await W.addFiles(board.id, [{ id: 'f1', mimeType: 'image/png', dataURL: 'data:image/png;base64,AAAA' }], 'Dana', prisma);
  assert.equal(mem.files.size, 1);

  assert.deepEqual(await W.file(board.id, 'f1', prisma), { mimeType: 'image/png', data: PNG_BYTES });
  assert.deepEqual(await W.files(board.id, ['f1'], prisma), [{ id: 'f1', mimeType: 'image/png', dataURL: PNG, created: 5 }]);
  await assert.rejects(W.file(board.id, 'nope', prisma), { status: 404 });

  // Lost from the bucket: a clear answer for one, left out of a batch.
  mem.files.clear();
  await assert.rejects(W.file(board.id, 'f1', prisma), { status: 410 });
  assert.deepEqual(await W.files(board.id, ['f1'], prisma), []);
});

test('pictures kept in the database still show, and move to the bucket', async t => {
  const prisma = await createDb();
  const board = await W.create('Old', 'Olive', prisma);
  // Saved before there was a bucket: in the row.
  await W.addFiles(board.id, [{ id: 'old1', mimeType: 'image/png', dataURL: PNG }, { id: 'old2', mimeType: 'image/png', dataURL: PNG }], 'Olive', prisma);
  assert.deepEqual(await W.file(board.id, 'old1', prisma), { mimeType: 'image/png', data: PNG_BYTES });
  assert.deepEqual(await W.moveFiles(prisma), { moved: 0, bytes: 0, left: 0 }, 'nothing to move to without a bucket');

  const mem = memoryBucket();
  bucket.useStore(mem);
  t.after(() => bucket.useStore(null));
  assert.deepEqual(await W.moveFiles(prisma, { limit: 1 }), { moved: 1, bytes: PNG_BYTES.length, left: 1 });
  assert.deepEqual(await W.moveFiles(prisma, { limit: 5 }), { moved: 1, bytes: PNG_BYTES.length, left: 0 });
  assert.deepEqual(await W.moveFiles(prisma), { moved: 0, bytes: 0, left: 0 });
  const rows = await prisma.$queryRawUnsafe(`SELECT "dataURL", key FROM "WhiteboardFile"`);
  assert.ok(rows.every(r => r.dataURL === null && r.key));
  assert.equal(mem.files.size, 2);
  for (const id of ['old1', 'old2']) assert.deepEqual(await W.file(board.id, id, prisma), { mimeType: 'image/png', data: PNG_BYTES });
});

test('one picture at its own address, kept by the browser', async t => {
  const mem = memoryBucket();
  bucket.useStore(mem);
  t.after(() => bucket.useStore(null));
  const prisma = await createDb();
  const app = express();
  app.use('/api/whiteboards', whiteboardRouter({ prisma }));
  const server = await new Promise(resolve => { const s = app.listen(0, () => resolve(s)); });
  t.after(() => server.close());
  const token = jwt.sign({ id: 'u-admin', name: 'Ada Admin', role: 'admin' }, process.env.JWT_SECRET);
  const board = await W.create('Refs', 'Ada', prisma);
  await W.addFiles(board.id, [{ id: 'f1', mimeType: 'image/png', dataURL: PNG }], 'Ada', prisma);
  const get = (path, auth = true) => fetch(`http://localhost:${server.address().port}/api/whiteboards/${board.id}/files/${path}`, { headers: auth ? { Authorization: `Bearer ${token}` } : {} });

  assert.equal((await get('f1', false)).status, 401);
  const res = await get('f1');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
  assert.equal(res.headers.get('cache-control'), 'private, max-age=31536000, immutable');
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), PNG_BYTES);
  assert.equal((await get('nope')).status, 404);
});

test('each element remembers who put it there and who changed it last', async t => {
  const prisma = await createDb();
  const board = await W.create('Who', 'Olive', prisma);
  await W.save(board.id, { elements: [el('1', 1), el('2', 1)], baseVersion: 0 }, 'Olive', prisma);
  const one = await W.author(board.id, '1', prisma);
  assert.equal(one.addedBy, 'Olive');
  assert.ok(Date.now() - new Date(one.addedAt).getTime() < 60_000);
  assert.deepEqual([one.changedBy, one.changedAt], [null, null]);

  // Dana moves 1; her copy also sends 2 unchanged, which changes nothing about 2.
  await W.save(board.id, { elements: [el('1', 2, { x: 5 }), el('2', 1)], baseVersion: 1 }, 'Dana', prisma);
  const moved = await W.author(board.id, '1', prisma);
  assert.deepEqual([moved.addedBy, moved.changedBy], ['Olive', 'Dana']);
  assert.ok(moved.changedAt);
  assert.equal((await W.author(board.id, '2', prisma)).changedBy, null);

  // An older copy sent again is no change; nor is a save that loses the merge.
  await W.save(board.id, { elements: [el('1', 1)], baseVersion: 2 }, 'Mia', prisma);
  assert.equal((await W.author(board.id, '1', prisma)).changedBy, 'Dana');

  // Elements from before any of this was noted, and ones that were never there.
  await prisma.$executeRawUnsafe(`UPDATE "Whiteboard" SET authors = '{}'::jsonb WHERE id = $1`, board.id);
  assert.deepEqual(await W.author(board.id, '1', prisma), { addedBy: null, addedAt: null, changedBy: null, changedAt: null });
  await W.save(board.id, { elements: [el('1', 3)], baseVersion: 2 }, 'Mia', prisma);
  assert.deepEqual([(await W.author(board.id, '1', prisma)).addedBy, (await W.author(board.id, '1', prisma)).changedBy], [null, 'Mia']);
  await assert.rejects(W.author('nope', '1', prisma), { status: 404 });

  // Putting an older version back counts as a change by whoever did it.
  const [v] = (await W.versions(board.id, prisma)).versions.slice(-1);
  await W.restoreVersion(board.id, v.id, 'Ada', prisma);
  assert.equal((await W.author(board.id, '1', prisma)).changedBy, 'Ada');
  assert.equal(W.credit({ x: { a: 'Olive', at: 't0' } }, { added: ['x'] }, 'Dana', 't1').x.a, 'Olive', 'one already noted keeps who added it');

  // The route: signed in.
  const app = express();
  app.use('/api/whiteboards', whiteboardRouter({ prisma }));
  const server = await new Promise(resolve => { const s = app.listen(0, () => resolve(s)); });
  t.after(() => server.close());
  const token = jwt.sign({ id: 'u-admin', name: 'Ada Admin', role: 'admin' }, process.env.JWT_SECRET);
  const url = `http://localhost:${server.address().port}/api/whiteboards/${board.id}/elements/1/author`;
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await (await fetch(url, { headers: { Authorization: `Bearer ${token}` } })).json()).changedBy, 'Ada');
});
