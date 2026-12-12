const router = require('express').Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { PrismaClient } = require('@prisma/client');
const auth = require('../middleware/auth');
const sessions = require('../sessions');
const access = require('../access-log');
const { requireRole } = require('../middleware/roles');
const signin = require('../signin');

const prisma = new PrismaClient();
const VALID_ROLES = new Set(['owner', 'admin', 'engineer', 'qa', 'reviewer', 'planner']);
const VALID_PAGE_ACCESS = new Set(['bugs', 'suggestions', 'expenses', 'admin', 'tasks', 'reports', 'assets', 'revenue']);
// Pages that no longer exist. A dashboard tab still open from before may send them; drop them quietly.
const RETIRED_PAGES = new Set(['imports']);
const LOGIN_WINDOW_MS = parseInt(process.env.LOGIN_RATE_WINDOW_MS || `${15 * 60 * 1000}`, 10);
const LOGIN_MAX_ATTEMPTS = parseInt(process.env.LOGIN_RATE_MAX_ATTEMPTS || '8', 10);
const loginAttempts = new Map();

function loginKey(req, email) {
  return `${req.ip || req.socket?.remoteAddress || 'unknown'}:${String(email || '').toLowerCase()}`;
}

function isRateLimited(key) {
  const entry = loginAttempts.get(key);
  if (!entry) return false;
  if (Date.now() - entry.firstAt > LOGIN_WINDOW_MS) {
    loginAttempts.delete(key);
    return false;
  }
  return entry.count >= LOGIN_MAX_ATTEMPTS;
}

function recordLoginFailure(key) {
  const now = Date.now();
  const entry = loginAttempts.get(key);
  if (!entry || now - entry.firstAt > LOGIN_WINDOW_MS) {
    loginAttempts.set(key, { count: 1, firstAt: now });
    return;
  }
  entry.count += 1;
}

function clearLoginFailures(key) {
  loginAttempts.delete(key);
}

function optionalUser(req) {
  const header = req.headers.authorization;
  const token = header?.split(' ')[1];
  if (!token) return null;
  try {
    return jwt.verify(token, process.env.JWT_SECRET);
  } catch (err) {
    return null;
  }
}

async function ensureUserAccessColumn() {
  // (Until Dec 2026 this also gave every engineer, admin and owner Reports on every call, a one-time
  // backfill from July that kept undoing Admin unticking it. The backfill had long since run; it's gone.)
  await prisma.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "pageAccess" TEXT[]`);
}

function defaultPageAccess(role) {
  if (['owner', 'admin'].includes(role)) return ['bugs', 'suggestions', 'expenses', 'admin', 'tasks', 'reports', 'assets'];
  if (role === 'engineer') return ['bugs', 'suggestions', 'tasks', 'reports'];
  if (role === 'planner') return []; // Planning and the Whiteboard, which come with the role (middleware/planner.js)
  return ['bugs'];
}

async function getPageAccess(userId, role) {
  if (role === 'owner') return defaultPageAccess(role);
  await ensureUserAccessColumn();
  const rows = await prisma.$queryRawUnsafe(`SELECT "pageAccess" FROM "User" WHERE id = $1`, userId);
  return rows[0]?.pageAccess || defaultPageAccess(role);
}

// A finished sign-in: kept for Admin's Sign-ins (its id goes in the token), and the token itself.
async function startSignIn(req, user) {
  const sid = await sessions.start(req, user.id).catch(err => { console.error('[Sessions] Keeping a sign-in failed:', err.message); return undefined; });
  const token = jwt.sign(
    { id: user.id, email: user.email, name: user.name, role: user.role, ...(sid ? { sid } : {}) },
    process.env.JWT_SECRET,
    { expiresIn: '7d' }
  );
  const pageAccess = await getPageAccess(user.id, user.role);
  return { token, user: { id: user.id, email: user.email, name: user.name, role: user.role, pageAccess } };
}

const allowedOrigins = () => [
  ...(process.env.CORS_ORIGIN || 'https://aedevtrack.netlify.app').split(','),
  process.env.DASHBOARD_URL || '',
].map(o => o.trim().replace(/\/+$/, '')).filter(Boolean);

// GET /api/auth/options: what the sign-in page should offer (no sign-in needed).
router.get('/options', async (req, res) => {
  try {
    res.json({ discord: signin.discordConfig().ready, password: !(await signin.discordOnly()) });
  } catch (err) {
    res.json({ discord: signin.discordConfig().ready, password: true });
  }
});

// GET /api/auth/discord?to=<dashboard page>: off to Discord to sign in.
router.get('/discord', (req, res) => {
  const to = signin.safeReturn(req.query.to, allowedOrigins());
  if (!to) return res.status(400).send('That page is not a DevTrack page.');
  if (!signin.discordConfig().ready) return res.redirect(`${to}#signin_error=not_set_up`);
  const { state, nonce } = signin.makeState(to);
  res.cookie('dt_discord', nonce, { httpOnly: true, secure: req.secure, sameSite: 'lax', path: '/api/auth/discord', maxAge: signin.STATE_MINUTES * 60 * 1000 });
  res.redirect(signin.authorizeUrl(state, req));
});

