// report-notes.js
// The three texts on a report, kept apart so none of them wipes out another:
//   devNotes     the developers' own notes
//   testerNotes  what the developers want testers to know before they check the fix
//                (say, that something now works differently). Posted in the report's thread.
//   qaNotes      what was written when the report last passed or failed QA
// Before this, Fail and Verified saved the tester's words over devNotes.

const MAX_TESTER_NOTES = 1000; // has to fit in a Discord message with the rest of it
const MAX_QA_NOTES = 2000;
const ready = new WeakSet();

async function ensureColumns(prisma) {
  if (ready.has(prisma)) return;
  for (const column of ['"testerNotes" TEXT', '"qaNotes" TEXT', '"qaNotesBy" TEXT', '"qaNotesAt" TIMESTAMP(3)', '"qaNotesResult" TEXT']) {
    await prisma.$executeRawUnsafe(`ALTER TABLE "Report" ADD COLUMN IF NOT EXISTS ${column}`);
  }
  ready.add(prisma);
}

const clean = (text, max) => String(text ?? '').trim().slice(0, max) || null;
const same = (a, b) => String(a ?? '').trim() === String(b ?? '').trim();

/**
 * Which notes an edit to a report may change. isDev: engineers, admins and the owner.
 * Returns { error } or { devNotes, testerNotes, qaNotes }, undefined meaning "leave it".
 */
function sortNotes({ isDev, existing, body }) {
  const failing = body.status === 'in_progress' && ['reviewing', 'on_hold'].includes(existing.status);
  let { devNotes, testerNotes, qaNotes } = body;
  if (devNotes !== undefined && same(devNotes, existing.devNotes)) devNotes = undefined;
  if (testerNotes !== undefined) {
    testerNotes = clean(testerNotes, MAX_TESTER_NOTES);
    if (same(testerNotes, existing.testerNotes)) testerNotes = undefined;
  }
  if (!isDev) {
    if (testerNotes !== undefined) return { error: 'Only developers can change the tester notes' };
    // Accepting a report and declining one still take notes from QA and reviewers.
    if (devNotes !== undefined && !existing.queued && body.status !== 'declined') {
      // A dashboard tab from before the notes were split sends what failed as dev notes.
      if (!failing) return { error: 'Only developers can change the dev notes' };
      qaNotes = qaNotes ?? devNotes;
      devNotes = undefined;
    }
  }
  return { devNotes, testerNotes, qaNotes: failing ? clean(qaNotes, MAX_QA_NOTES) : undefined };
}

// result: 'passed' or 'failed'. No text clears the last round's, so an old "what failed" never sits on a pass.
async function saveQaNotes(prisma, reportId, { text, result, by }) {
  await ensureColumns(prisma);
  const notes = clean(text, MAX_QA_NOTES);
  await prisma.$executeRawUnsafe(
    `UPDATE "Report" SET "qaNotes" = $2::text, "qaNotesBy" = $3::text, "qaNotesResult" = $4::text, "qaNotesAt" = CASE WHEN $2::text IS NULL THEN NULL ELSE CURRENT_TIMESTAMP END WHERE id = $1`,
    reportId, notes, notes && (by || null), notes && result);
}

// Posts new tester notes in the report's thread. Whoever has the QA check right now is pinged;
// with nobody checking yet it is posted quietly, and repeated when the report goes to QA review.
async function tellTesters(prisma, report, actorName) {
  if (!report?.discordThreadId || !report.testerNotes) return;
  const pay = require('./tester-pay');
  const check = await pay.pendingCheck(prisma, report.id);
  await require('./discord-notifier').testerNotes({
    threadId: report.discordThreadId,
    notes: report.testerNotes,
    by: actorName || null,
    pingUserId: check ? pay.heldBy(check) || (check.escalatedAt ? null : check.discordUserId) : null,
    escalationChannelId: check?.escalationChannelId || null,
    escalationMessageId: check?.escalationMessageId || null,
  });
}

module.exports = { ensureColumns, sortNotes, saveQaNotes, tellTesters, MAX_TESTER_NOTES };
