const router = require('express').Router();
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { PrismaClient } = require('@prisma/client');
const auth = require('../middleware/auth');
const { hasRole, requireRole } = require('../middleware/roles');
const { notify, patchFixNotice, notifyTesters } = require('../discord-notifier');
const { log } = require('../history-logger');
const { maybeAlertQueueBacklog, alertQaReview } = require('../server-alerts');
const { broadcast } = require('../events');
const testerQa = require('../tester-qa');
const testerPay = require('../tester-pay');
const reportTickets = require('../report-tickets');
const r2 = require('../bucket');
const reportNotes = require('../report-notes');
const devTags = require('../dev-tags');

const prisma = new PrismaClient();

// A declined report is never in the queue. Any left queued (declined before
// declining took them out of it) would sit in neither the Bug Queue nor
// Overview's Declined tab, so they are taken out once at startup.
prisma.$executeRawUnsafe(`UPDATE "Report" SET queued = false WHERE status::text = 'declined' AND queued = true`)
  .then(n => { if (n) console.log(`[Reports] Took ${n} declined report(s) out of the queue`); })
  .catch(err => console.error('[Reports] Could not dequeue declined reports:', err.message));

let statusEnumReady = false;

async function ensureStatusEnumValues() {
  if (statusEnumReady) return;
  await prisma.$executeRawUnsafe(`ALTER TYPE "Status" ADD VALUE IF NOT EXISTS 'on_hold'`);
  statusEnumReady = true;
}

let bugLevelEnumReady = false;

async function ensureBugLevelEnumValues() {
  if (bugLevelEnumReady) return;
  // Placed below 'minor' — it's a step lower in severity, tracked on the
  // leaderboard but excluded from the reporter's total count.
  await prisma.$executeRawUnsafe(`ALTER TYPE "BugLevel" ADD VALUE IF NOT EXISTS 'insignificant' BEFORE 'minor'`);
  bugLevelEnumReady = true;
}

let archiveColumnsReady = false;

async function ensureArchiveColumns() {
  if (archiveColumnsReady) return;
  await prisma.$executeRawUnsafe(`ALTER TABLE "Report" ADD COLUMN IF NOT EXISTS "archived" BOOLEAN NOT NULL DEFAULT false`);
  await prisma.$executeRawUnsafe(`ALTER TABLE "Report" ADD COLUMN IF NOT EXISTS "archivedAt" TIMESTAMP(3)`);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Report_archived_idx" ON "Report"("archived")`);
  archiveColumnsReady = true;
}

let categoryColumnReady = false;

async function ensureCategoryColumn() {
  if (categoryColumnReady) return;
  await prisma.$executeRawUnsafe(`ALTER TABLE "Report" ADD COLUMN IF NOT EXISTS "category" TEXT`);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Report_category_idx" ON "Report"("category")`);
  categoryColumnReady = true;
}

let creditColumnsReady = false;

async function ensureCreditColumns() {
  if (creditColumnsReady) return;
  await prisma.$executeRawUnsafe(`ALTER TABLE "Report" ADD COLUMN IF NOT EXISTS "creditedDiscordUserId" TEXT`);
  await prisma.$executeRawUnsafe(`ALTER TABLE "Report" ADD COLUMN IF NOT EXISTS "creditedDiscordUser" TEXT`);
  creditColumnsReady = true;
}

let reportPauseReady = false;