// GET /api/auth/discord/callback: Discord sends the browser back here.
router.get('/discord/callback', async (req, res) => {
  const cookieNonce = (String(req.headers.cookie || '').match(/(?:^|;\s*)dt_discord=([^;]+)/) || [])[1];
  const st = signin.readState(req.query.state, cookieNonce);
  const to = st.to && signin.safeReturn(st.to, allowedOrigins());
  if (!to) return res.status(400).send('This sign-in link is broken. Go back to DevTrack and try again.');
  res.clearCookie('dt_discord', { path: '/api/auth/discord' });
  const back = reason => res.redirect(`${to}#signin_error=${reason}`);
  if (req.query.error) return back(req.query.error === 'access_denied' ? 'cancelled' : 'failed');
  if (!st.ok) return back(st.reason || 'failed');
  if (!req.query.code) return back('failed');

  let who;
  try {
    who = await signin.discordUser(req.query.code, req);
  } catch (err) {
    console.error('[Discord sign-in]', err.message);
    return back('failed');
  }
  const attempt = `${who.username || who.name || 'discord'} (${who.id})`;
  res.locals.accessNoted = true;
  try {
    await ensureUserAccessColumn();
    const user = await signin.userByDiscordId(who.id);
    if (!user) {
      access.record(req, { kind: 'signin_failed', attempt, detail: 'Discord account not on the list' });
      return back('not_allowed');
    }
    access.record(req, { kind: 'signin', userId: user.id, attempt, detail: 'With Discord' });
    const done = await startSignIn(req, user);
    res.redirect(`${to}#signin=${signin.issueCode(done)}`);
  } catch (err) {
    console.error('[Discord sign-in]', err.message);
    back('failed');
  }
});

// POST /api/auth/discord/exchange { code }: the page swaps its one-use code for the sign-in.
router.post('/discord/exchange', (req, res) => {
  const done = signin.redeemCode(req.body?.code);
  if (!done) return res.status(400).json({ error: 'That sign-in has run out. Try again.' });
  res.json(done);
});

// Owner: the "Discord only" switch and private keys for scripts.
router.get('/settings', auth, requireRole('owner'), async (req, res) => {
  try {
    res.json({
      discordOnly: await signin.discordOnly(),
      discordReady: signin.discordConfig().ready,
      youHaveDiscord: Boolean(await signin.discordIdOf(req.user.id)),
    });
  } catch (err) {
    res.status(500).json({ error: 'Could not load sign-in settings' });
  }
});

router.put('/settings', auth, requireRole('owner'), async (req, res) => {
  const on = req.body?.discordOnly === true;
  try {
    if (on) {
      if (!signin.discordConfig().ready) return res.status(400).json({ error: 'Discord sign-in is not set up on the server yet' });
      if (!(await signin.discordIdOf(req.user.id))) return res.status(400).json({ error: 'Put your own Discord ID on your account first, or you would lock yourself out' });
    }
    await signin.setDiscordOnly(on, req.user.name);
    res.json({ discordOnly: on });
  } catch (err) {
    res.status(500).json({ error: 'Could not save that' });
  }
});

