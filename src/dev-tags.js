// dev-tags.js
// Dev-name forum tags (Ricky, Bryan, ...) that testers put on their posts so a
// report says who it is for. The bot reads them off the forum post and sends
// them here; the bug queue filters and sorts by them.
//
// Which names count is the "DevTagName" list, edited from the bug queue. The bot
// reads it every minute and goes over the forum posts again when it has changed.

const FIRST_NAMES = ['Ricky', 'Bryan', 'Vaayu', 'Yose'];
const MAX_NAMES = 50;
const MAX_NAME_LENGTH = 20; // Discord's limit for a forum tag
const MAX_TAGS = 10;
const ready = new WeakSet();

async function ensureColumn(prisma) {
  if (ready.has(prisma)) return;
  await prisma.$executeRawUnsafe(`ALTER TABLE "Report" ADD COLUMN IF NOT EXISTS "devTags" TEXT[] NOT NULL DEFAULT '{}'`);
  ready.add(prisma);
}

function clean(tags) {
  if (!Array.isArray(tags)) return [];
  const names = tags.map(t => String(t || '').trim().slice(0, 40)).filter(Boolean);
  return [...new Set(names)].sort((a, b) => a.localeCompare(b)).slice(0, MAX_TAGS);
}

// items: [{ threadId, devTags }]. Returns the ids of reports whose tags changed.
async function setForThreads(prisma, items) {
  await ensureColumn(prisma);
  const changed = [];
  for (const item of Array.isArray(items) ? items : []) {
    const threadId = String(item?.threadId || '').trim();
    if (!threadId) continue;
    const rows = await prisma.$queryRawUnsafe(
      `UPDATE "Report" SET "devTags" = $1::text[]
       WHERE "discordThreadId" = $2 AND "devTags" IS DISTINCT FROM $1::text[]
       RETURNING id`, clean(item.devTags), threadId);
    changed.push(...rows.map(r => r.id));
  }
  return changed;
}

class DevTagError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const namesReady = new WeakSet();
async function ensureNames(prisma) {
  if (namesReady.has(prisma)) return;
  // Filled once, when the table is made, so a name taken off the list stays off.
  const [{ has }] = await prisma.$queryRawUnsafe(`SELECT to_regclass('"DevTagName"') IS NOT NULL AS has`);
  if (!has) {
    await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "DevTagName" (
      "name" TEXT PRIMARY KEY, "addedBy" TEXT, "addedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
    await prisma.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "DevTagName_lower_idx" ON "DevTagName" (lower("name"))`);
    await prisma.$executeRawUnsafe(`INSERT INTO "DevTagName" ("name") SELECT unnest($1::text[]) ON CONFLICT DO NOTHING`, FIRST_NAMES);
  }
  namesReady.add(prisma);
}

async function listNames(prisma) {
  await ensureNames(prisma);
  const rows = await prisma.$queryRawUnsafe(`SELECT "name" FROM "DevTagName"`);
  return rows.map(r => r.name).sort((a, b) => a.localeCompare(b));
}

async function addName(prisma, value, by = null) {
  const name = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
  if (!name) throw new DevTagError(400, 'Type a name first');
  if (name.length > MAX_NAME_LENGTH) throw new DevTagError(400, `A Discord tag is ${MAX_NAME_LENGTH} characters at most`);
  const names = await listNames(prisma);
  const same = names.find(n => n.toLowerCase() === name.toLowerCase());
  if (same) throw new DevTagError(409, `${same} is already on the list`);
  if (names.length >= MAX_NAMES) throw new DevTagError(400, `The list holds ${MAX_NAMES} names at most`);
  await prisma.$executeRawUnsafe(`INSERT INTO "DevTagName" ("name", "addedBy") VALUES ($1, $2) ON CONFLICT DO NOTHING`, name, by);
  return listNames(prisma);
}

async function removeName(prisma, name) {
  await ensureNames(prisma);
  await prisma.$executeRawUnsafe(`DELETE FROM "DevTagName" WHERE lower("name") = lower($1)`, String(name || '').trim());
  return listNames(prisma);
}

module.exports = { ensureColumn, setForThreads, clean, listNames, addName, removeName, DevTagError };