async function ensureReportPauseTables() {
  if (reportPauseReady) return;
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "ReportPauseState" (
      "id" TEXT NOT NULL PRIMARY KEY DEFAULT 'singleton',
      "paused" BOOLEAN NOT NULL DEFAULT false,
      "pausedAt" TIMESTAMP(3),
      "pausedByName" TEXT,
      "pausedById" TEXT,
      "resumedAt" TIMESTAMP(3),
      "resumedByName" TEXT,
      "resumedById" TEXT
    )
  `);
  await prisma.$executeRawUnsafe(`INSERT INTO "ReportPauseState" ("id") VALUES ('singleton') ON CONFLICT ("id") DO NOTHING`);
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "PausedReportAttempt" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "threadId" TEXT NOT NULL,
      "channelId" TEXT,
      "discordUserId" TEXT,
      "discordUser" TEXT,
      "title" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "pinged" BOOLEAN NOT NULL DEFAULT false,
      "pingedAt" TIMESTAMP(3)
    )
  `);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "PausedReportAttempt_pinged_idx" ON "PausedReportAttempt"("pinged")`);
  reportPauseReady = true;
}

const uploadsDir = path.join(__dirname, '../../uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadsDir),
  filename: (req, file, cb) => {
    const unique = Date.now() + '-' + Math.round(Math.random() * 1e9);
    cb(null, unique + path.extname(file.originalname));
  }
});
const upload = multer({ storage, limits: { fileSize: 50 * 1024 * 1024 } });

// QA proof: photos or videos attached when a fix is verified on the dashboard.
// QA and reviewers (the people paid for QA approvals) must give proof;
// engineers, admins and owners may resolve without it.
const PROOF_ROLES = ['qa', 'reviewer'];
const needsProof = user => PROOF_ROLES.includes(user?.role);
const MAX_PROOF_FILES = 5;
const proofUpload = multer({
  storage,
  limits: { fileSize: 50 * 1024 * 1024, files: MAX_PROOF_FILES },
  fileFilter: (req, file, cb) => cb(null, /^(image|video)\//.test(file.mimetype)),
});

function acceptProof(req, res, next) {
  proofUpload.array('proof', MAX_PROOF_FILES)(req, res, err => {
    if (!err) return next();
    const tooBig = err.code === 'LIMIT_FILE_SIZE';
    const tooMany = err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE';
    res.status(400).json({ error: tooBig ? 'Each file must be 50 MB or smaller' : tooMany ? `Attach up to ${MAX_PROOF_FILES} files` : 'Could not read the upload' });
  });
}

function removeLocal(files) {
  for (const f of files || []) fs.unlink(f.path, () => {});
}

// Uploads proof files to the bucket so Discord and the history log can link to them.
async function storeProof(reportId, files) {
  const proof = [];
  for (const f of files) {
    const url = await r2.uploadFile(f.path, `qa-proof/${reportId}/${f.filename}`, f.mimetype);
    if (!url) throw new Error('upload failed');
    proof.push({ url, filename: f.originalname, type: f.mimetype.startsWith('image/') ? 'image' : 'video', size: f.size });
  }
  return proof;
}

const include = {
  assignees: { select: { id: true, name: true, email: true } },
  attachments: true
};

function authorizeReportPatch(req, res) {
  if (hasRole(req.user, ['admin'])) return true;
  if (hasRole(req.user, ['engineer'])) return true;

  const body = req.body;
  const role = req.user?.role;

  if (body.status !== undefined) {
    const allowedStatusByRole = {
      qa: ['open', 'in_progress', 'reviewing', 'on_hold', 'resolved', 'declined'],
      reviewer: ['in_progress', 'reviewing', 'on_hold', 'resolved', 'declined'],
    };
    if (!allowedStatusByRole[role]?.includes(body.status)) {
      res.status(403).json({ error: 'Insufficient role for status update' });
      return false;
    }
  }

  const queueFields = ['priority', 'bugLevel', 'category', 'assigneeIds', 'queued', 'tags'];
  if (queueFields.some(field => body[field] !== undefined) && !hasRole(req.user, ['qa', 'engineer'])) {
    res.status(403).json({ error: 'Insufficient role for queue fields' });
    return false;
  }

  if (body.publishStatus !== undefined && !hasRole(req.user, ['engineer'])) {
    res.status(403).json({ error: 'Insufficient role for publish status' });
    return false;
  }

  if (body.notifyOwner !== undefined && !hasRole(req.user, ['qa', 'reviewer', 'engineer'])) {
    res.status(403).json({ error: 'Insufficient role for notification settings' });
    return false;
  }

  if (body.devNotes !== undefined && !hasRole(req.user, ['engineer', 'qa', 'reviewer'])) {
    res.status(403).json({ error: 'Insufficient role for dev notes' });
    return false;
  }

  return true;
}

// Raw SQL helper — bypasses Prisma enum deserialization for 'declined' etc.
async function fetchReports(whereClauses = [], values = [], extra = '') {
  await testerPay.ensureTables(prisma);
  await reportTickets.ensureTables(prisma);
  await devTags.ensureColumn(prisma);
  await reportNotes.ensureColumns(prisma);
  const where = whereClauses.length ? 'WHERE ' + whereClauses.join(' AND ') : '';
  const sql = `
    SELECT r.*, ${testerQa.TESTER_CHECK_COLUMN}, ${testerQa.TEAM_COLUMN}, ${reportTickets.TICKET_COLUMN},
      COALESCE(
        json_agg(DISTINCT jsonb_build_object('id', u.id, 'name', u.name, 'email', u.email))
        FILTER (WHERE u.id IS NOT NULL), '[]'
      ) AS assignees,
      COALESCE(
        json_agg(DISTINCT jsonb_build_object('id', a.id, 'type', a.type, 'url', a.url, 'filename', a.filename))
        FILTER (WHERE a.id IS NOT NULL), '[]'
      ) AS attachments
    FROM "Report" r
    LEFT JOIN "_AssignedReports" ar ON ar."A" = r.id
    LEFT JOIN "User" u ON u.id = ar."B"
    LEFT JOIN "Attachment" a ON a."reportId" = r.id
    ${where}
    GROUP BY r.id
    ${extra}
  `;
  return prisma.$queryRawUnsafe(sql, ...values);
}

function broadcastReport(event, report, actor) {
  if (!report) return;
  broadcast(event, {
    report,
    actor: actor ? { id: actor.id, name: actor.name, role: actor.role } : null,
    timestamp: new Date().toISOString(),
  });
  broadcast('activity.changed', { reportId: report.id, timestamp: new Date().toISOString() });
}

function broadcastReportDeleted(id, actor) {
  broadcast('report.deleted', {
    id,
    actor: actor ? { id: actor.id, name: actor.name, role: actor.role } : null,
    timestamp: new Date().toISOString(),
  });
  broadcast('activity.changed', { reportId: id, timestamp: new Date().toISOString() });
}

function assertFreshReport(existing, expectedUpdatedAt) {
  if (!expectedUpdatedAt || !existing) return null;
  const current = new Date(existing.updatedAt).getTime();
  const expected = new Date(expectedUpdatedAt).getTime();
  if (Number.isNaN(expected) || current !== expected) {
    return {
      status: 409,
      body: {
        error: 'Report was updated by someone else',
        code: 'STALE_REPORT',
        currentUpdatedAt: existing.updatedAt,
      },
    };
  }
  return null;
}

// Posts a summarized "what was fixed" card to the patch-fixes Discord
// channel whenever a report moves into QA Review — no dashboard link,
// just enough detail for the server to know what patch is being tested.
function sendPatchFixForReport(report) {
  return patchFixNotice({
    title:        report.title,
    reportType:   report.type,
    bugLevel:     report.bugLevel,
    category:     report.category,
    assigneeName: Array.isArray(report.assignees) ? report.assignees[0]?.name || null : null,
    summary:      report.devNotes || report.description || 'No summary provided.',
    testerNotes:  report.testerNotes,
  }).catch(err => console.error('[PatchFix]', err.message));
}

function notesHistoryDetail(previous, next) {
  const oldText = String(previous || '').trim();
  const newText = String(next || '').trim();
  if (oldText === newText) return null;
  return `Previous:\n${oldText || '(none)'}\n\nNew:\n${newText || '(none)'}`;
}

// GET /api/reports
router.get('/', auth, async (req, res) => {
  const { type, status, priority, bugLevel, category, search, assigneeId, queued, tag, devTag } = req.query;
  const where = {};
  if (type) where.type = type;
  if (status) where.status = status;
  if (priority) where.priority = priority;
  if (bugLevel) where.bugLevel = bugLevel;
  if (queued !== undefined) where.queued = queued === 'true';
  if (search) where.OR = [
    { title: { contains: search, mode: 'insensitive' } },
    { description: { contains: search, mode: 'insensitive' } }
  ];
  if (assigneeId) where.assignees = { some: { id: assigneeId } };
  try {
    if (status !== undefined) await ensureStatusEnumValues();
    if (category !== undefined) await ensureCategoryColumn();
    if (bugLevel !== undefined) await ensureBugLevelEnumValues();
    await ensureCreditColumns();
    const whereClauses = [];
    const vals = [];
    let idx = 1;
    if (type)       { whereClauses.push(`r.type = $${idx++}::"ReportType"`); vals.push(type); }
    if (status)     { whereClauses.push(`r.status = $${idx++}::"Status"`);   vals.push(status); }
    if (priority)   { whereClauses.push(`r.priority = $${idx++}::"Priority"`); vals.push(priority); }
    if (bugLevel)   { whereClauses.push(`r."bugLevel" = $${idx++}::"BugLevel"`); vals.push(bugLevel); }
    if (category)   { whereClauses.push(`r.category = $${idx++}`); vals.push(category); }
    if (queued !== undefined) { whereClauses.push(`r.queued = $${idx++}`);   vals.push(queued === 'true'); }
    if (assigneeId) { whereClauses.push(`EXISTS (SELECT 1 FROM "_AssignedReports" x WHERE x."A" = r.id AND x."B" = $${idx++})`); vals.push(assigneeId); }
    if (search) {
      whereClauses.push(`(r.title ILIKE $${idx} OR r.description ILIKE $${idx++})`);
      vals.push('%' + search + '%');
    }
    // Tag filters ignore case. devTag=none matches reports with no dev tag, like the queue's filter.
    if (tag) { whereClauses.push(`EXISTS (SELECT 1 FROM unnest(r.tags) t WHERE lower(t) = lower($${idx++}))`); vals.push(tag); }
    if (devTag === 'none') whereClauses.push(`cardinality(r."devTags") = 0`);
    else if (devTag) { whereClauses.push(`EXISTS (SELECT 1 FROM unnest(r."devTags") t WHERE lower(t) = lower($${idx++}))`); vals.push(devTag); }
    const reports = await fetchReports(whereClauses, vals, 'ORDER BY r."createdAt" DESC');
    res.json(reports);
  } catch (err) {
    console.error('[GET reports]', err.message);
    res.status(500).json({ error: 'Could not fetch reports' });
  }
});

// GET /api/reports/similar — Jaccard similarity duplicate check
router.get('/similar', auth, async (req, res) => {
  const { title, description, excludeId } = req.query;
  if (!title) return res.json([]);

  try {
    const candidateRows = await prisma.$queryRawUnsafe(`
      SELECT r.*, r.status::text AS status,
        COALESCE(json_agg(DISTINCT jsonb_build_object('id', u.id, 'name', u.name)) FILTER (WHERE u.id IS NOT NULL), '[]') AS assignees,
        COALESCE(json_agg(DISTINCT jsonb_build_object('id', a.id, 'type', a.type, 'url', a.url)) FILTER (WHERE a.id IS NOT NULL), '[]') AS attachments
      FROM "Report" r
      LEFT JOIN "_AssignedReports" ar ON ar."A" = r.id
      LEFT JOIN "User" u ON u.id = ar."B"
      LEFT JOIN "Attachment" a ON a."reportId" = r.id
      ${excludeId ? `WHERE r.id != '${excludeId.replace(/'/g,"''")}'` : ''}
      GROUP BY r.id
      ORDER BY r."createdAt" DESC
      LIMIT 100
    `);
    const candidates = candidateRows;

    function tokenize(str) {
      return new Set(
        (str || '').toLowerCase()
          .replace(/[*_#`]/g, '')
          .split(/\W+/)
          .filter(w => w.length >= 3)
      );
    }

    function jaccard(setA, setB) {
      if (!setA.size || !setB.size) return 0;
      const intersection = new Set([...setA].filter(x => setB.has(x)));
      const union = new Set([...setA, ...setB]);
      return intersection.size / union.size;
    }

    function containsSimilarity(a, b) {
      const tokA = tokenize(a);
      const tokB = tokenize(b);
      if (!tokA.size || !tokB.size) return 0;
      const smaller = tokA.size <= tokB.size ? tokA : tokB;
      const larger  = tokA.size <= tokB.size ? tokB : tokA;
      const hits = [...smaller].filter(w => larger.has(w)).length;
      return hits / smaller.size;
    }

    const titleToks = tokenize(title);
    const descToks  = tokenize(description || '');

    const scored = candidates.map(c => {
      const cTitleToks = tokenize(c.title);
      const cDescToks  = tokenize(c.description);

      const titleJaccard  = jaccard(titleToks, cTitleToks);
      const titleContains = containsSimilarity(title, c.title);
      const descJaccard   = jaccard(descToks, cDescToks);

      const combined  = (Math.max(titleJaccard, titleContains) * 0.75) + (descJaccard * 0.25);
      const pct       = Math.round(combined * 100);
      const titlePct  = Math.round(Math.max(titleJaccard, titleContains) * 100);
      const descPct   = Math.round(descJaccard * 100);

      return { ...c, _score: combined, _titlePct: titlePct, _descPct: descPct, _pct: pct };
    });

    const results = scored
      .filter(c => c._pct >= 40 || c._titlePct >= 55)
      .sort((a, b) => b._score - a._score)
      .slice(0, 6);

    res.json(results);
  } catch (err) {
    console.error('[Similar]', err.message);
    res.status(500).json({ error: 'Could not search similar' });
  }
});

