const router = require('express').Router();
const { check } = require('../middleware/auth');
const { addClient } = require('../events');

// The live-updates stream: an EventSource can't send headers, so the token may come in the query.
function eventAuth(req, res, next) {
  const header = req.headers.authorization;
  const bearer = header?.startsWith('Bearer ') ? header.slice(7) : null;
  const token = bearer || req.query.token;
  if (!token) return res.status(401).json({ error: 'No token provided' });
  return check(req, res, next, token);
}

router.get('/', eventAuth, addClient);

module.exports = router;
