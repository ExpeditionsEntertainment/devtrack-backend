const router = require('express').Router();
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const axios = require('axios');
const { PrismaClient } = require('@prisma/client');
const { uploadBuffer, uploadFile } = require('../bucket');
const { maybeAlertQueueBacklog, alertQaReview } = require('../server-alerts');
const { broadcast } = require('../events');
const devTags = require('../dev-tags');
const testerQa = require('../tester-qa');
const testerPay = require('../tester-pay');
const reportTickets = require('../report-tickets');

const prisma = new PrismaClient();
const VALID_STATUSES = ['queued', 'open', 'in_progress', 'reviewing', 'on_hold', 'resolved', 'declined'];
let statusEnumReady = false;

async function ensureStatusEnumValues() {
  if (statusEnumReady) return;
  await prisma.$executeRawUnsafe(`ALTER TYPE "Status" ADD VALUE IF NOT EXISTS 'on_hold'`);
  statusEnumReady = true;
}

let creditColumnsReady = false;
async function ensureCreditColumns() {
  if (creditColumnsReady) return;
  await prisma.$executeRawUnsafe(`ALTER TABLE "Report" ADD COLUMN IF NOT EXISTS "creditedDiscordUserId" TEXT`);
  await prisma.$executeRawUnsafe(`ALTER TABLE "Report" ADD COLUMN IF NOT EXISTS "creditedDiscordUser" TEXT`);
  creditColumnsReady = true;
}