router.get('/keys', auth, requireRole('owner'), async (req, res) => {
  try { res.json(await signin.listKeys()); } catch (err) { res.status(500).json({ error: 'Could not load keys' }); }
});

router.post('/keys', auth, requireRole('owner'), async (req, res) => {
  if (!req.body?.userId) return res.status(400).json({ error: 'Pick the account the key is for' });
  try {
    const made = await signin.createKey({ userId: req.body.userId, name: req.body.name, by: req.user.name });
    res.status(201).json(made);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.status ? err.message : 'Could not make a key' });
  }
});

router.delete('/keys/:id', auth, requireRole('owner'), async (req, res) => {
  try {
    if (!(await signin.revokeKey(req.params.id))) return res.status(404).json({ error: 'No such key' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Could not remove the key' });
  }
});

// POST /api/auth/change-password — any logged-in user changes their own password
router.post('/change-password', auth, async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  if (!currentPassword || !newPassword)
    return res.status(400).json({ error: 'currentPassword and newPassword required' });
  if (newPassword.length < 8)
    return res.status(400).json({ error: 'New password must be at least 8 characters' });
  try {
    if (await signin.discordOnly()) return res.status(400).json({ error: 'Passwords are off; you sign in with Discord' });
    const user = await prisma.user.findUnique({ where: { id: req.user.id } });
    const valid = await bcrypt.compare(currentPassword, user.password);
    if (!valid) return res.status(401).json({ error: 'Current password is incorrect' });
    const hashed = await bcrypt.hash(newPassword, 10);
    await prisma.user.update({ where: { id: req.user.id }, data: { password: hashed } });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Could not change password' });
  }
});

// PATCH /api/auth/users/:id — admin updates any user
router.patch('/users/:id', auth, requireRole('admin'), async (req, res) => {
  const { name, email, role, password, pageAccess, discordId } = req.body;
  const discord = discordId === undefined ? null : signin.cleanDiscordId(discordId);
  if (discord?.error) return res.status(400).json({ error: discord.error });
  const data = {};
  if (name)  data.name  = name;
  if (email) data.email = email;
  if (role) {
    if (!VALID_ROLES.has(role)) return res.status(400).json({ error: 'Invalid role' });
    if (role === 'owner' && req.user.role !== 'owner') {
      return res.status(403).json({ error: 'Owner role required' });
    }
    data.role = role;
  }
  if (password) {
    if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
    data.password = await bcrypt.hash(password, 10);
  }
  try {
    await ensureUserAccessColumn();
    const target = await prisma.user.findUnique({
      where: { id: req.params.id },
      select: { role: true }
    });
    if (!target) return res.status(404).json({ error: 'User not found' });
    if (target.role === 'owner' && req.user.role !== 'owner') {
      return res.status(403).json({ error: 'Owner accounts cannot be edited by admins' });
    }

    if (discord) await signin.setDiscordId(req.params.id, discord.value);
    const user = await prisma.user.update({
      where: { id: req.params.id }, data,
      select: { id: true, email: true, name: true, role: true, createdAt: true }
    });
    user.discordId = await signin.discordIdOf(user.id);
    // A planner's pages come with the role, and leaving it starts again from the new role's. The role is
    // in the token they signed in with, so they also have to sign in again.
    const wasPlanner = target.role === 'planner';
    const planner = user.role === 'planner';
    if (wasPlanner !== planner) {
      await sessions.endAll(user.id, req.user.name || 'an admin');
      require('../events').dropUser(user.id);
    }

    if (planner || (wasPlanner && pageAccess === undefined)) {
      user.pageAccess = defaultPageAccess(user.role);
      await prisma.$executeRawUnsafe(`UPDATE "User" SET "pageAccess" = $1 WHERE id = $2`, user.pageAccess, user.id);
    } else if (pageAccess !== undefined) {
      const access = Array.isArray(pageAccess) ? pageAccess.filter(page => !RETIRED_PAGES.has(page)) : pageAccess;
      if (!Array.isArray(access) || access.some(page => !VALID_PAGE_ACCESS.has(page))) {
        return res.status(400).json({ error: 'Invalid page access' });
      }
      await prisma.$executeRawUnsafe(`UPDATE "User" SET "pageAccess" = $1 WHERE id = $2`, access, req.params.id);
      user.pageAccess = access;
    } else {
      user.pageAccess = await getPageAccess(user.id, user.role);
    }

    res.json({ user });
  } catch (err) {
    if (err.code === 'P2025') return res.status(404).json({ error: 'User not found' });
    if (err.status) return res.status(err.status).json({ error: err.message });
    res.status(500).json({ error: 'Could not update user' });
  }
});

// DELETE /api/auth/users/:id — admin removes a user
router.delete('/users/:id', auth, requireRole('admin'), async (req, res) => {
  if (req.params.id === req.user.id)
    return res.status(400).json({ error: 'Cannot delete your own account' });
  try {
    const target = await prisma.user.findUnique({
      where: { id: req.params.id },
      select: { role: true }
    });
    if (!target) return res.status(404).json({ error: 'User not found' });
    if (target.role === 'owner') {
      return res.status(403).json({ error: 'Owner accounts cannot be deleted' });
    }

    await prisma.user.delete({ where: { id: req.params.id } });
    res.json({ success: true });
  } catch (err) {
    if (err.code === 'P2025') return res.status(404).json({ error: 'User not found' });
    res.status(500).json({ error: 'Could not delete user' });
  }
});

// POST /api/auth/login
router.post('/login', async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password)
    return res.status(400).json({ error: 'Email and password required' });

  const key = loginKey(req, email);
  try {
    if (await signin.discordOnly()) {
      res.locals.accessNoted = true;
      access.record(req, { kind: 'signin_failed', attempt: String(email), detail: 'Tried a password; passwords are off' });
      return res.status(403).json({ error: 'Password sign-in is off. Sign in with Discord.' });
    }
  } catch { /* the setting can't be read: fall through to the password check */ }
  // Every attempt goes in the owner's Access tab (never the password).
  const note = (kind, userId, detail) => { res.locals.accessNoted = true; access.record(req, { kind, userId, attempt: String(email), detail }); };
  if (isRateLimited(key)) {
    note('rate_limited', null, 'Too many sign-in tries');
    return res.status(429).json({ error: 'Too many login attempts. Try again later.' });
  }

  try {
    await ensureUserAccessColumn();
    const user = await prisma.user.findUnique({ where: { email } });
    if (!user) {
      recordLoginFailure(key);
      note('signin_failed', null, 'No account with that email');
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const valid = await bcrypt.compare(password, user.password);
    if (!valid) {
      recordLoginFailure(key);
      note('signin_failed', user.id, 'Wrong password');
      return res.status(401).json({ error: 'Invalid credentials' });
    }
    clearLoginFailures(key);
    note('signin', user.id, null);
    res.json(await startSignIn(req, user));
  } catch (err) {
    res.status(500).json({ error: 'Login failed' });
  }
});

