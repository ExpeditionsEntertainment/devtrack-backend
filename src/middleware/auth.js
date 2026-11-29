const jwt = require('jsonwebtoken');
const sessions = require('../sessions');
const jwtDecodeExpired = token => { try { return jwt.verify(token, process.env.JWT_SECRET, { ignoreExpiration: true }); } catch { return null; } };

// A signed-in request: a valid token whose session hasn't been signed out. Each one is noted on the
// session (when, and from which IP) for Admin's Sign-ins; see sessions.js.
async function check(req, res, next, token) {
  let decoded;
  try {
    decoded = jwt.verify(token, process.env.JWT_SECRET);
  } catch (err) {
    // For the owner's Access tab: an expired token still says whose it was; any other bad one doesn't.
    const old = err.name === 'TokenExpiredError' ? jwtDecodeExpired(token) : null;
    req.accessUserId = old?.id || null;
    res.locals.accessDetail = old ? 'Expired sign-in' : 'Bad token';
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
  const sid = sessions.sidOf(decoded, token);
  try {
    if (await sessions.isEnded(sid)) {
      req.accessUserId = decoded.id;
      res.locals.accessDetail = 'Used a signed-out session';
      return res.status(401).json({ error: 'This session was signed out. Sign in again.' });
    }
  } catch { /* the database being down shouldn't sign everyone out */ }
  req.user = decoded;
  req.sessionId = sid;
  sessions.touch(req, decoded, token).catch(() => {});
  next();
}

function authMiddleware(req, res, next) {
  const header = req.headers['authorization'];
  if (!header) { res.locals.accessDetail = 'Not signed in'; return res.status(401).json({ error: 'No token provided' }); }

  const token = header.split(' ')[1];
  if (!token) { res.locals.accessDetail = 'Bad token'; return res.status(401).json({ error: 'Malformed token' }); }
  return check(req, res, next, token);
}

module.exports = authMiddleware;
module.exports.check = check;
