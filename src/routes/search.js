// The search box on every page (src/search.js). Anyone signed in: what comes back is only what
// they can open.
//
//   GET /?q=&section=&sort=best|newest|oldest&offset=

const express = require('express');
const auth = require('../middleware/auth');
const { ensurePageBoxes } = require('../page-boxes');
const { getPrisma } = require('../assets/db');
const { search } = require('../search');

// The ticked pages aren't in the token, so they are read fresh (as middleware/page-access.js does).
async function boxesOf(user, prisma) {
  await ensurePageBoxes(prisma);
  const [u] = await prisma.$queryRawUnsafe(`SELECT "pageAccess" FROM "User" WHERE id = $1`, user.id);
  return u ? u.pageAccess : [];
}

/** guard and boxes: the demo server signs people in its own way. */
function searchRouter({ guard = [auth], prisma, boxes = boxesOf } = {}) {
  const router = express.Router();
  router.get('/', ...guard, async (req, res) => {
    try {
      const db = prisma || getPrisma();
      const text = v => (typeof v === 'string' ? v : undefined);
      const { q, section, sort, offset } = req.query;
      res.set('Cache-Control', 'no-store');
      res.json(await search(req.user, { q: text(q), section: text(section), sort: text(sort), offset: text(offset), boxes: await boxes(req.user, db) }, db));
    } catch (err) {
      console.error('[Search]', err);
      res.status(500).json({ error: 'The search did not work. Try again.' });
    }
  });
  return router;
}

module.exports = { searchRouter };
