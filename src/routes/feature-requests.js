// Feature requests (see ../feature-requests.js).
//
//   POST   /              anyone signed in: { text, images: [dataURL], page }
//   GET    /mine          anyone signed in: the requests they sent, and where each stands
//   GET    /mine/:id/images  the sender: their request's pictures
//   GET    /              admins: every request, without pictures
//   GET    /:id/images    admins: a request's pictures, as data URLs
//   PATCH  /:id           admins: { status: new | planned | done | declined }
//   DELETE /:id           admins

const express = require('express');
const auth = require('../middleware/auth');
const { requireRole } = require('../middleware/roles');
const F = require('../feature-requests');

function featureRequestRouter({ guard = [auth], admin = [requireRole('admin')], prisma } = {}) {
  const router = express.Router();
  const db = () => prisma || undefined;
  const wrap = fn => (req, res) => fn(req, res).catch(err => {
    if (!(err instanceof F.RequestError)) console.error('[Feature requests]', err);
    res.status(err.status || 500).json({ error: err.status ? err.message : 'Something went wrong. Nothing was sent.' });
  });

  router.use(express.json({ limit: '16mb' }));
  router.use(...guard);

  router.post('/', wrap(async (req, res) => {
    const out = await F.create(req.user, req.body || {}, db());
    try { require('../events').broadcast('feature-request.new', { id: out.id, by: out.userName, timestamp: new Date().toISOString() }); } catch { /* nobody listening */ }
    res.status(201).json(out);
  }));
  router.get('/mine', wrap(async (req, res) => res.json({ requests: await F.mine(req.user, db()) })));
  router.get('/mine/:id/images', wrap(async (req, res) => res.json({ images: await F.images(req.params.id, db(), String(req.user?.id || '')) })));
  router.get('/', ...admin, wrap(async (_req, res) => res.json({ requests: await F.list(db()) })));
  router.get('/:id/images', ...admin, wrap(async (req, res) => res.json({ images: await F.images(req.params.id, db()) })));
  router.patch('/:id', ...admin, wrap(async (req, res) => res.json(await F.setStatus(req.user, req.params.id, req.body?.status, db()))));
  router.delete('/:id', ...admin, wrap(async (req, res) => { await F.remove(req.params.id, db()); res.json({ ok: true }); }));
  return router;
}

module.exports = { featureRequestRouter };
