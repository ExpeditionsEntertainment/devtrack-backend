// The planner role: Planning and the Whiteboard, and nothing else.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = 'test-secret';
const sessions = require('../src/sessions');
sessions.isEnded = async () => false;
sessions.touch = async () => {};
const auth = require('../src/middleware/auth');
const { requireRole } = require('../src/middleware/roles');
const { requirePageAccess } = require('../src/middleware/page-access');
const { addClient, broadcast, dropUser } = require('../src/events');

const as = role => ({ Authorization: `Bearer ${jwt.sign({ id: `u-${role}`, name: role, role }, 'test-secret')}` });
const serve = app => new Promise(done => { const s = http.createServer(app).listen(0, () => done([s, `http://127.0.0.1:${s.address().port}`])); });

test('a planner is let into Planning, the Whiteboard and their own account, and refused everywhere else', async () => {
  const app = express();
  app.use('/api/whiteboards', auth, requirePageAccess('assets', { roles: ['planner'] }));
  app.use('/api/auth/users', auth, requireRole('admin'));
  app.use(auth, (_req, res) => res.json({ ok: true }));
  const [server, url] = await serve(app);
  try {
    const got = async (path, role) => (await fetch(url + path, { headers: as(role) })).status;
    for (const path of ['/api/plan/spaces', '/api/plan/pages/1?x=/api/reports', '/api/whiteboards', '/api/whiteboards/1', '/api/auth/me', '/api/events', '/api/search?q=x']) assert.equal(await got(path, 'planner'), 200, path);
    for (const path of ['/api/reports', '/api/tasks', '/api/users', '/api/messages/1', '/api/history/activity/feed', '/api/board', '/api/devs', '/api/models', '/api/revenue', '/api/payouts',
      '/uploads/a.png', '/api/planner', '/api/reports?x=/api/plan', '/api/auth/users/1', '/api/something-new']) assert.equal(await got(path, 'planner'), 403, path);
    assert.equal(await got('/api/reports', 'reviewer'), 200);
  } finally { server.close(); }
});

test("a planner's live updates leave out reports and the Assets board, and end when their role changes", async () => {
  const [server, url] = await serve((req, res) => { req.user = { id: req.url.slice(1), role: req.url.slice(1) }; addClient(req, res, null, 2000); });
  try {
    const [planner, qa] = await Promise.all([fetch(`${url}/planner`), fetch(`${url}/qa`)]);
    broadcast('report.created', { report: { title: 'Secret' } });
    broadcast('plan.changed', { spaceId: 's1' });
    dropUser('planner');
    dropUser('qa');
    const [mine, theirs] = [await planner.text(), await qa.text()];
    assert.doesNotMatch(mine, /Secret/);
    assert.match(mine, /plan\.changed/);
    assert.match(theirs, /Secret/);
  } finally { server.close(); }
});
