// GET /api/access: every attempt to get into DevTrack (see access-log.js). The owner only, checked
// against the database rather than the token, so a role change takes effect straight away.
const router = require('express').Router();
const auth = require('../middleware/auth');
const access = require('../access-log');
const { getPrisma } = require('../assets/db');

async function ownerOnly(req, res, next) {
  try {
    const [u] = await getPrisma().$queryRawUnsafe(`SELECT role FROM "User" WHERE id = $1`, req.user.id);
    if (u?.role === 'owner') return next();
  } catch (err) {
    console.error('[Access] Checking the owner failed:', err.message);
  }
  res.locals.accessDetail = 'Tried to open Access (owner only)';
  return res.status(403).json({ error: 'Only the owner can see this' });
}

router.get('/', auth, ownerOnly, async (req, res) => {
  try {
    const { filter, user, before, limit } = req.query;
    res.json(await access.list({ filter, user, before, limit }));
  } catch (err) {
    console.error('[Access] Listing failed:', err.message);
    res.status(500).json({ error: 'Could not load access events' });
  }
});

module.exports = router;