let creditRequestTableReady = false;
async function ensureCreditRequestTable() {
  if (creditRequestTableReady) return;
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "CreditRequest" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "reportId" TEXT NOT NULL REFERENCES "Report"(id) ON DELETE CASCADE,
      "requestedDiscordUserId" TEXT NOT NULL,
      "requestedDiscordUser" TEXT NOT NULL,
      "ownerDiscordUserId" TEXT,
      "threadId" TEXT NOT NULL,
      "promptMessageId" TEXT,
      "status" TEXT NOT NULL DEFAULT 'pending',
      "resolvedByDiscordUserId" TEXT,
      "resolvedByDiscordUser" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "escalatedAt" TIMESTAMP(3),
      "resolvedAt" TIMESTAMP(3)
    )
  `);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "CreditRequest_reportId_idx" ON "CreditRequest"("reportId")`);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "CreditRequest_status_idx" ON "CreditRequest"("status")`);
  creditRequestTableReady = true;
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

const MAX_REMOTE_ATTACHMENT_BYTES = Number(process.env.MAX_REMOTE_ATTACHMENT_BYTES || 125 * 1024 * 1024);

const uploadsDir = path.join(__dirname, '../../uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

function broadcastReport(event, report) {
  if (!report) return;
  broadcast(event, {
    report: {
      assignees: [],
      ...report,
      attachments: report.attachments || [],
    },
    actor: null,
    timestamp: new Date().toISOString(),
  });
  broadcast('activity.changed', { reportId: report.id, timestamp: new Date().toISOString() });
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadsDir),
  filename: (req, file, cb) => {
    const unique = Date.now() + '-' + Math.round(Math.random() * 1e9);
    cb(null, unique + path.extname(file.originalname));
  }
});
const upload = multer({ storage, limits: { fileSize: 50 * 1024 * 1024 } });

function botAuth(req, res, next) {
  const secret = req.headers['x-bot-secret'];
  if (!secret || secret !== process.env.BOT_SECRET) {
    return res.status(401).json({ error: 'Unauthorized bot request' });
  }
  next();
}

// Download a Discord CDN attachment, keep a copy in the bucket, return URLs
async function processAttachment(att) {
  const { url: discordUrl, filename, contentType } = att;
  const reportedSize = Number(att.size || 0);
  const ext = path.extname(filename) || '.bin';
  const key = `attachments/${Date.now()}-${Math.round(Math.random() * 1e9)}${ext}`;
  const type = contentType?.startsWith('image/') ? 'image' : 'video';

  let primaryUrl = null;

  if (reportedSize > MAX_REMOTE_ATTACHMENT_BYTES) {
    console.warn(
      `[Bot] Attachment too large to mirror safely; storing Discord URL only: ${filename} (${reportedSize} bytes)`
    );
    return {
      type,
      url: discordUrl,
      discordUrl,
      filename,
    };
  }

  try {
    // Download from Discord CDN
    const response = await axios.get(discordUrl, {
      responseType: 'arraybuffer',
      timeout: 30000,
      maxContentLength: MAX_REMOTE_ATTACHMENT_BYTES,
      maxBodyLength: MAX_REMOTE_ATTACHMENT_BYTES,
    });
    const contentLength = Number(response.headers['content-length'] || 0);
    if (contentLength > MAX_REMOTE_ATTACHMENT_BYTES) {
      console.warn(
        `[Bot] Attachment content-length exceeded safe mirror limit; storing Discord URL only: ${filename} (${contentLength} bytes)`
      );
      return {
        type,
        url: discordUrl,
        discordUrl,
        filename,
      };
    }
    const buffer = Buffer.from(response.data);

    // Keep a copy in the bucket
    primaryUrl = await uploadBuffer(buffer, key, contentType);

    // Also save locally as fallback
    const localFname = path.basename(key);
    const localPath = path.join(uploadsDir, localFname);
    fs.writeFileSync(localPath, buffer);

    if (!primaryUrl) {
      // No bucket set up: use the local path
      primaryUrl = `/uploads/${localFname}`;
    }
  } catch (err) {
    console.error('[Bot] Failed to process attachment:', filename, err.message);
    // Fall back to Discord CDN URL directly
    primaryUrl = discordUrl;
  }

  return {
    type,
    url: primaryUrl,
    discordUrl,   // always store original Discord URL as backup
    filename,
  };
}

// POST /api/bot/report
router.post('/report', botAuth, upload.array('attachments', 10), async (req, res) => {
  const { type, title, description, tags, discordUser, discordChannel, discordMessageId, priority, attachmentUrls } = req.body;

  if (!type || !title || !description) {
    return res.status(400).json({ error: 'type, title, and description required' });
  }

  console.log('[Bot] Incoming fields:', {
    discordUser: req.body.discordUser,
    discordUserId: req.body.discordUserId,
    discordThreadId: req.body.discordThreadId,
    discordMessageId: req.body.discordMessageId,
  });

  try {
    const parsedTags = tags ? (Array.isArray(tags) ? tags : tags.split(',').map(t => t.trim())) : [];
    const parsedUrls = attachmentUrls ? JSON.parse(attachmentUrls) : [];

    // Process all Discord CDN attachments
    const processedAttachments = [];
    for (const att of parsedUrls) {
      const processed = await processAttachment(att);
      processedAttachments.push(processed);
    }

    // Handle directly uploaded files
    const uploadedAttachments = [];
    for (const f of (req.files || [])) {
      const localPath = path.join(uploadsDir, f.filename);
      const key = `attachments/${f.filename}`;
      const r2Url = await uploadFile(localPath, key, f.mimetype);
      uploadedAttachments.push({
        type: f.mimetype.startsWith('image/') ? 'image' : 'video',
        url: r2Url || `/uploads/${f.filename}`,
        discordUrl: null,
        filename: f.originalname,
      });
    }

    const allAttachments = [...processedAttachments, ...uploadedAttachments];

    const report = await prisma.report.create({
      data: {
        type,
        priority: priority || 'medium',
        title,
        description,
        tags: parsedTags,
        discordUser: discordUser || 'unknown',
        discordUserId: req.body.discordUserId || null,
        discordThreadId: req.body.discordThreadId || null,
        discordChannel: discordChannel || 'unknown',
        discordMessageId: discordMessageId || null,
        queued: true,
        status: 'queued',
        attachments: {
          create: allAttachments.map(a => ({
            type: a.type,
            url: a.url,
            discordUrl: a.discordUrl || null,
            filename: a.filename,
          }))
        }
      },
      include: { attachments: true }
    });

    // Set publishStatus via raw SQL since Prisma client may not have it generated yet
    await prisma.$executeRaw`UPDATE "Report" SET "publishStatus" = 'unpublished' WHERE id = ${report.id}`.catch(()=>{});
    // Dev-name tags on the forum post (sent as JSON in the form).
    if (req.body.devTags && report.discordThreadId) {
      let tagsIn = [];
      try { tagsIn = JSON.parse(req.body.devTags); } catch { tagsIn = String(req.body.devTags).split(','); }
      report.devTags = devTags.clean(tagsIn);
      await devTags.setForThreads(prisma, [{ threadId: report.discordThreadId, devTags: report.devTags }])
        .catch(err => console.error('[Bot] Dev tags not saved:', err.message));
    }

    // Log initial queue entry to history
    const { log } = require('../history-logger');
    await log({ reportId: report.id, action: 'queued', detail: `Submitted by ${discordUser||'unknown'} via Discord`, actorName: discordUser||'Discord', actorId: req.body.discordUserId||'' });
    maybeAlertQueueBacklog(prisma).catch(err => console.error('[Bot] Queue alert failed:', err.message));
    broadcastReport('report.created', report);

    res.status(201).json({ success: true, reportId: report.id });
  } catch (err) {
    if (err.code === 'P2002') return res.status(409).json({ error: 'Already submitted' });
    console.error(err);
    res.status(500).json({ error: 'Could not create report from bot' });
  }
});

// GET /api/bot/dev-tags: the names that count as dev tags, as edited from the bug queue.
router.get('/dev-tags', botAuth, async (req, res) => {
  try {
    res.json({ names: await devTags.listNames(prisma) });
  } catch (err) {
    console.error('[Bot] Dev tag names failed:', err.message);
    res.status(500).json({ error: 'Could not load the dev tags' });
  }
});

// POST /api/bot/dev-tags { items: [{ threadId, devTags }] }
// The bot sends the dev-name tags on forum posts: when a post's tags change,
// and for every post it can see when it starts.
router.post('/dev-tags', botAuth, async (req, res) => {
  const items = Array.isArray(req.body?.items) ? req.body.items.slice(0, 2000) : [];
  try {
    const changed = await devTags.setForThreads(prisma, items);
    for (const id of changed) broadcastReport('report.updated', await testerQa.fetchReport(prisma, id));
    res.json({ success: true, changed: changed.length });
  } catch (err) {
    console.error('[Bot] Dev tags failed:', err.message);
    res.status(500).json({ error: 'Could not save dev tags' });
  }
});

// PATCH /api/bot/report/:id
router.patch('/report/:id', botAuth, async (req, res) => {
  try {
    if (req.body.status !== undefined) {
      const status = String(req.body.status);
      if (!VALID_STATUSES.includes(status)) {
        return res.status(400).json({ error: 'Invalid status' });
      }
      await ensureStatusEnumValues();

      const existing = await prisma.$queryRawUnsafe(
        'SELECT id, status::text AS status FROM "Report" WHERE id = $1 LIMIT 1',
        req.params.id
      );
      if (!existing.length) return res.status(404).json({ error: 'Report not found' });

      const queued = status === 'queued';
      const publishStatus = status === 'resolved' ? 'published' : 'unpublished';

      await prisma.$executeRawUnsafe(
        'UPDATE "Report" SET status = $1::"Status", queued = $2, "publishStatus" = $3, "updatedAt" = NOW() WHERE id = $4',
        status,
        queued,
        publishStatus,
        req.params.id
      );

      const { log } = require('../history-logger');
      const actorName = req.body.actorName || 'Discord';
      const actorId = req.body.actorId || '';
      const detail = req.body.detail || `Moved from ${existing[0].status} to ${status} via Discord /reopen`;
      await log({ reportId: req.params.id, action: status, detail, actorName, actorId });
      if (status === 'reviewing' && existing[0].status !== 'reviewing') {
        alertQaReview(prisma).catch(err => console.error('[Bot PATCH] QA alert failed:', err.message));
      }

      const updated = await prisma.$queryRawUnsafe(
        'SELECT id, status::text AS status, queued, "publishStatus" FROM "Report" WHERE id = $1 LIMIT 1',
        req.params.id
      );
      const fresh = await prisma.$queryRawUnsafe(`
        SELECT r.*,
          COALESCE(json_agg(DISTINCT jsonb_build_object('id', u.id, 'name', u.name, 'email', u.email)) FILTER (WHERE u.id IS NOT NULL), '[]') AS assignees,
          COALESCE(json_agg(DISTINCT jsonb_build_object('id', a.id, 'type', a.type, 'url', a.url, 'filename', a.filename)) FILTER (WHERE a.id IS NOT NULL), '[]') AS attachments
        FROM "Report" r
        LEFT JOIN "_AssignedReports" ar ON ar."A" = r.id
        LEFT JOIN "User" u ON u.id = ar."B"
        LEFT JOIN "Attachment" a ON a."reportId" = r.id
        WHERE r.id = $1
        GROUP BY r.id
      `, req.params.id);
      const changed = fresh[0] && await testerQa.afterStatusChange(prisma, fresh[0], existing[0].status, actorName);
      broadcastReport('report.updated', (changed && await testerQa.fetchReport(prisma, req.params.id)) || fresh[0] || updated[0]);
      return res.json({ success: true, report: updated[0] });
    }

    const data = {};
    if (req.body.notifyOwner !== undefined) data.notifyOwner = req.body.notifyOwner;
    await prisma.report.update({ where: { id: req.params.id }, data });
    res.json({ success: true });
  } catch (err) {
    console.error('[Bot PATCH] Error:', err.message);
    res.status(500).json({ error: 'Could not update report' });
  }
});

// ── tester QA ────────────────────────────────────────────────────────────────

// The bot posted the "ready to check" message; remember it so it can be edited later.
router.post('/qa-check/:id/posted', botAuth, async (req, res) => {
  try {
    await testerPay.ensureTables(prisma);
    await prisma.$executeRawUnsafe(`UPDATE "ReportQaCheck" SET "messageId" = $2 WHERE id = $1`, req.params.id, String(req.body.messageId || ''));
    res.json({ success: true });
  } catch (err) {
    console.error('[QA check posted]', err.message);
    res.status(500).json({ error: 'Could not save' });
  }
});

// The tester pressed Fixed or Not fixed.
router.post('/qa-check/:id/respond', botAuth, async (req, res) => {
  try {
    res.json(await testerQa.applyAnswer(prisma, req.params.id, req.body || {}));
  } catch (err) {
    if (err instanceof testerPay.PayError) return res.status(err.status).json({ error: err.message });
    console.error('[QA check respond]', err.message);
    res.status(500).json({ error: 'Something went wrong. Try again in a moment.' });
  }
});

// QA Requests: checks the reporter has left unanswered for the set time, to be posted there.
router.get('/qa-checks/due-escalation', botAuth, async (req, res) => {
  try {
    res.json(await testerPay.dueForEscalation(prisma));
  } catch (err) {
    console.error('[QA check due]', err.message);
    res.status(500).json({ error: 'Lookup failed' });
  }
});

// /qadelay in Discord: how long a check waits on the reporter before it opens up in QA Requests.
router.get('/qa-escalation', botAuth, async (req, res) => {
  try {
    res.json({ minutes: (await testerPay.getSettings(prisma)).qaEscalateMinutes });
  } catch (err) {
    console.error('[QA escalation]', err.message);
    res.status(500).json({ error: 'Lookup failed' });
  }
});

router.post('/qa-escalation', botAuth, async (req, res) => {
  const minutes = Number(req.body?.minutes);
  if (!Number.isInteger(minutes) || minutes < 0 || minutes > testerPay.MAX_ESCALATE_MINUTES) {
    return res.status(400).json({ error: `Give a whole number of minutes from 0 to ${testerPay.MAX_ESCALATE_MINUTES}.` });
  }
  try {
    const before = (await testerPay.getSettings(prisma)).qaEscalateMinutes;
    const { qaEscalateMinutes } = await testerPay.saveSettings(prisma, { qaEscalateMinutes: minutes });
    console.log(`[QA escalation] ${before} -> ${qaEscalateMinutes} minutes, by ${req.body?.changedBy || 'unknown'}`);
    res.json({ minutes: qaEscalateMinutes, before });
  } catch (err) {
    console.error('[QA escalation]', err.message);
    res.status(500).json({ error: 'Could not save' });
  }
});

router.post('/qa-check/:id/escalated', botAuth, async (req, res) => {
  try {
    const check = await testerPay.markEscalated(prisma, req.params.id, req.body || {});
    if (check) await require('../history-logger').log({ reportId: check.reportId, action: 'tester_qa_escalated', detail: null, actorName: 'System', actorId: '' });
    res.json({ check });
  } catch (err) {
    console.error('[QA check escalated]', err.message);
    res.status(500).json({ error: 'Could not save' });
  }
});

// The bot could not post the check because the report's post is gone.
router.post('/qa-check/:id/unreachable', botAuth, async (req, res) => {
  try {
    const check = await testerPay.cancelUnreachable(prisma, req.params.id);
    if (check) await require('../history-logger').log({ reportId: check.reportId, action: 'tester_qa_unreachable', detail: null, actorName: 'System', actorId: '' });
    res.json({ check });
  } catch (err) {
    console.error('[QA check unreachable]', err.message);
    res.status(500).json({ error: 'Could not save' });
  }
});

// Someone pressed Take this check in QA Requests.
router.post('/qa-check/:id/take', botAuth, async (req, res) => {
  try {
    const check = await testerPay.take(prisma, req.params.id, req.body || {});
    await require('../history-logger').log({ reportId: check.reportId, action: 'tester_qa_taken', detail: check.takenBy || null, actorName: `${check.takenBy || 'Someone'} (QA Requests)`, actorId: '' });
    res.json({ check, takeMinutes: testerPay.TAKE_MINUTES });
  } catch (err) {
    if (err instanceof testerPay.PayError) return res.status(err.status).json({ error: err.message });
    console.error('[QA check take]', err.message);
    res.status(500).json({ error: 'Something went wrong. Try again in a moment.' });
  }
});

// Hands every QA Request back so they can be taken again (see releaseClaims).
router.post('/qa-checks/release-claims', botAuth, async (req, res) => {
  try {
    const result = await testerPay.releaseClaims(prisma, { once: req.body?.once ? String(req.body.once) : undefined });
    for (const check of result.released) {
      await require('../history-logger').log({ reportId: check.reportId, action: 'tester_qa_released', detail: null, actorName: 'DevTrack (QA Requests reset)', actorId: '' });
    }
    res.json(result);
  } catch (err) {
    console.error('[QA claims release]', err.message);
    res.status(500).json({ error: 'Could not release the QA Requests' });
  }
});

// /qaswitch in Discord: staff hand the QA check on the report in this post to
// someone else, or take it off whoever has it. The bot checks who may.
router.post('/qa-check-by-thread/:threadId/switch', botAuth, async (req, res) => {
  try {
    const rows = await prisma.$queryRawUnsafe(
      `SELECT id FROM "Report" WHERE "discordThreadId" = $1 ORDER BY "createdAt" DESC LIMIT 1`, req.params.threadId);
    if (!rows.length) return res.status(404).json({ error: 'No DevTrack report found for this post.' });
    const { discordUserId, discordUserName, actorName } = req.body || {};
    const result = await testerPay.switchHolder(prisma, rows[0].id, { discordUserId, discordUserName });
    await require('../history-logger').log({
      reportId: rows[0].id, action: discordUserId ? 'tester_qa_switched' : 'tester_qa_released',
      detail: discordUserId ? (result.check.takenBy || null) : null, actorName: `${actorName || 'Staff'} (/qaswitch)`, actorId: '',
    });
    // Its QA Requests post, if this makes one, carries the tester notes.
    const [{ testerNotes }] = await prisma.$queryRawUnsafe(`SELECT "testerNotes" FROM "Report" WHERE id = $1`, rows[0].id);
    res.json({ ...result, check: { ...result.check, testerNotes }, takeMinutes: testerPay.TAKE_MINUTES });
  } catch (err) {
    if (err instanceof testerPay.PayError) return res.status(err.status).json({ error: err.message });
    console.error('[QA check switch]', err.message);
    res.status(500).json({ error: 'Something went wrong. Try again in a moment.' });
  }
});

router.get('/qa-check/:id', botAuth, async (req, res) => {
  try {
    const check = await testerPay.getCheck(prisma, req.params.id);
    if (!check) return res.status(404).json({ error: 'That QA check no longer exists.' });
    // With ?discordUserId=, also why that person cannot answer it right now (null if they can).
    const refusal = req.query.discordUserId && check.status === 'pending' ? testerPay.answerRefusal(check, req.query.discordUserId) : null;
    res.json({ check, settings: await testerPay.getSettings(prisma), refusal, takeMinutes: testerPay.TAKE_MINUTES });
  } catch (err) {
    res.status(500).json({ error: 'Something went wrong' });
  }
});

// ── Ticket Tool tickets ──────────────────────────────────────────────────────
// Bug reports filed as tickets. See report-tickets.js.

const ticketRoute = fn => async (req, res) => {
  try {
    res.json(await fn(req));
  } catch (err) {
    if (err instanceof reportTickets.TicketError) return res.status(err.status).json({ error: err.message });
    console.error('[Tickets]', err.message);
    res.status(500).json({ error: 'Something went wrong' });
  }
};

const broadcastTicket = async ticket => {
  const report = ticket && await testerQa.fetchReport(prisma, ticket.reportId).catch(() => null);
  if (report) broadcastReport('report.updated', report);
  return { ticket };
};

router.post('/ticket', botAuth, ticketRoute(async req => broadcastTicket(await reportTickets.register(prisma, req.body || {}))));

router.get('/tickets/pending-close', botAuth, ticketRoute(async req => ({
  tickets: await reportTickets.pendingClose(prisma, { delayMs: req.query.delayMs, statuses: req.query.statuses || undefined }),
})));

router.post('/tickets/transcript', botAuth, ticketRoute(async req => broadcastTicket(await reportTickets.attachTranscript(prisma, req.body || {}))));

router.post('/tickets/:channelId/closed', botAuth, ticketRoute(async req =>
  broadcastTicket(await reportTickets.markClosed(prisma, req.params.channelId, req.body || {}))));

router.post('/tickets/:channelId/close-failed', botAuth, ticketRoute(async req =>
  broadcastTicket(await reportTickets.closeFailed(prisma, req.params.channelId, req.body?.error))));

// ── forum sync ───────────────────────────────────────────────────────────────
// The bot sweeps the report forums every few minutes (forum-sync.js) so posts
// stay in step without anyone running /syncreport.

let threadDeletedReady = false;
async function ensureThreadDeleted() {
  if (threadDeletedReady) return;
  await prisma.$executeRawUnsafe(`ALTER TABLE "Report" ADD COLUMN IF NOT EXISTS "discordThreadDeletedAt" TIMESTAMP(3)`);
  threadDeletedReady = true;
}

// POST /api/bot/thread-sync { threads: [{ threadId, title }] }
// For each post: its report, and the newest Discord message logged on it, so
// the bot can log what it missed. skip lists posts with no report that must
// stay that way: made while reports were paused, or whose report was deleted.
// A post renamed in Discord renames its report.
router.post('/thread-sync', botAuth, async (req, res) => {
  const threads = (Array.isArray(req.body?.threads) ? req.body.threads : []).slice(0, 2000)
    .filter(t => t && t.threadId).map(t => ({ threadId: String(t.threadId), title: String(t.title || '').trim().slice(0, 300) }));
  try {
    await require('./messages').ensureDiscordId();
    await ensureReportPauseTables();
    const ids = threads.map(t => t.threadId);
    const rows = ids.length ? await prisma.$queryRawUnsafe(`
      SELECT DISTINCT ON (r."discordThreadId") r.id, r."discordThreadId" AS "threadId", r.title,
        (SELECT m."discordMessageId" FROM "Message" m WHERE m."reportId" = r.id AND m."discordMessageId" ~ '^[0-9]+$'
          ORDER BY m."discordMessageId"::numeric DESC LIMIT 1) AS "lastMessageId"
      FROM "Report" r WHERE r."discordThreadId" = ANY($1::text[])
      ORDER BY r."discordThreadId", r."createdAt" DESC`, ids) : [];
    await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "DeletedReportThread" ("threadId" TEXT PRIMARY KEY, "deletedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
    const skip = ids.length ? await prisma.$queryRawUnsafe(`
      SELECT "threadId" FROM "PausedReportAttempt" WHERE "threadId" = ANY($1::text[])
      UNION SELECT "threadId" FROM "DeletedReportThread" WHERE "threadId" = ANY($1::text[])`, ids) : [];

    const reports = {};
    const { log } = require('../history-logger');
    for (const r of rows) {
      reports[r.threadId] = { reportId: r.id, lastMessageId: r.lastMessageId || null };
      const title = threads.find(t => t.threadId === r.threadId)?.title;
      if (title && title !== r.title) {
        await prisma.$executeRawUnsafe(`UPDATE "Report" SET title = $2, "updatedAt" = NOW() WHERE id = $1`, r.id, title);
        await log({ reportId: r.id, action: 'Renamed in Discord', detail: `${r.title} → ${title}`, actorName: 'Discord', actorId: '' });
        broadcastReport('report.updated', await testerQa.fetchReport(prisma, r.id));
      }
    }
    res.json({ reports, skip: skip.map(p => p.threadId) });
  } catch (err) {
    console.error('[Thread sync]', err.message);
    res.status(500).json({ error: 'Sync failed' });
  }
});

// POST /api/bot/report-description { threadId, description }
// The opening message of a post was edited.
router.post('/report-description', botAuth, async (req, res) => {
  const { threadId, description } = req.body || {};
  const text = String(description || '').trim();
  if (!threadId || !text) return res.status(400).json({ error: 'threadId and description are required' });
  try {
    const rows = await prisma.$queryRawUnsafe(`SELECT id, description FROM "Report" WHERE "discordThreadId" = $1`, String(threadId));
    for (const r of rows) {
      if (r.description === text) continue;
      await prisma.$executeRawUnsafe(`UPDATE "Report" SET description = $2, "updatedAt" = NOW() WHERE id = $1`, r.id, text);
      await require('../history-logger').log({ reportId: r.id, action: 'Description edited in Discord', detail: `Previous:\n${r.description}`, actorName: 'Discord', actorId: '' });
      broadcastReport('report.updated', await testerQa.fetchReport(prisma, r.id));
    }
    res.json({ success: true, changed: rows.length });
  } catch (err) {
    console.error('[Report description]', err.message);
    res.status(500).json({ error: 'Could not save' });
  }
});

// POST /api/bot/thread-deleted { threadId }
// The report's forum post was deleted in Discord. The report stays as it is;
// a QA check waiting in the post is withdrawn, since nobody can answer it
// there, and the bot is told so it can take it off QA Requests.
router.post('/thread-deleted', botAuth, async (req, res) => {
  const threadId = String(req.body?.threadId || '');
  if (!threadId) return res.status(400).json({ error: 'threadId is required' });
  try {
    await ensureThreadDeleted();
    await testerPay.ensureTables(prisma);
    const rows = await prisma.$queryRawUnsafe(`SELECT id FROM "Report" WHERE "discordThreadId" = $1 AND "discordThreadDeletedAt" IS NULL`, threadId);
    const checks = [];
    const { log } = require('../history-logger');
    for (const { id } of rows) {
      await prisma.$executeRawUnsafe(`UPDATE "Report" SET "discordThreadDeletedAt" = NOW() WHERE id = $1`, id);
      await log({ reportId: id, action: 'Discord post deleted', detail: null, actorName: 'Discord', actorId: '' });
      const pending = await testerPay.pendingCheck(prisma, id);
      if (pending) {
        checks.push(await testerPay.cancelUnreachable(prisma, pending.id));
        await log({ reportId: id, action: 'tester_qa_unreachable', detail: null, actorName: 'System', actorId: '' });
      }
      // Recorded already; a failed refresh must not lose the checks the bot has to withdraw.
      try { broadcastReport('report.updated', await testerQa.fetchReport(prisma, id)); } catch (err) { console.error('[Thread deleted] refresh', id, err.message); }
    }
    res.json({ reports: rows.map(r => r.id), checks });
  } catch (err) {
    console.error('[Thread deleted]', err.message);
    res.status(500).json({ error: 'Could not save' });
  }
});

// GET /api/bot/report-by-thread/:threadId
router.get('/report-by-thread/:threadId', botAuth, async (req, res) => {
  try {
    await ensureCreditColumns();
    const reports = await prisma.$queryRawUnsafe(
      `SELECT id, title, type::text AS type, status::text AS status, queued,
              "discordUserId", "discordUser", "creditedDiscordUserId", "creditedDiscordUser"
       FROM "Report" WHERE "discordThreadId" = $1 ORDER BY "createdAt" DESC LIMIT 1`,
      req.params.threadId
    );
    if (!reports.length) return res.status(404).json({ error: 'Not found' });
    const report = reports[0];
    res.json({ reportId: report.id, report });
  } catch (err) {
    res.status(500).json({ error: 'Lookup failed' });
  }
});

// GET /api/bot/report-by-message/:messageId
router.get('/report-by-message/:messageId', botAuth, async (req, res) => {
  try {
    const reports = await prisma.$queryRawUnsafe(
      'SELECT id, title, type::text AS type, status::text AS status, queued FROM "Report" WHERE "discordMessageId" = $1 LIMIT 1',
      req.params.messageId
    );
    if (!reports.length) return res.status(404).json({ error: 'Not found' });
    const report = reports[0];
    res.json({ reportId: report.id, report });
  } catch (err) {
    res.status(500).json({ error: 'Lookup failed' });
  }
});

// GET /api/bot/reports — bot fetches all reports for leaderboard
router.get('/reports', botAuth, async (req, res) => {
  try {
    await ensureCreditColumns();
    const reports = await prisma.$queryRaw`
      SELECT id, type::text, "bugLevel"::text, status::text,
             "discordUser", "discordUserId", "creditedDiscordUserId", "creditedDiscordUser",
             queued, "createdAt"
      FROM "Report"
      WHERE queued = false
      ORDER BY "createdAt" DESC
    `;
    res.json(reports);
  } catch (err) {
    console.error('[Bot GET /reports]', err.message);
    res.status(500).json({ error: 'Could not fetch reports' });
  }
});

// ── teams (/team in Discord) ─────────────────────────────────────────────────
// The reporter adds the people who helped find a bug; its pay is split
// between them. The bot checks who may change a team; so does this, unless
// the bot says a server admin did it.

const teamRoute = fn => async (req, res) => {
  try {
    res.json(await fn(req));
  } catch (err) {
    if (err instanceof testerPay.PayError) return res.status(err.status).json({ error: err.message });
    console.error('[Team]', err.message);
    res.status(500).json({ error: 'Something went wrong. Try again in a moment.' });
  }
};

async function assertTeamOwner(req) {
  if (req.body?.asAdmin) return;
  const rows = await prisma.$queryRawUnsafe(`SELECT "discordUserId" FROM "Report" WHERE id = $1`, req.params.id);
  if (!rows.length) throw new testerPay.PayError(404, 'No DevTrack report found for this post.');
  if (String(req.body?.actorDiscordUserId || '') !== rows[0].discordUserId) {
    throw new testerPay.PayError(403, 'Only the person who posted this report can change its team.');
  }
}

router.get('/report/:id/team', botAuth, teamRoute(async req => ({ team: await testerPay.listTeam(prisma, req.params.id) })));

router.post('/report/:id/team', botAuth, teamRoute(async req => {
  await assertTeamOwner(req);
  const { discordUserId, discordUser, actorDiscordUser } = req.body || {};
  const team = await testerPay.addTeammate(prisma, req.params.id, { discordUserId, discordUser, addedBy: actorDiscordUser });
  await require('../history-logger').log({ reportId: req.params.id, action: 'teammate_added', detail: discordUser || discordUserId, actorName: actorDiscordUser || 'Discord', actorId: '' });
  broadcastReport('report.updated', await testerQa.fetchReport(prisma, req.params.id));
  return { team };
}));

router.post('/report/:id/team/remove', botAuth, teamRoute(async req => {
  await assertTeamOwner(req);
  const { discordUserId, discordUser, actorDiscordUser } = req.body || {};
  const team = await testerPay.removeTeammate(prisma, req.params.id, discordUserId);
  await require('../history-logger').log({ reportId: req.params.id, action: 'teammate_removed', detail: discordUser || discordUserId, actorName: actorDiscordUser || 'Discord', actorId: '' });
  broadcastReport('report.updated', await testerQa.fetchReport(prisma, req.params.id));
  return { team };
}));

// /leaderboard in Discord: one tester's own numbers.
router.get('/tester-stats/:discordUserId', botAuth, teamRoute(async req => testerPay.testerStats(prisma, req.params.discordUserId)));

// POST /api/bot/report/:id/credit — the report owner attaches another
// Discord user as a co-finder, so that person's leaderboard count also
// reflects this bug. Overwrites any previously credited user.
router.post('/report/:id/credit', botAuth, async (req, res) => {
  const { creditedDiscordUserId, creditedDiscordUser, actorDiscordUserId, actorDiscordUser } = req.body;
  if (!creditedDiscordUserId || !creditedDiscordUser) {
    return res.status(400).json({ error: 'creditedDiscordUserId and creditedDiscordUser are required' });
  }
  try {
    await ensureCreditColumns();
    const rows = await prisma.$queryRawUnsafe(`SELECT id, "discordUserId" FROM "Report" WHERE id = $1`, req.params.id);
    if (!rows.length) return res.status(404).json({ error: 'Report not found' });

    await prisma.$executeRawUnsafe(
      `UPDATE "Report" SET "creditedDiscordUserId" = $1, "creditedDiscordUser" = $2, "updatedAt" = NOW() WHERE id = $3`,
      creditedDiscordUserId, creditedDiscordUser, req.params.id
    );

    const { log } = require('../history-logger');
    await log({
      reportId: req.params.id,
      action: 'credited',
      detail: `${creditedDiscordUser} credited for finding this bug`,
      actorName: actorDiscordUser || 'Discord',
      actorId: actorDiscordUserId || '',
    });

    const fresh = await prisma.$queryRawUnsafe(`
      SELECT r.*,
        COALESCE(json_agg(DISTINCT jsonb_build_object('id', u.id, 'name', u.name, 'email', u.email)) FILTER (WHERE u.id IS NOT NULL), '[]') AS assignees,
        COALESCE(json_agg(DISTINCT jsonb_build_object('id', a.id, 'type', a.type, 'url', a.url, 'filename', a.filename)) FILTER (WHERE a.id IS NOT NULL), '[]') AS attachments
      FROM "Report" r
      LEFT JOIN "_AssignedReports" ar ON ar."A" = r.id
      LEFT JOIN "User" u ON u.id = ar."B"
      LEFT JOIN "Attachment" a ON a."reportId" = r.id
      WHERE r.id = $1
      GROUP BY r.id
    `, req.params.id);
    broadcastReport('report.updated', fresh[0]);
    res.json({ success: true, report: fresh[0] });
  } catch (err) {
    console.error('[Bot POST /report/:id/credit]', err.message);
    res.status(500).json({ error: 'Could not credit report' });
  }
});

// POST /api/bot/credit-request — creates a pending credit request
router.post('/credit-request', botAuth, async (req, res) => {
  const { reportId, requestedDiscordUserId, requestedDiscordUser, ownerDiscordUserId, threadId } = req.body;
  if (!reportId || !requestedDiscordUserId || !requestedDiscordUser || !threadId) {
    return res.status(400).json({ error: 'reportId, requestedDiscordUserId, requestedDiscordUser, and threadId are required' });
  }
  try {
    await ensureCreditRequestTable();
    const id = require('crypto').randomUUID();
    await prisma.$executeRawUnsafe(`
      INSERT INTO "CreditRequest" ("id", "reportId", "requestedDiscordUserId", "requestedDiscordUser", "ownerDiscordUserId", "threadId")
      VALUES ($1,$2,$3,$4,$5,$6)
    `, id, reportId, requestedDiscordUserId, requestedDiscordUser, ownerDiscordUserId || null, threadId);
    const rows = await prisma.$queryRawUnsafe(`SELECT * FROM "CreditRequest" WHERE id = $1`, id);
    res.status(201).json(rows[0]);
  } catch (err) {
    console.error('[Bot POST /credit-request]', err.message);
    res.status(500).json({ error: 'Could not create credit request' });
  }
});

// GET /api/bot/credit-request/existing — check for an already-pending/
// escalated request from this user on this report, to avoid duplicates
router.get('/credit-request/existing', botAuth, async (req, res) => {
  const { reportId, requestedDiscordUserId } = req.query;
  if (!reportId || !requestedDiscordUserId) {
    return res.status(400).json({ error: 'reportId and requestedDiscordUserId are required' });
  }
  try {
    await ensureCreditRequestTable();
    const rows = await prisma.$queryRawUnsafe(
      `SELECT * FROM "CreditRequest" WHERE "reportId" = $1 AND "requestedDiscordUserId" = $2 AND status IN ('pending','escalated') ORDER BY "createdAt" DESC LIMIT 1`,
      reportId, requestedDiscordUserId
    );
    res.json(rows[0] || null);
  } catch (err) {
    console.error('[Bot GET /credit-request/existing]', err.message);
    res.status(500).json({ error: 'Lookup failed' });
  }
});

// GET /api/bot/credit-request/:id
router.get('/credit-request/:id', botAuth, async (req, res) => {
  try {
    await ensureCreditRequestTable();
    const rows = await prisma.$queryRawUnsafe(`SELECT * FROM "CreditRequest" WHERE id = $1`, req.params.id);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  } catch (err) {
    console.error('[Bot GET /credit-request/:id]', err.message);
    res.status(500).json({ error: 'Lookup failed' });
  }
});

// PATCH /api/bot/credit-request/:id — currently only used to record the
// posted prompt message's id so later steps can reference/edit it
router.patch('/credit-request/:id', botAuth, async (req, res) => {
  const { promptMessageId } = req.body;
  try {
    await ensureCreditRequestTable();
    if (promptMessageId !== undefined) {
      await prisma.$executeRawUnsafe(`UPDATE "CreditRequest" SET "promptMessageId" = $1 WHERE id = $2`, promptMessageId, req.params.id);
    }
    const rows = await prisma.$queryRawUnsafe(`SELECT * FROM "CreditRequest" WHERE id = $1`, req.params.id);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  } catch (err) {
    console.error('[Bot PATCH /credit-request/:id]', err.message);
    res.status(500).json({ error: 'Could not update credit request' });
  }
});

// POST /api/bot/credit-request/:id/approve — marks the request approved
// and applies credit to the linked report in one step
router.post('/credit-request/:id/approve', botAuth, async (req, res) => {
  const { resolvedByDiscordUserId, resolvedByDiscordUser } = req.body;
  try {
    await ensureCreditRequestTable();
    await ensureCreditColumns();
    const rows = await prisma.$queryRawUnsafe(`SELECT * FROM "CreditRequest" WHERE id = $1`, req.params.id);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    const request = rows[0];
    if (request.status === 'approved' || request.status === 'denied') {
      return res.status(409).json({ error: `Request already ${request.status}`, request });
    }

    await prisma.$executeRawUnsafe(
      `UPDATE "CreditRequest" SET status = 'approved', "resolvedByDiscordUserId" = $1, "resolvedByDiscordUser" = $2, "resolvedAt" = NOW() WHERE id = $3`,
      resolvedByDiscordUserId || null, resolvedByDiscordUser || null, req.params.id
    );
    await prisma.$executeRawUnsafe(
      `UPDATE "Report" SET "creditedDiscordUserId" = $1, "creditedDiscordUser" = $2, "updatedAt" = NOW() WHERE id = $3`,
      request.requestedDiscordUserId, request.requestedDiscordUser, request.reportId
    );

    const { log } = require('../history-logger');
    await log({
      reportId: request.reportId,
      action: 'credited',
      detail: `${request.requestedDiscordUser} credited for finding this bug (approved by ${resolvedByDiscordUser || 'unknown'})`,
      actorName: resolvedByDiscordUser || 'Discord',
      actorId: resolvedByDiscordUserId || '',
    });

    const fresh = await prisma.$queryRawUnsafe(`
      SELECT r.*,
        COALESCE(json_agg(DISTINCT jsonb_build_object('id', u.id, 'name', u.name, 'email', u.email)) FILTER (WHERE u.id IS NOT NULL), '[]') AS assignees,
        COALESCE(json_agg(DISTINCT jsonb_build_object('id', a.id, 'type', a.type, 'url', a.url, 'filename', a.filename)) FILTER (WHERE a.id IS NOT NULL), '[]') AS attachments
      FROM "Report" r
      LEFT JOIN "_AssignedReports" ar ON ar."A" = r.id
      LEFT JOIN "User" u ON u.id = ar."B"
      LEFT JOIN "Attachment" a ON a."reportId" = r.id
      WHERE r.id = $1
      GROUP BY r.id
    `, request.reportId);
    broadcastReport('report.updated', fresh[0]);

    const updated = await prisma.$queryRawUnsafe(`SELECT * FROM "CreditRequest" WHERE id = $1`, req.params.id);
    res.json({ success: true, request: updated[0] });
  } catch (err) {
    console.error('[Bot POST /credit-request/:id/approve]', err.message);
    res.status(500).json({ error: 'Could not approve credit request' });
  }
});

// POST /api/bot/credit-request/:id/deny
router.post('/credit-request/:id/deny', botAuth, async (req, res) => {
  const { resolvedByDiscordUserId, resolvedByDiscordUser } = req.body;
  try {
    await ensureCreditRequestTable();
    const rows = await prisma.$queryRawUnsafe(`SELECT * FROM "CreditRequest" WHERE id = $1`, req.params.id);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    const request = rows[0];
    if (request.status === 'approved' || request.status === 'denied') {
      return res.status(409).json({ error: `Request already ${request.status}`, request });
    }
    await prisma.$executeRawUnsafe(
      `UPDATE "CreditRequest" SET status = 'denied', "resolvedByDiscordUserId" = $1, "resolvedByDiscordUser" = $2, "resolvedAt" = NOW() WHERE id = $3`,
      resolvedByDiscordUserId || null, resolvedByDiscordUser || null, req.params.id
    );
    const updated = await prisma.$queryRawUnsafe(`SELECT * FROM "CreditRequest" WHERE id = $1`, req.params.id);
    res.json({ success: true, request: updated[0] });
  } catch (err) {
    console.error('[Bot POST /credit-request/:id/deny]', err.message);
    res.status(500).json({ error: 'Could not deny credit request' });
  }
});

// POST /api/bot/credit-requests/escalate-stale — atomically flips any
// still-pending request older than 12h to 'escalated' and returns them,
// so the bot can ping Senior Testers exactly once per request.
router.post('/credit-requests/escalate-stale', botAuth, async (req, res) => {
  try {
    await ensureCreditRequestTable();
    const rows = await prisma.$queryRawUnsafe(`
      UPDATE "CreditRequest"
      SET status = 'escalated', "escalatedAt" = NOW()
      WHERE status = 'pending' AND "createdAt" < NOW() - INTERVAL '12 hours'
      RETURNING *
    `);
    res.json(rows);
  } catch (err) {
    console.error('[Bot POST /credit-requests/escalate-stale]', err.message);
    res.status(500).json({ error: 'Could not escalate credit requests' });
  }
});

// GET /api/bot/report-pause-status — bot syncs this once on startup, and
// receives live updates via the /reports-pause-state webhook after that
router.get('/report-pause-status', botAuth, async (req, res) => {
  try {
    await ensureReportPauseTables();
    const rows = await prisma.$queryRawUnsafe(`SELECT paused FROM "ReportPauseState" WHERE id = 'singleton'`);
    res.json({ paused: rows[0]?.paused || false });
  } catch (err) {
    console.error('[Bot GET /report-pause-status]', err.message);
    res.status(500).json({ error: 'Could not fetch pause status' });
  }
});

// POST /api/bot/report-pause/attempt — bot registers a thread that tried to
// report while paused, so it can be pinged once reports resume
router.post('/report-pause/attempt', botAuth, async (req, res) => {
  const { threadId, channelId, discordUserId, discordUser, title } = req.body;
  if (!threadId) return res.status(400).json({ error: 'threadId is required' });
  try {
    await ensureReportPauseTables();
    const id = require('crypto').randomUUID();
    await prisma.$executeRawUnsafe(
      `INSERT INTO "PausedReportAttempt" ("id","threadId","channelId","discordUserId","discordUser","title") VALUES ($1,$2,$3,$4,$5,$6)`,
      id, threadId, channelId || null, discordUserId || null, discordUser || null, title || null
    );
    res.status(201).json({ success: true, id });
  } catch (err) {
    console.error('[Bot POST /report-pause/attempt]', err.message);
    res.status(500).json({ error: 'Could not register paused attempt' });
  }
});

// GET /api/bot/report-pause/pending — un-pinged attempts, for the resume sweep
router.get('/report-pause/pending', botAuth, async (req, res) => {
  try {
    await ensureReportPauseTables();
    const rows = await prisma.$queryRawUnsafe(`SELECT * FROM "PausedReportAttempt" WHERE pinged = false ORDER BY "createdAt" ASC`);
    res.json(rows);
  } catch (err) {
    console.error('[Bot GET /report-pause/pending]', err.message);
    res.status(500).json({ error: 'Could not fetch pending attempts' });
  }
});

// POST /api/bot/report-pause/pending/:id/mark-pinged
router.post('/report-pause/pending/:id/mark-pinged', botAuth, async (req, res) => {
  try {
    await ensureReportPauseTables();
    await prisma.$executeRawUnsafe(`UPDATE "PausedReportAttempt" SET pinged = true, "pingedAt" = NOW() WHERE id = $1`, req.params.id);
    res.json({ success: true });
  } catch (err) {
    console.error('[Bot POST /report-pause/pending/:id/mark-pinged]', err.message);
    res.status(500).json({ error: 'Could not mark attempt pinged' });
  }
});

module.exports = router;