// GET /api/reports/pause-status — is the bug queue currently paused, and by
// whom, plus how many Discord threads are waiting to be pinged on resume
router.get('/pause-status', auth, async (req, res) => {
  try {
    await ensureReportPauseTables();
    const rows = await prisma.$queryRawUnsafe(`SELECT * FROM "ReportPauseState" WHERE id = 'singleton'`);
    const pending = await prisma.$queryRawUnsafe(`SELECT COUNT(*)::int AS count FROM "PausedReportAttempt" WHERE pinged = false`);
    res.json({ ...(rows[0] || { paused: false }), pendingCount: pending[0]?.count || 0 });
  } catch (err) {
    console.error('[Reports pause-status GET]', err.message);
    res.status(500).json({ error: 'Could not fetch pause status' });
  }
});

// POST /api/reports/pause — stop new Discord bug reports from entering the
// queue; the bot posts a "reports are paused" notice instead of logging a ticket
router.post('/pause', auth, requireRole('admin', 'engineer'), async (req, res) => {
  try {
    await ensureReportPauseTables();
    await prisma.$executeRawUnsafe(
      `UPDATE "ReportPauseState" SET paused = true, "pausedAt" = NOW(), "pausedByName" = $1, "pausedById" = $2 WHERE id = 'singleton'`,
      req.user.name, req.user.id
    );
    const { notifyReportPauseState } = require('../discord-notifier');
    notifyReportPauseState(true).catch(err => console.error('[Reports pause]', err.message));
    const rows = await prisma.$queryRawUnsafe(`SELECT * FROM "ReportPauseState" WHERE id = 'singleton'`);
    res.json(rows[0]);
  } catch (err) {
    console.error('[Reports pause POST]', err.message);
    res.status(500).json({ error: 'Could not pause reports' });
  }
});

