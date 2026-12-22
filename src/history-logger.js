// history-logger.js
// Logs actions to the ReportHistory table

const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

const ACTION_LABELS = {
  queued: 'Report received from Discord',
  accepted: 'Report accepted',
  declined: 'Report declined and removed',
  in_progress: 'Status changed to In Progress',
  reviewing: 'Sent to QA Review',
  on_hold: 'On Hold for QA',
  resolved: 'Marked as Resolved',
  published: 'Marked as Published',
  assigned: 'Assigned to engineer',
  buglevel: 'Bug level set',
  category: 'Category set',
  devnotes: 'Dev notes updated',
  testernotes: 'Tester notes updated',
  qanotes: 'QA review notes',
  flagged: 'Flagged as ready to publish',
  unflagged: 'Unflagged',
  archived: 'Archived',
  unarchived: 'Unarchived',
  credited: 'Credit given',
  teammate_added: 'Teammate added (pay is split)',
  teammate_removed: 'Teammate removed',
  tester_qa_requested: 'Tester asked to confirm the fix',
  tester_fixed: 'Tester confirmed the fix',
  tester_not_fixed: 'Tester says it is not fixed',
  tester_qa_escalated: 'QA check opened up in QA Requests',
  tester_qa_taken: 'QA check taken in QA Requests',
  tester_qa_released: 'QA check handed back to QA Requests',
  tester_qa_switched: 'QA check handed to someone else by staff',
  tester_qa_unreachable: 'QA check withdrawn: the Discord post is gone',
  qa_failed: 'Failed QA, sent back to In Progress',
  ticket_opened: 'Ticket opened',
  ticket_transcript: 'Ticket transcript saved',
  ticket_closed: 'Ticket closed',
  ticket_close_failed: 'Ticket could not be closed automatically',
};

async function log({ reportId, action, detail, actorName, actorId }) {
  if (!reportId) return;
  try {
    await prisma.reportHistory.create({
      data: {
        reportId,
        action: ACTION_LABELS[action] || action,
        detail: detail || null,
        actorName: actorName || 'System',
        actorId: actorId || '',
      }
    });
  } catch (err) {
    // Non-fatal, do not break the request if history logging fails.
    console.error('[History] Failed to log:', err.message);
  }
}

module.exports = { log };
