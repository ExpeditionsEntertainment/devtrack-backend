require('dotenv').config();
// Prisma keeps each query's plan per database connection. When a column is
// added to a table (features add theirs the first time they need them, and a
// new deploy does while the old one is still serving), every cached query
// reading that table with r.* fails with "cached plan must not change result
// type" until its connection closes. On 2026-10-26 that broke QA answers for
// a minute after a forum post was deleted for the first time. Without the
// cache, a query is planned against the table as it is.
if (process.env.DATABASE_URL && !/[?&]statement_cache_size=/.test(process.env.DATABASE_URL)) {
  process.env.DATABASE_URL += `${process.env.DATABASE_URL.includes('?') ? '&' : '?'}statement_cache_size=0`;
}
const express = require('express');
const cors = require('cors');
const path = require('path');

const authRoutes = require('./routes/auth');
const reportRoutes = require('./routes/reports');
const taskRoutes = require('./routes/tasks');
const userRoutes = require('./routes/users');
const botRoutes = require('./routes/bot');
const messageRoutes = require('./routes/messages');
const historyRoutes = require('./routes/history');
const expenseRoutes = require('./routes/expenses');
const eventRoutes = require('./routes/events');
const boardTaskRoutes = require('./routes/board-tasks');
const teamReportRoutes = require('./routes/team-reports');
const updateLogRoutes = require('./routes/update-log');
const robloxDumpRoutes = require('./routes/roblox-dump');
const assetRoutes = require('./routes/assets');
const { isEnabled } = require('./assets/constants');
const authMiddleware = require('./middleware/auth');

const app = express();
const PORT = process.env.PORT || 3001;
const allowedOrigins = (process.env.CORS_ORIGIN || 'https://aedevtrack.netlify.app')
  .split(',')
  .map(origin => origin.trim())
  .filter(Boolean);

app.set('trust proxy', 1);
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
    const error = new Error('Not allowed by CORS');
    error.status = 403;
    return callback(error);
  },
  // Browsers may skip the "may I?" check before each request for 2 hours (Chrome's most).
  // Whiteboard pictures each have their own address, so this saves one per picture per visit.
  maxAge: 7200,
}));
// Answers are squeezed (gzip/brotli) before they go out: lists and whiteboards are JSON, which
// shrinks 5 to 10 times, and Railway bills what leaves the service. Live updates (/api/events)
// stay as they are, so each one is sent the moment it happens; pictures and files are already packed.
app.use(require('compression')({
  filter: (req, res) => !req.path.startsWith('/api/events') && !String(res.getHeader('Content-Type') || '').startsWith('text/event-stream')
    && require('compression').filter(req, res),
}));
// Roblox game content dumps can be larger than the default 100kb JSON limit.
app.use('/api/roblox-dump/webhook', express.json({ limit: '10mb' }));

// A revenue backup is a few hundred kilobytes of JSON, over the default limit too.
app.use('/api/revenue/admin/import', express.json({ limit: '25mb' }));

// A model's names come with its bending parts' anchor/loosen paint (up to 2,000 brush dabs a part).
app.use('/api/models', express.json({ limit: '5mb' }));
// A whiteboard's scene is saved whole, and its pictures come as data URLs.
app.use(/^\/api\/whiteboards\/[^/]+\/asset-requests/, express.json({ limit: '16mb' })); // up to four pictures, as data URLs
app.use('/api/whiteboards', express.json({ limit: '8mb' }));
// A Planning page's body is saved whole.
app.use('/api/plan/asset-requests', express.json({ limit: '16mb' })); // its pictures come as data URLs
app.use('/api/plan', express.json({ limit: '3mb' }));
// Feature requests carry a few pictures.
app.use('/api/feature-requests', express.json({ limit: '16mb' }));

app.use(express.json());
if (process.env.PROTECT_UPLOADS === 'true') {
  app.use('/uploads', authMiddleware, express.static(path.join(__dirname, '../uploads')));
} else {
  app.use('/uploads', express.static(path.join(__dirname, '../uploads')));
}