// POST /api/reports/resume — re-enable Discord bug report intake and ping
// every thread that tried to report while paused
router.post('/resume', auth, requireRole('admin', 'engineer'), async (req, res) => {
  try {
    await ensureReportPauseTables();
    await prisma.$executeRawUnsafe(
      `UPDATE "ReportPauseState" SET paused = false, "resumedAt" = NOW(), "resumedByName" = $1, "resumedById" = $2 WHERE id = 'singleton'`,
      req.user.name, req.user.id
    );
    const { notifyReportPauseState } = require('../discord-notifier');
    notifyReportPauseState(false).catch(err => console.error('[Reports resume]', err.message));
    const rows = await prisma.$queryRawUnsafe(`SELECT * FROM "ReportPauseState" WHERE id = 'singleton'`);
    res.json(rows[0]);
  } catch (err) {
    console.error('[Reports resume POST]', err.message);
    res.status(500).json({ error: 'Could not resume reports' });
  }
});

// The dev names the bug queue filters by: GET lists them, POST { name } adds one,
// DELETE /:name takes one off. Each answers with the list as it now is.
const devTagNames = work => async (req, res) => {
  try {
    res.json({ names: await work(req) });
  } catch (err) {
    if (err instanceof devTags.DevTagError) return res.status(err.status).json({ error: err.message });
    console.error('[Dev tags]', err.message);
    res.status(500).json({ error: 'The dev tags did not load or save' });
  }
};
router.get('/dev-tags', auth, devTagNames(() => devTags.listNames(prisma)));
router.post('/dev-tags', auth, requireRole('admin', 'engineer'), devTagNames(req => devTags.addName(prisma, req.body?.name, req.user.name)));
router.delete('/dev-tags/:name', auth, requireRole('admin', 'engineer'), devTagNames(req => devTags.removeName(prisma, req.params.name)));

// GET /api/reports/:id
router.get('/:id', auth, async (req, res) => {
  try {
    const rows = await fetchReports(['r.id = $1'], [req.params.id]);
    const report = rows[0];
    if (!report) return res.status(404).json({ error: 'Report not found' });
    res.json(report);
  } catch (err) {
    console.error('[GET report]', err.message);
    res.status(500).json({ error: 'Could not fetch report' });
  }
});

// POST /api/reports
router.post('/', auth, upload.array('attachments', 10), async (req, res) => {
  const { type, priority, title, description, tags, discordUser, discordUserId, discordChannel, discordMessageId, discordThreadId } = req.body;
  if (!type || !title || !description)
    return res.status(400).json({ error: 'type, title, and description are required' });
  try {
    const report = await prisma.report.create({
      data: {
        type, priority: priority || 'medium', title, description,
        tags: tags ? (Array.isArray(tags) ? tags : tags.split(',').map(t => t.trim())) : [],
        discordUser: discordUser || 'unknown',
        discordUserId: discordUserId || null,
        discordChannel: discordChannel || 'unknown',
        discordThreadId: discordThreadId || null,
        discordMessageId: discordMessageId || null,
        queued: true,
        status: 'queued',
        attachments: {
          create: (req.files || []).map(f => ({
            type: f.mimetype.startsWith('image/') ? 'image' : 'video',
            url: `/uploads/${f.filename}`,
            filename: f.originalname
          }))
        }
      },
      include
    });
    maybeAlertQueueBacklog(prisma).catch(err => console.error('[POST reports] Queue alert failed:', err.message));
    res.status(201).json(report);
  } catch (err) {
    if (err.code === 'P2002') return res.status(409).json({ error: 'Already submitted' });
    res.status(500).json({ error: 'Could not create report' });
  }
});