// POST /api/auth/register (first-user setup only; admin-only after that)
router.post('/register', async (req, res) => {
  const { name } = req.body;
  let { email, password } = req.body;
  const discord = signin.cleanDiscordId(req.body.discordId);
  if (discord.error) return res.status(400).json({ error: discord.error });
  // Someone let in with Discord needs no email or password: they get a stand-in email and a password nobody knows.
  if (discord.value) {
    if (!email) email = `discord-${discord.value}@users.devtrack`;
    if (!password) password = require('crypto').randomBytes(24).toString('base64url');
  }
  if (!email || !password || !name)
    return res.status(400).json({ error: 'A name and a Discord ID (or email and password) are required' });
  if (password.length < 8)
    return res.status(400).json({ error: 'Password must be at least 8 characters' });

  try {
    await ensureUserAccessColumn();
    const userCount = await prisma.user.count();
    if (userCount > 0) {
      const currentUser = optionalUser(req);
      const adminUser = currentUser
        ? await prisma.user.findUnique({ where: { id: currentUser.id }, select: { role: true } })
        : null;
      if (!['admin', 'owner'].includes(adminUser?.role)) {
        return res.status(403).json({ error: 'Admin access required' });
      }
    }

    const exists = await prisma.user.findUnique({ where: { email } });
    if (exists) return res.status(409).json({ error: 'Email already registered' });

    if (discord.value && await signin.userByDiscordId(discord.value))
      return res.status(409).json({ error: 'That Discord ID is already on another account' });
    const hashed = await bcrypt.hash(password, 10);
    const role = userCount === 0 ? 'owner' : 'engineer';
    const user = await prisma.user.create({
      data: { email, password: hashed, name, role }
    });
    if (discord.value) await signin.setDiscordId(user.id, discord.value);
    const pageAccess = defaultPageAccess(role);
    await prisma.$executeRawUnsafe(`UPDATE "User" SET "pageAccess" = $1 WHERE id = $2`, pageAccess, user.id);

    // Only the very first account signs in here; an admin adding someone isn't that person signing in.
    if (userCount === 0) access.record(req, { kind: 'signin', userId: user.id, attempt: email, detail: 'Created the first account' });
    const sid = userCount === 0 ? await sessions.start(req, user.id).catch(err => { console.error('[Sessions] Keeping a sign-in failed:', err.message); return undefined; }) : undefined;
    const token = jwt.sign(
      { id: user.id, email: user.email, name: user.name, role: user.role, ...(sid ? { sid } : {}) },
      process.env.JWT_SECRET,
      { expiresIn: '7d' }
    );

    res.status(201).json({
      token,
      user: { id: user.id, email: user.email, name: user.name, role: user.role, pageAccess, discordId: discord.value }
    });
  } catch (err) {
    res.status(500).json({ error: 'Registration failed' });
  }
});