// Files kept in the bucket: /files/<key> opens a short-lived signed link to it (see bucket.js).
app.use('/files', require('./bucket').filesRoute());

// Requests turned away (401/403/429) go in the owner's Access tab (see access-log.js).
app.use('/api', require('./access-log').middleware);
app.use('/api/access', require('./routes/access'));
app.use('/api/auth', authRoutes);
app.use('/api/reports', reportRoutes);
app.use('/api/tasks', taskRoutes);
app.use('/api/users', userRoutes);
app.use('/api/bot/assets', require('./routes/bot-assets'));
app.use('/api/bot/models', require('./routes/models').botRouter());
app.use('/api/bot/devs', require('./routes/devs').botRouter());
app.use('/api/bot/board', require('./routes/board').botRouter());
app.use('/api/bot', botRoutes);
app.use('/api/messages', messageRoutes);
app.use('/api/history', historyRoutes);
app.use('/api/expenses', expenseRoutes);
app.use('/api/events', eventRoutes);
app.use('/api/board-tasks', boardTaskRoutes);
app.use('/api/team-reports', teamReportRoutes);
app.use('/api/update-logs', updateLogRoutes);
app.use('/api/roblox-dump', robloxDumpRoutes);
app.use('/api/assets', assetRoutes);
app.use('/api/payouts', require('./routes/payouts'));
app.use('/api/revenue', require('./routes/revenue'));
app.use('/api/models', require('./routes/models').pageRouter());
app.use('/api/devs', require('./routes/devs').pageRouter());
app.use('/api/board', require('./routes/board').pageRouter());
app.use('/api/whiteboards', require('./routes/whiteboards').whiteboardRouter());
app.use('/api/plan', require('./routes/planning').planningRouter());
// Other calendar apps fetch this without signing in: the private token in the address is the key.
app.use('/api/calendar-feed', require('./routes/planning').calendarFeedRouter());
// A Planning page shared by its public link: read without signing in, that page only.
app.use('/api/shared', require('./routes/planning').sharedPageRouter());
app.use('/api/feature-requests', require('./routes/feature-requests').featureRequestRouter());
app.use('/api/storage', require('./routes/storage').storageRouter());
// The search box on every page: each person finds only what they can open (src/search.js).
app.use('/api/search', require('./routes/search').searchRouter());
app.use('/api/studio-worker', require('./routes/models').workerRouter());

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

app.get('/api/config', (req, res) => {
  res.json({
    discordServerId: process.env.DISCORD_SERVER_ID || null,
    assetsEnabled: isEnabled('ASSETS_ENABLED'),
    assetAgentEnabled: isEnabled('ASSET_AGENT_ENABLED'),
    revenueEnabled: isEnabled('REVENUE_ENABLED'),
    // Expenses entered in US dollars are stored in Robux at this rate (the DevEx rate).
    usdPerRobux: require('./revenue/sync').USD_PER_ROBUX(),
  });
});

app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(err.status || 500).json({ error: err.status ? err.message : 'Internal server error' });
});

app.listen(PORT, () => {
  console.log(`DevTrack API running on http://localhost:${PORT}`);
});

// Sends the bot what it missed while it was restarting (see discord-notifier.js).
require('./discord-notifier').startOutbox();

// No-op unless ASSETS_ENABLED and ASSET_SHEET_EXPORT are both true.
require('./assets/sheets/exporter').startNightlyExport();

// The model viewer's Blender: downloaded shortly after start-up on Railway.
require('./models/blender').prefetch();

// The Assets board: copied from Linear once (if it's empty and LINEAR_API_KEY is set), Discord messages
// gone through every few hours, a daily check-in DM.
require('./board/board').start();
require('./board/triage').start();

// Files in the database are moved to the bucket; once a day, what the storage rules say can go is cleared.
require('./storage').start();

// The Planning calendar's reminders: checked every minute, sent through the bot.
require('./calendar').start();