// PATCH /api/reports/:id
router.patch('/:id', auth, async (req, res) => {
  if (!authorizeReportPatch(req, res)) return;

  const { status, priority, bugLevel, category, assigneeIds, tags, queued, expectedUpdatedAt, target, pingTesters } = req.body;
  const id = req.params.id;

  try {
    // Build raw SQL SET clauses — fully bypasses Prisma enum validation
    if (status !== undefined) await ensureStatusEnumValues();
    if (category !== undefined) await ensureCategoryColumn();
    if (bugLevel !== undefined) await ensureBugLevelEnumValues();

    const [existingReport] = await fetchReports(['r.id = $1'], [id]);
    if (!existingReport) return res.status(404).json({ error: 'Report not found' });
    if (status === 'resolved' && existingReport.status !== 'resolved' && needsProof(req.user)) {
      return res.status(400).json({ error: 'Resolve it with Verified on the QA Review page, with notes, a photo or a video', needsProof: true });
    }
    const stale = assertFreshReport(existingReport, expectedUpdatedAt);
    if (stale) return res.status(stale.status).json({ ...stale.body, report: existingReport });

    // Dev notes, tester notes and what a tester writes on a QA fail are three separate texts.
    const isDev = hasRole(req.user, ['admin', 'engineer']);
    const { error: notesError, devNotes, testerNotes, qaNotes } = reportNotes.sortNotes({ isDev, existing: existingReport, body: req.body });
    if (notesError) return res.status(403).json({ error: notesError });

    // Giving a report still in the queue a working status (open, in progress...) accepts it, the same
    // as Accept: it leaves the queue, counts as accepted for payouts and its post is tagged. A bug or
    // crash needs a bug level for that, already set or sent with the change.
    const accepting = status !== undefined && existingReport.queued && queued !== true && !['queued', 'declined'].includes(status);
    if (accepting) {
      if (!hasRole(req.user, ['admin', 'qa', 'engineer'])) {
        return res.status(403).json({ error: 'Only QA, engineers and admins can accept a report from the queue' });
      }
      const level = bugLevel !== undefined ? bugLevel : existingReport.bugLevel;
      if (['bug', 'crash'].includes(existingReport.type) && !level) {
        return res.status(400).json({ error: 'Set a bug level first: changing the status of a queued report accepts it', needsBugLevel: true });
      }
    }

    const setClauses = [];
    const values     = [];
    let   idx        = 1;

    if (status      !== undefined) { setClauses.push(`status = $${idx++}::"Status"`);        values.push(status); }
    // Declining or accepting always takes a report out of the queue.
    if (status === 'declined' || (accepting && queued === undefined)) { setClauses.push(`queued = $${idx++}`); values.push(false); }
    if (priority    !== undefined) { setClauses.push(`priority = $${idx++}::"Priority"`);    values.push(priority); }
    if (bugLevel    !== undefined) { setClauses.push(`"bugLevel" = $${idx++}::"BugLevel"`);  values.push(bugLevel === '' ? null : bugLevel); }
    if (category    !== undefined) { setClauses.push(`category = $${idx++}`);                values.push(category === '' ? null : category); }
    if (devNotes    !== undefined) { setClauses.push(`"devNotes" = $${idx++}`);               values.push(devNotes); }
    if (testerNotes !== undefined) { setClauses.push(`"testerNotes" = $${idx++}`);            values.push(testerNotes); }
    if (queued      !== undefined && status !== 'declined') { setClauses.push(`queued = $${idx++}`); values.push(queued); }
    if (req.body.publishStatus !== undefined) { setClauses.push(`"publishStatus" = $${idx++}`); values.push(req.body.publishStatus); }
    if (req.body.notifyOwner   !== undefined) { setClauses.push(`"notifyOwner" = $${idx++}`);   values.push(req.body.notifyOwner); }
    if (tags !== undefined) {
      const arr = Array.isArray(tags) ? tags : tags.split(',').map(t => t.trim());
      setClauses.push(`tags = $${idx++}`);
      values.push(arr);
    }

    setClauses.push(`"updatedAt" = NOW()`);
    values.push(id);
    const sql = `UPDATE "Report" SET ${setClauses.join(', ')} WHERE id = $${idx}`;
    await prisma.$executeRawUnsafe(sql, ...values);

    if (qaNotes !== undefined) await reportNotes.saveQaNotes(prisma, id, { text: qaNotes, result: 'failed', by: req.user.name });

    // Handle assignees separately (Prisma relation, no enum involved)
    if (assigneeIds !== undefined) {
      await prisma.report.update({
        where: { id },
        data:  { assignees: { set: assigneeIds.map(i => ({ id: i })) } },
      });
    }

    // Auto-publish when resolved
    if (status === 'resolved' && req.body.publishStatus === undefined) {
      await prisma.$executeRawUnsafe(`UPDATE "Report" SET "publishStatus" = 'published' WHERE id = $1`, id);
    }

    // Read back with raw SQL to avoid Prisma enum deserialization on 'declined' etc.
    let [report] = await fetchReports(['r.id = $1'], [id]);
    if (!report) return res.status(404).json({ error: 'Report not found' });

    // Log history
    if (accepting) {
      const assigneeName = Array.isArray(report.assignees) ? report.assignees[0]?.name || null : null;
      await log({ reportId: id, action: 'accepted', detail: `${report.bugLevel || ''}${assigneeName ? ' → ' + assigneeName : ''} (status set to ${status})`, actorName: req.user.name, actorId: req.user.id });
      // Awaited so the post says "accepted" before the status message below.
      await notify({
        threadId:      report.discordThreadId,
        reportType:    report.type,
        action:        'accepted',
        bugLevel:      report.bugLevel,
        devNotes:      report.devNotes,
        discordUserId: report.discordUserId,
        assigneeName,
        notifyOwner:   report.notifyOwner,
      });
    }
    if (status) {
      await log({ reportId: id, action: status, actorName: req.user.name, actorId: req.user.id });
      // Going into QA Review asks the tester who filed it to confirm the fix;
      // leaving it before they answer tells them it is handled.
      if (await testerQa.afterStatusChange(prisma, report, existingReport.status, req.user.name)) {
        [report] = await fetchReports(['r.id = $1'], [id]);
      }
      if (status === 'reviewing') {
        alertQaReview(prisma).catch(err => console.error('[PATCH] QA alert failed:', err.message));
        if (target === 'test') {
          const patchFixSent = sendPatchFixForReport(report);
          if (pingTesters) patchFixSent.then(() => notifyTesters());
        }
      }
    }
    if (assigneeIds !== undefined && assigneeIds.length > 0) {
      const assigneeNames = Array.isArray(report.assignees) ? report.assignees.map(a => a.name).join(', ') : 'Unassigned';
      await log({ reportId: id, action: 'assigned', detail: assigneeNames, actorName: req.user.name, actorId: req.user.id });
    }
    if (devNotes !== undefined) {
      const detail = notesHistoryDetail(existingReport.devNotes, devNotes);
      if (detail) {
        await log({ reportId: id, action: 'devnotes', detail, actorName: req.user.name, actorId: req.user.id });
      }
    }
    if (testerNotes !== undefined) {
      const detail = notesHistoryDetail(existingReport.testerNotes, testerNotes);
      if (detail) await log({ reportId: id, action: 'testernotes', detail, actorName: req.user.name, actorId: req.user.id });
    }
    if (qaNotes) await log({ reportId: id, action: 'qanotes', detail: qaNotes, actorName: req.user.name, actorId: req.user.id });
    if (priority !== undefined && priority !== existingReport.priority) {
      await log({ reportId: id, action: 'priority', detail: priority, actorName: req.user.name, actorId: req.user.id });
    }
    if (bugLevel !== undefined && bugLevel !== existingReport.bugLevel) {
      await log({ reportId: id, action: 'buglevel', detail: bugLevel || 'cleared', actorName: req.user.name, actorId: req.user.id });
    }
    if (category !== undefined && category !== existingReport.category) {
      await log({ reportId: id, action: 'category', detail: category || 'cleared', actorName: req.user.name, actorId: req.user.id });
    }

    // Notify Discord on status changes
    if (status && ['in_progress', 'reviewing', 'on_hold', 'resolved', 'declined'].includes(status)) {
      const assigneeName = Array.isArray(report.assignees) ? report.assignees[0]?.name || null : null;
      notify({
        threadId:      report.discordThreadId,
        reportType:    report.type,
        action:        status,
        bugLevel:      report.bugLevel,
        devNotes:      devNotes || report.devNotes,
        discordUserId: report.discordUserId,
        assigneeName,
        notifyOwner:   report.notifyOwner,
        testerNotes:   report.testerNotes,
      });
    }
    // Going to QA review already posts them, just above; a finished report has nobody left to tell.
    const movedToQa = report.status === 'reviewing' && existingReport.status !== 'reviewing';
    if (testerNotes && !movedToQa && !['resolved', 'declined'].includes(report.status)) {
      reportNotes.tellTesters(prisma, report, req.user.name).catch(err => console.error('[PATCH] Tester notes not posted:', err.message));
    }

    broadcastReport('report.updated', report, req.user);
    res.json(report);
  } catch (err) {
    console.error('[PATCH]', err.message);
    res.status(500).json({ error: 'Could not update report' });
  }
});
// POST /api/reports/:id/accept
router.post('/:id/accept', auth, requireRole('admin', 'qa', 'engineer'), async (req, res) => {
  const { bugLevel, assigneeIds, devNotes, priority, category } = req.body;
  try {
    await ensureCategoryColumn();
    await ensureBugLevelEnumValues();
    await prisma.report.update({
      where: { id: req.params.id },
      data: {
        queued:    false,
        status:    'open',
        devNotes:  devNotes || null,
        priority:  priority || 'medium',
        assignees: assigneeIds?.length ? { set: assigneeIds.map(id => ({ id })) } : undefined
      },
    });
    // Raw SQL, not the Prisma-typed field above — bypasses the generated
    // client's enum validation, which won't know about a newly added enum
    // value (like 'insignificant') until `prisma generate` runs again.
    await prisma.$executeRawUnsafe(`UPDATE "Report" SET "bugLevel" = $1::"BugLevel" WHERE id = $2`, bugLevel || null, req.params.id);
    if (category !== undefined) {
      await prisma.$executeRawUnsafe(`UPDATE "Report" SET category = $1 WHERE id = $2`, category || null, req.params.id);
    }
    const [report] = await fetchReports(['r.id = $1'], [req.params.id]);

    notify({
      threadId:      report.discordThreadId,
      reportType:    report.type,
      action:        'accepted',
      bugLevel:      report.bugLevel,
      devNotes:      report.devNotes,
      discordUserId: report.discordUserId,
      assigneeName:  report.assignees?.[0]?.name || null,
      notifyOwner:   report.notifyOwner,
    });

    await log({ reportId: req.params.id, action: 'accepted', detail: `${report.bugLevel||''}${report.assignees?.[0]?.name ? ' → ' + report.assignees[0].name : ''}`, actorName: req.user.name, actorId: req.user.id });
    if (report.assignees?.[0]?.name) await log({ reportId: req.params.id, action: 'assigned', detail: report.assignees[0].name, actorName: req.user.name, actorId: req.user.id });
    if (report.bugLevel) await log({ reportId: req.params.id, action: 'buglevel', detail: report.bugLevel, actorName: req.user.name, actorId: req.user.id });
    if (report.category) await log({ reportId: req.params.id, action: 'category', detail: report.category, actorName: req.user.name, actorId: req.user.id });

    broadcastReport('report.updated', report, req.user);
    res.json(report);
  } catch (err) {
    console.error('[Accept]', err.message);
    res.status(500).json({ error: 'Could not accept report' });
  }
});

