// /api/storage: what's using the room (the database and the bucket), how long each kind of file is
// kept, and cleaning up now. Admins only: it's Admin › Storage on the site. See storage.js.

const express = require('express');
const auth = require('../middleware/auth');
const { requireRole } = require('../middleware/roles');

const wrap = fn => (req, res) => fn(req, res).catch(err => {
  if (!err.status) console.error('[Storage]', err);
  res.status(err.status || 500).json({ error: err.status ? err.message : 'Something went wrong' });
});
const who = req => req.user?.name || req.user?.email || null;

function storageRouter({ guard = [auth, requireRole('admin')], prisma } = {}) {
  const storage = require('../storage');
  const router = express.Router();
  router.use(express.json());
  router.use(...guard);
  router.get('/', wrap(async (req, res) => res.json(await storage.report(prisma, new Date(), { fresh: req.query.fresh === '1' }))));
  router.put('/rules', wrap(async (req, res) => {
    await storage.setRules(req.body || {}, prisma);
    res.json(await storage.report(prisma));
  }));
  router.post('/cleanup', wrap(async (req, res) => {
    const done = await storage.cleanup(prisma, new Date(), who(req));
    res.json({ done, ...(await storage.report(prisma)) });
  }));
  return router;
}

module.exports = { storageRouter };
