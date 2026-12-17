// Feature requests: sent by anyone signed in, seen and sorted by admins.
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { PGlite } = require('@electric-sql/pglite');

const F = require('../src/feature-requests');
const { featureRequestRouter } = require('../src/routes/feature-requests');
const { requireRole } = require('../src/middleware/roles');

async function createDb() {
  const pg = new PGlite();
  return {
    $queryRawUnsafe: async (sql, ...values) => (await pg.query(sql, values)).rows,
    $executeRawUnsafe: async (sql, ...values) => (await pg.query(sql, values)).affectedRows ?? 0,
  };
}

const mia = { id: 'u-mia', name: 'Mia', role: 'engineer' };
const owner = { id: 'u-owner', name: 'Owner', role: 'owner' };
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

test('a request keeps its words, pictures, page and sender; pictures come separately', async () => {
  const db = await createDb();
  const r = await F.create(mia, { text: '  Dark mode for the whiteboard  ', images: [PNG, PNG], page: '/whiteboard' }, db);
  assert.equal(r.text, 'Dark mode for the whiteboard');
  assert.deepEqual([r.images, r.page, r.userName, r.status], [2, '/whiteboard', 'Mia', 'new']);
  assert.deepEqual(await F.images(r.id, db), [PNG, PNG]);
  const all = await F.list(db);
  assert.equal(all.length, 1);
  assert.equal(all[0].images, 2, 'the list carries how many pictures, not the pictures');
  const done = await F.setStatus(owner, r.id, 'planned', db);
  assert.deepEqual([done.status, done.statusBy], ['planned', 'Owner']);
  await assert.rejects(F.setStatus(owner, r.id, 'maybe', db), { status: 400 });
  await F.remove(r.id, db);
  assert.deepEqual(await F.list(db), []);
  await assert.rejects(F.images(r.id, db), { status: 404 });
});

test('requests are checked: words needed, raster pictures only, a few at most, a daily cap', async () => {
  const db = await createDb();
  for (const bad of [{ text: '   ' }, { text: 'x'.repeat(F.LIMITS.text + 1) }, { text: 'a', images: ['data:image/svg+xml;base64,PHN2Zz4='] },
    { text: 'a', images: ['https://example.com/a.png'] }, { text: 'a', images: Array(F.LIMITS.images + 1).fill(PNG) }, { text: 'a', images: 'nope' }]) {
    await assert.rejects(F.create(mia, bad, db), { status: 400 }, JSON.stringify(bad).slice(0, 60));
  }
  const big = `data:image/png;base64,${'A'.repeat(Math.ceil(F.LIMITS.imageBytes * 4 / 3) + 8)}`;
  await assert.rejects(F.create(mia, { text: 'a', images: [big] }, db), { status: 413 });
  assert.equal((await F.create(mia, { text: 'a', page: 'https://elsewhere' }, db)).page, null, 'only a path on this site is kept');
  for (let i = 1; i < F.LIMITS.perDay; i++) await F.create(mia, { text: `idea ${i}` }, db);
  await assert.rejects(F.create(mia, { text: 'one more' }, db), { status: 429 });
  await F.create(owner, { text: 'someone else is fine' }, db);
});

test('the routes: anyone signed in can send, only admins can read and sort', async () => {
  const db = await createDb();
  let who = mia;
  const app = express();
  app.use('/api/feature-requests', featureRequestRouter({ prisma: db, guard: [(req, _res, next) => { req.user = who; next(); }], admin: [requireRole('admin')] }));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api/feature-requests`;
  const call = (path, method = 'GET', body) => fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) })
    .then(async r => ({ status: r.status, body: await r.json() }));
  try {
    const sent = await call('', 'POST', { text: 'Bulk edit rows', images: [PNG], page: '/planning' });
    assert.equal(sent.status, 201);
    assert.equal((await call('')).status, 403);
    assert.equal((await call(`/${sent.body.id}/images`)).status, 403);
    assert.equal((await call(`/${sent.body.id}`, 'PATCH', { status: 'done' })).status, 403);
    who = { id: 'u-ada', name: 'Ada', role: 'admin' };
    const list = await call('');
    assert.deepEqual(list.body.requests.map(r => [r.text, r.userName, r.images]), [['Bulk edit rows', 'Mia', 1]]);
    assert.deepEqual((await call(`/${sent.body.id}/images`)).body.images, [PNG]);
    assert.equal((await call(`/${sent.body.id}`, 'PATCH', { status: 'done' })).body.status, 'done');
    assert.equal((await call(`/${sent.body.id}`, 'DELETE')).status, 200);
    assert.equal((await call('', 'POST', { text: '' })).status, 400);
    // Everyone sees their own requests, and where they stand, but nobody else's.
    who = mia;
    const kept = await call('', 'POST', { text: 'Dark mode', images: [PNG] });
    await call('', 'POST', { text: 'Bigger fonts' });
    who = { id: 'u-ada', name: 'Ada', role: 'admin' };
    await call(`/${kept.body.id}`, 'PATCH', { status: 'declined' });
    await call('', 'POST', { text: "Ada's own idea" });
    who = mia;
    const mine = await call('/mine');
    assert.equal(mine.status, 200);
    assert.deepEqual(mine.body.requests.map(r => [r.text, r.status]), [['Bigger fonts', 'new'], ['Dark mode', 'declined']]);
    assert.deepEqual((await call(`/mine/${kept.body.id}/images`)).body.images, [PNG]);
    who = { id: 'u-bo', name: 'Bo', role: 'engineer' };
    assert.deepEqual((await call('/mine')).body.requests, []);
    assert.equal((await call(`/mine/${kept.body.id}/images`)).status, 404, "someone else's pictures stay hidden");
  } finally {
    server.close();
  }
});