// POST /api/reports/:id/archive — takes a report off the active board.
// Archived reports are excluded from Overview/counts on the frontend but
// kept forever (not deleted) and can be unarchived later.
router.post('/:id/archive', auth, requireRole('admin', 'engineer'), async (req, res) => {
  try {
    await ensureArchiveColumns();
    await prisma.$executeRawUnsafe(
      `UPDATE "Report" SET "archived" = true, "archivedAt" = NOW(), "updatedAt" = NOW() WHERE id = $1`,
      req.params.id
    );
    const [report] = await fetchReports(['r.id = $1'], [req.params.id]);
    if (!report) return res.status(404).json({ error: 'Report not found' });
    await log({ reportId: req.params.id, action: 'archived', actorName: req.user.name, actorId: req.user.id });
    broadcastReport('report.updated', report, req.user);
    res.json(report);
  } catch (err) {
    console.error('[Report archive]', err.message);
    res.status(500).json({ error: 'Could not archive report' });
  }
});

// POST /api/reports/:id/unarchive
router.post('/:id/unarchive', auth, requireRole('admin', 'engineer'), async (req, res) => {
  try {
    await ensureArchiveColumns();
    await prisma.$executeRawUnsafe(
      `UPDATE "Report" SET "archived" = false, "archivedAt" = NULL, "updatedAt" = NOW() WHERE id = $1`,
      req.params.id
    );
    const [report] = await fetchReports(['r.id = $1'], [req.params.id]);
    if (!report) return res.status(404).json({ error: 'Report not found' });
    await log({ reportId: req.params.id, action: 'unarchived', actorName: req.user.name, actorId: req.user.id });
    broadcastReport('report.updated', report, req.user);
    res.json(report);
  } catch (err) {
    console.error('[Report unarchive]', err.message);
    res.status(500).json({ error: 'Could not unarchive report' });
  }
});