// POST /api/auth/logout: ends this session, so its token stops working.
router.post('/logout', auth, async (req, res) => {
  try {
    if (req.sessionId) await sessions.end(req.sessionId, req.user.name || 'themselves');
    access.record(req, { kind: 'signout', userId: req.user.id });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Could not sign out' });
  }
});

// Your own sign-ins (My account): where you are signed in, and signing one of them out.
// GET /api/auth/sessions
router.get('/sessions', auth, async (req, res) => {
  try {
    res.json(await sessions.ofUser(req.user.id, { currentSid: req.sessionId, limit: req.query.limit }));
  } catch (err) {
    res.status(500).json({ error: 'Could not load your sign-ins' });
  }
});

// POST /api/auth/sessions/:sid/end (one of yours); POST /api/auth/sessions/end-others (all but this one)
router.post('/sessions/end-others', auth, async (req, res) => {
  try {
    const rows = await prisma.$queryRawUnsafe(`SELECT id FROM "UserSession" WHERE "userId" = $1 AND "endedAt" IS NULL AND id <> $2`, req.user.id, req.sessionId || '');
    for (const r of rows) await sessions.end(r.id, req.user.name || 'themselves');
    res.json({ ended: rows.length, ...(await sessions.ofUser(req.user.id, { currentSid: req.sessionId })) });
  } catch (err) {
    res.status(500).json({ error: 'Could not sign the others out' });
  }
});

router.post('/sessions/:sid/end', auth, async (req, res) => {
  try {
    const [s] = await prisma.$queryRawUnsafe(`SELECT id FROM "UserSession" WHERE id = $1 AND "userId" = $2`, req.params.sid, req.user.id);
    if (!s) return res.status(404).json({ error: 'No such session' });
    await sessions.end(s.id, req.user.name || 'themselves');
    res.json(await sessions.ofUser(req.user.id, { currentSid: req.sessionId }));
  } catch (err) {
    res.status(500).json({ error: 'Could not sign that session out' });
  }
});

// GET /api/auth/me
router.get('/me', auth, async (req, res) => {
  try {
    await ensureUserAccessColumn();
    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { id: true, email: true, name: true, role: true }
    });
    if (user) {
      user.pageAccess = await getPageAccess(user.id, user.role);
      user.discordId = await signin.discordIdOf(user.id);
      user.passwordsOff = await signin.discordOnly();
    }
    res.json(user);
  } catch (err) {
    res.status(500).json({ error: 'Could not fetch user' });
  }
});

module.exports = router;