// DELETE /api/reports/:id
router.delete('/:id', auth, requireRole('admin', 'qa', 'engineer'), async (req, res) => {
  try {
    const [report] = await fetchReports(['r.id = $1'], [req.params.id]);
    await prisma.report.delete({ where: { id: req.params.id } });
    // Remembered so the bot's forum sweep does not log the post again as a missed one.
    if (report?.discordThreadId) {
      await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "DeletedReportThread" ("threadId" TEXT PRIMARY KEY, "deletedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
      await prisma.$executeRawUnsafe(`INSERT INTO "DeletedReportThread" ("threadId") VALUES ($1) ON CONFLICT DO NOTHING`, report.discordThreadId);
    }
    if (report) {
      notify({
        threadId:      report.discordThreadId,
        reportType:    report.type,
        action:        'declined',
        devNotes:      report.devNotes,
        discordUserId: report.discordUserId,
        notifyOwner:   report.notifyOwner,
      });
    }
    broadcastReportDeleted(req.params.id, req.user);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Could not delete report' });
  }
});

// POST /api/reports/publish-all — move in_progress+flagged to reviewing
router.post('/publish-all', auth, requireRole('admin', 'engineer'), async (req, res) => {
  const { target, pingTesters } = req.body || {};
  try {
    await reportNotes.ensureColumns(prisma);
    const flagged = await prisma.$queryRaw`SELECT id, "discordThreadId", "discordUserId", "notifyOwner", "devNotes", "testerNotes", "bugLevel", type FROM "Report" WHERE status = 'in_progress' AND "publishStatus" = 'flagged'`;
    if (!flagged.length) return res.json({ success: true, count: 0 });

    await prisma.$executeRaw`UPDATE "Report" SET status = 'reviewing', "publishStatus" = 'unpublished' WHERE status = 'in_progress' AND "publishStatus" = 'flagged'`;

    for (const r of flagged) {
      await log({ reportId: r.id, action: 'reviewing', actorName: req.user.name, actorId: req.user.id });
      notify({
        threadId:      r.discordThreadId,
        reportType:    r.type,
        action:        'reviewing',
        bugLevel:      r.bugLevel,
        devNotes:      r.devNotes,
        testerNotes:   r.testerNotes,
        discordUserId: r.discordUserId,
        notifyOwner:   r.notifyOwner,
      });
    }
    const updatedReports = flagged.length
      ? await fetchReports([`r.id = ANY($1::text[])`], [flagged.map(r => r.id)])
      : [];
    const patchFixSends = [];
    for (let report of updatedReports) {
      if (await testerQa.afterStatusChange(prisma, report, 'in_progress', req.user.name)) {
        [report] = await fetchReports(['r.id = $1'], [report.id]);
      }
      broadcastReport('report.updated', report, req.user);
      if (target === 'test') patchFixSends.push(sendPatchFixForReport(report));
    }
    // Ping testers once for the whole batch, after every patch-fix notice
    // in it has been sent — not once per card.
    if (target === 'test' && pingTesters && patchFixSends.length) {
      Promise.all(patchFixSends).then(() => notifyTesters());
    }
    alertQaReview(prisma).catch(err => console.error('[PublishAll] QA alert failed:', err.message));

    res.json({ success: true, count: flagged.length });
  } catch (err) {
    console.error('[PublishAll]', err.message);
    res.status(500).json({ error: 'Could not publish reports' });
  }
});

// POST /api/reports/:id/publish-resolved — QA approved
// QA and reviewers need proof of the check: notes, photos or videos (at least one).
// The notes and proof are posted in the report's forum post with who verified it.
router.post('/:id/publish-resolved', auth, requireRole('admin', 'qa', 'reviewer', 'engineer'), acceptProof, async (req, res) => {
  const files = req.files || [];
  const notes = String(req.body?.notes || '').trim().slice(0, 1000);
  if (needsProof(req.user) && !notes && !files.length) {
    removeLocal(files);
    return res.status(400).json({ error: 'Add notes, a photo or a video showing the fix works' });
  }
  try {
    const [before] = await fetchReports(['r.id = $1'], [req.params.id]);
    if (!before) return res.status(404).json({ error: 'Report not found' });
    let proof = [];
    try {
      proof = await storeProof(req.params.id, files);
    } catch (err) {
      console.error('[publish-resolved] Proof upload failed:', err.message);
      return res.status(502).json({ error: 'Could not upload the proof. Try again.' });
    }
    await reportNotes.saveQaNotes(prisma, req.params.id, { text: notes, result: 'passed', by: req.user.name });
    await prisma.$executeRaw`UPDATE "Report" SET status = 'resolved', "publishStatus" = 'published' WHERE id = ${req.params.id}`;
    let [report] = await fetchReports(['r.id = $1'], [req.params.id]);
    if (await testerQa.afterStatusChange(prisma, report, before.status, req.user.name)) {
      [report] = await fetchReports(['r.id = $1'], [req.params.id]);
    }
    notify({
      threadId:      report.discordThreadId,
      reportType:    report.type,
      action:        'resolved',
      bugLevel:      report.bugLevel,
      devNotes:      notes || null,
      discordUserId: report.discordUserId,
      notifyOwner:   report.notifyOwner,
      verifiedBy:    req.user.name,
      proof,
    });
    const detail = [notes && `Notes: ${notes}`, ...proof.map(p => `Proof: ${p.url}`)].filter(Boolean).join('\n');
    await log({ reportId: req.params.id, action: 'resolved', detail, actorName: req.user.name, actorId: req.user.id });
    await log({ reportId: req.params.id, action: 'published', actorName: req.user.name, actorId: req.user.id });
    broadcastReport('report.updated', report, req.user);
    res.json(report);
  } catch (err) {
    res.status(500).json({ error: 'Could not resolve report' });
  } finally {
    removeLocal(files);
  }
});


// POST /api/reports/:id/approve-suggestion
router.post('/:id/approve-suggestion', auth, requireRole('admin', 'qa', 'engineer'), async (req, res) => {
  const { assigneeIds, devNotes } = req.body || {};
  try {
    const report = await prisma.report.update({
      where: { id: req.params.id },
      data: {
        status: 'open',
        queued: false,
        devNotes: devNotes || null,
        assignees: Array.isArray(assigneeIds) ? { set: assigneeIds.map(id => ({ id })) } : undefined,
      },
      include
    });
    notify({
      threadId:      report.discordThreadId,
      reportType:    report.type,
      action:        'accepted',
      devNotes:      report.devNotes,
      discordUserId: report.discordUserId,
      notifyOwner:   report.notifyOwner,
    });
    await log({ reportId: req.params.id, action: 'accepted', actorName: req.user.name, actorId: req.user.id });
    if (Array.isArray(report.assignees) && report.assignees.length) {
      await log({ reportId: req.params.id, action: 'assigned', detail: report.assignees.map(a => a.name).join(', '), actorName: req.user.name, actorId: req.user.id });
    }
    broadcastReport('report.updated', report, req.user);
    res.json(report);
  } catch (err) {
    res.status(500).json({ error: 'Could not approve suggestion' });
  }
});

// POST /api/reports/:id/decline-suggestion
router.post('/:id/decline-suggestion', auth, requireRole('admin', 'qa', 'engineer'), async (req, res) => {
  const { devNotes } = req.body;
  try {
    const report = await prisma.report.update({
      where: { id: req.params.id },
      data: { status: 'resolved', queued: false, devNotes: devNotes || null },
      include
    });
    notify({
      threadId:      report.discordThreadId,
      reportType:    report.type,
      action:        'declined',
      devNotes:      report.devNotes,
      discordUserId: report.discordUserId,
      notifyOwner:   report.notifyOwner,
    });
    await log({ reportId: req.params.id, action: 'declined', detail: devNotes || null, actorName: req.user.name, actorId: req.user.id });
    broadcastReport('report.updated', report, req.user);
    res.json(report);
  } catch (err) {
    res.status(500).json({ error: 'Could not decline suggestion' });
  }
});

// POST /api/reports/:id/implement-suggestion
router.post('/:id/implement-suggestion', auth, requireRole('admin', 'qa', 'engineer'), async (req, res) => {
  try {
    await prisma.$executeRaw`UPDATE "Report" SET status = 'resolved', "publishStatus" = 'published' WHERE id = ${req.params.id}`;
    const [report] = await fetchReports(['r.id = $1'], [req.params.id]);
    notify({
      threadId:      report.discordThreadId,
      reportType:    report.type,
      action:        'resolved',
      devNotes:      report.devNotes,
      discordUserId: report.discordUserId,
      notifyOwner:   report.notifyOwner,
    });
    await log({ reportId: req.params.id, action: 'resolved', detail: 'Implemented', actorName: req.user.name, actorId: req.user.id });
    broadcastReport('report.updated', report, req.user);
    res.json(report);
  } catch (err) {
    res.status(500).json({ error: 'Could not implement suggestion' });
  }
});


// POST /api/reports/sync-stars — bot syncs all suggestion star counts
router.post('/sync-stars', async (req, res) => {
  const secret = req.headers['x-bot-secret'];
  if (!secret || secret !== process.env.BOT_SECRET) return res.status(401).json({ error: 'Unauthorized' });
  const { updates } = req.body; // [{reportId, upvotes}]
  if (!Array.isArray(updates)) return res.status(400).json({ error: 'updates array required' });
  try {
    for (const u of updates) {
      await prisma.report.update({
        where: { id: u.reportId },
        data: { upvotes: parseInt(u.upvotes) || 0 }
      });
    }
    const ids = updates.map(u => u.reportId).filter(Boolean);
    const updatedReports = ids.length ? await fetchReports([`r.id = ANY($1::text[])`], [ids]) : [];
    for (const report of updatedReports) broadcastReport('report.updated', report, null);
    res.json({ success: true, count: updates.length });
  } catch (err) {
    res.status(500).json({ error: 'Could not sync stars' });
  }
});

// PATCH /api/reports/:id/upvotes — sync star count from Discord
router.patch('/:id/upvotes', async (req, res) => {
  const secret = req.headers['x-bot-secret'];
  if (!secret || secret !== process.env.BOT_SECRET) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const { upvotes } = req.body;
    const report = await prisma.report.update({
      where: { id: req.params.id },
      data: { upvotes: parseInt(upvotes) || 0 }
    });
    const [fresh] = await fetchReports(['r.id = $1'], [req.params.id]);
    broadcastReport('report.updated', fresh || report, null);
    res.json({ upvotes: report.upvotes });
  } catch (err) {
    res.status(500).json({ error: 'Could not update upvotes' });
  }
});

// POST /api/reports/:id/upvote
router.post('/:id/upvote', auth, async (req, res) => {
  try {
    const report = await prisma.report.update({ where: { id: req.params.id }, data: { upvotes: { increment: 1 } } });
    const [fresh] = await fetchReports(['r.id = $1'], [req.params.id]);
    broadcastReport('report.updated', fresh || report, req.user);
    res.json({ upvotes: report.upvotes });
  } catch (err) {
    res.status(500).json({ error: 'Could not upvote' });
  }
});

module.exports = router;
