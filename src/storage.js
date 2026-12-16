// storage.js
// What's taking room, where (the database or the bucket), and clearing out what isn't needed.
// On 2026-11-27 the 500 MB database disk filled up and Postgres stopped. Files now live in the
// bucket (bucket.js; the ones that were in the database are moved by blobs.js), and each kind
// is cleared by a rule. The rules' days are settings (Admin › Storage); 0 keeps them for good.
//
//   Discord images      every image posted in a channel the Assets board reads ("BoardImage",
//                       kind 'msg'), kept so the From Discord list can show them. Gone once the
//                       message has been gone through and no open suggestion shows it, or after
//                       discordImages days anyway. One used as a reference was copied, so it stays.
//   Studio FBX          the FBX "Send to Studio" made ("ModelFile"."studioFbx"), only needed until
//                       the Mac has imported it; a new one is made every time. Gone studioFbx days
//                       after the import finished (or failed).
//   .rbxm               saved from Studio and posted to Discord by the bot ("rbxm"). Gone rbxm days
//                       after it was posted; the copy on Discord is the one people use.
//   Bug report files    screenshots and videos on a bug report (and its thread, and QA proof).
//                       Gone bugFiles days after the bug was resolved or declined. The report
//                       keeps its text; the file's name stays on its Discord post.
//   Planning files      uploaded to a database row; gone when the row is deleted for good.
//
// Kept: receipts, the .blend files, their previews, edited .blends, part textures, card
// images, references and pictures of work sent to Assets. The cleanup runs once a day.

const { getPrisma } = require('./assets/db');
const B = require('./board/board');
const bucket = require('./bucket');
const blobs = require('./blobs');

const DAY = 86400000;
const RULES = {
  discordImages: { label: 'Images from Discord messages', days: 14, max: 365 },
  studioFbx: { label: 'FBX files sent to Studio', days: 7, max: 365 },
  rbxm: { label: '.rbxm files', days: 7, max: 365 },
  bugFiles: { label: 'Files on closed bug reports', days: 90, max: 3650 },
};

const has = async (prisma, table) => (await prisma.$queryRawUnsafe(`SELECT to_regclass($1) IS NOT NULL AS ok`, `"${table}"`))[0].ok;
const num = v => Number(v || 0);

// The rule days as saved, with the defaults for any not set. 0 means keep for good.
async function rules(prisma = getPrisma()) {
  const saved = (await B.getMeta('storageRules', prisma)) || {};
  return Object.fromEntries(Object.entries(RULES).map(([k, r]) => [k, Number.isInteger(saved[k]) ? saved[k] : r.days]));
}

async function setRules(input, prisma = getPrisma()) {
  const now = await rules(prisma);
  for (const [k, r] of Object.entries(RULES)) {
    if (input?.[k] === undefined) continue;
    const n = Number(input[k]);
    if (!Number.isInteger(n) || n < 0 || n > r.max) throw Object.assign(new Error(`${r.label}: a number of days from 0 to ${r.max}`), { status: 400 });
    now[k] = n;
  }
  await B.setMeta('storageRules', now, prisma);
  return now;
}

// A date before which things go, or one far in the past when the rule keeps them for good.
const cutoff = (now, days) => new Date(days > 0 ? now - days * DAY : 0);

// The Discord images that can go: their message has been gone through and nothing open shows
// them, or they're older than the rule's days.
const discordDone = keep => `
  SELECT i.id FROM "BoardImage" i WHERE i.kind = 'msg' AND (
    ${keep ? 'i."createdAt" < $1 OR' : ''}
    EXISTS (
      SELECT 1 FROM "BoardMessage" m, jsonb_array_elements(m.attachments) a
      WHERE a->>'imageId' = i.id AND m."triagedAt" IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM "BoardSuggestion" s WHERE s.status = 'open' AND s."messageIds" ? m.id))
    OR NOT EXISTS (SELECT 1 FROM "BoardMessage" m, jsonb_array_elements(m.attachments) a WHERE a->>'imageId' = i.id))`;
const FBX_DONE = `${blobs.present('studioFbx')} AND "studioStatus" IN ('done', 'failed') AND "studioAt" < $1`;
const RBXM_DONE = `${blobs.present('rbxm')} AND "rbxmPost"->>'state' = 'posted' AND "rbxmAt" < $1`;

// Bug reports closed before the cutoff, with the bucket files on them, their thread and QA proof.
async function closedBugFiles(prisma, before) {
  if (!(await has(prisma, 'Report'))) return { attachments: [], messages: [], reports: [] };
  const closed = `SELECT id FROM "Report" WHERE status IN ('resolved', 'declined') AND "updatedAt" < $1`;
  const attachments = (await prisma.$queryRawUnsafe(`SELECT id, url FROM "Attachment" WHERE "reportId" IN (${closed})`, before))
    .filter(a => bucket.keyFromUrl(a.url));
  const messages = (await has(prisma, 'Message'))
    ? (await prisma.$queryRawUnsafe(`SELECT id, attachments FROM "Message" WHERE "reportId" IN (${closed}) AND cardinality(attachments) > 0`, before))
      .filter(m => m.attachments.some(u => bucket.keyFromUrl(u)))
    : [];
  const reports = (await prisma.$queryRawUnsafe(closed, before)).map(r => r.id);
  return { attachments, messages, reports };
}

// Bucket use by kind, from its list of files (cached for ten minutes: listing is slow-ish).
const KINDS = [
  ['bugFiles', /^(attachments|messages|qa-proof)\//],
  ['planning', /^planning\//],
  ['receipts', /^private\//],
  ['database', /^db\//],
];
let listed = null;
async function bucketUse(now = Date.now(), fresh = false) {
  if (!bucket.isConfigured()) return null;
  if (!fresh && listed && now - listed.at < 10 * 60 * 1000) return listed.use;
  const files = await bucket.list('');
  const use = { total: 0, count: files.length, kinds: {}, files };
  for (const f of files) {
    use.total += f.size;
    const kind = KINDS.find(([, re]) => re.test(f.key))?.[0] || 'other';
    const k = (use.kinds[kind] ||= { bytes: 0, count: 0 });
    k.bytes += f.size; k.count++;
  }
  listed = { at: now, use };
  return use;
}

const sizeOfKeys = (use, keys) => {
  if (!use) return 0;
  const want = new Set(keys);
  return use.files.reduce((n, f) => n + (want.has(f.key) ? f.size : 0), 0);
};

// What's using the room, in bytes, and how much the cleanup would free now.
async function report(prisma = getPrisma(), now = new Date(), { fresh = false } = {}) {
  await B.ensureSchema(prisma);
  const r = await rules(prisma);
  const c = { discord: cutoff(now, r.discordImages), fbx: cutoff(now, r.studioFbx), rbxm: cutoff(now, r.rbxm), bugs: cutoff(now, r.bugFiles) };
  const size = blobs.sizeOf('data');
  const [imgs] = await prisma.$queryRawUnsafe(`SELECT
      COALESCE(SUM(${size}) FILTER (WHERE kind = 'msg'), 0)::bigint AS discord, COUNT(*) FILTER (WHERE kind = 'msg')::int AS "discordCount",
      COALESCE(SUM(${size}) FILTER (WHERE kind <> 'msg'), 0)::bigint AS refs, COUNT(*) FILTER (WHERE kind <> 'msg')::int AS "refsCount",
      COALESCE(SUM(octet_length(data)), 0)::bigint AS indb
    FROM "BoardImage"`);
  const [discordFree] = await prisma.$queryRawUnsafe(`SELECT COALESCE(SUM(${size}), 0)::bigint AS bytes, COUNT(*)::int AS n
    FROM "BoardImage" WHERE id IN (${discordDone(r.discordImages > 0)})`, ...(r.discordImages > 0 ? [c.discord] : []));
  let models = { blend: 0, previews: 0, edited: 0, fbx: 0, rbxm: 0, count: 0, indb: 0 }, fbxFree = { bytes: 0, n: 0 }, rbxmFree = { bytes: 0, n: 0 };
  let textures = { bytes: 0, n: 0, indb: 0 };
  if (await has(prisma, 'ModelFile')) {
    // Older databases may not have every column yet; the Models page adds them on first use.
    await require('./models/store').ensureSchema(prisma);
    const s = blobs.sizeOf;
    [models] = await prisma.$queryRawUnsafe(`SELECT COUNT(*)::int AS count,
        COALESCE(SUM(${s('blend')}), 0)::bigint AS blend,
        COALESCE(SUM(${s('glb')} + ${s('editedGlb')}), 0)::bigint AS previews,
        COALESCE(SUM(${s('editedBlend')}), 0)::bigint AS edited,
        COALESCE(SUM(${s('studioFbx')}), 0)::bigint AS fbx,
        COALESCE(SUM(${s('rbxm')}), 0)::bigint AS rbxm,
        COALESCE(SUM(${blobs.COLUMNS.ModelFile.map(col => `COALESCE(octet_length("${col}"), 0)`).join(' + ')}), 0)::bigint AS indb
      FROM "ModelFile"`);
    if (r.studioFbx > 0) [fbxFree] = await prisma.$queryRawUnsafe(`SELECT COALESCE(SUM(${s('studioFbx')}), 0)::bigint AS bytes, COUNT(*)::int AS n FROM "ModelFile" WHERE ${FBX_DONE}`, c.fbx);
    if (r.rbxm > 0) [rbxmFree] = await prisma.$queryRawUnsafe(`SELECT COALESCE(SUM(${s('rbxm')}), 0)::bigint AS bytes, COUNT(*)::int AS n FROM "ModelFile" WHERE ${RBXM_DONE}`, c.rbxm);
    [textures] = await prisma.$queryRawUnsafe(`SELECT COALESCE(SUM(${size}), 0)::bigint AS bytes, COUNT(*)::int AS n,
      COALESCE(SUM(octet_length(data)), 0)::bigint AS indb FROM "ModelTexture"`);
  }
  const use = await bucketUse(now.getTime(), fresh).catch(err => { console.error('[Storage] Could not list the bucket:', err.message); return null; });
  let bugsFree = { bytes: 0, n: 0 };
  if (r.bugFiles > 0 && use) {
    const old = await closedBugFiles(prisma, c.bugs);
    const keys = [...old.attachments.map(a => bucket.keyFromUrl(a.url)),
      ...old.messages.flatMap(m => m.attachments.map(u => bucket.keyFromUrl(u)).filter(Boolean)),
      ...use.files.filter(f => old.reports.some(id => f.key.startsWith(`qa-proof/${id}/`))).map(f => f.key)];
    bugsFree = { bytes: sizeOfKeys(use, keys), n: keys.length };
  }
  let total = null;
  try { total = num((await prisma.$queryRawUnsafe(`SELECT pg_database_size(current_database())::bigint AS n`))[0].n); } catch { /* not every Postgres lets us ask */ }
  const days = (n, what) => (n > 0 ? `${what} ${n} day${n === 1 ? '' : 's'}` : 'Kept for good (the rule is off).');
  const parts = [
    { key: 'discord', rule: 'discordImages', label: 'Images from Discord messages', bytes: num(imgs.discord), count: imgs.discordCount, freeable: num(discordFree.bytes), freeableCount: discordFree.n,
      keeps: r.discordImages > 0 ? `Cleared once a message has been gone through, or after ${r.discordImages} days. Ones you used as references are kept.`
        : 'Cleared once a message has been gone through. Ones you used as references are kept.' },
    { key: 'bugFiles', rule: 'bugFiles', label: 'Files on bug reports', bytes: use?.kinds.bugFiles?.bytes || 0, count: use?.kinds.bugFiles?.count || 0, freeable: bugsFree.bytes, freeableCount: bugsFree.n,
      keeps: days(r.bugFiles, 'Cleared from a bug once it has been resolved or declined for') },
    { key: 'planning', label: 'Planning files', bytes: use?.kinds.planning?.bytes || 0, count: use?.kinds.planning?.count || 0, freeable: 0,
      keeps: 'Kept while their row is there; cleared when it is deleted for good.' },
    { key: 'blend', label: 'Model files (.blend)', bytes: num(models.blend), count: models.count, freeable: 0, keeps: 'Kept: the files you name the parts in.' },
    { key: 'previews', label: 'Model previews', bytes: num(models.previews), freeable: 0, keeps: 'Kept: what the Models page shows.' },
    { key: 'edited', label: 'Edited .blend files', bytes: num(models.edited), freeable: 0, keeps: 'Kept until you remove them on the Models page.' },
    { key: 'textures', label: 'Textures uploaded for parts', bytes: num(textures.bytes), count: textures.n, freeable: 0, keeps: 'Kept with the model; removed with it.' },
    { key: 'fbx', rule: 'studioFbx', label: 'FBX files sent to Studio', bytes: num(models.fbx), freeable: num(fbxFree.bytes), freeableCount: fbxFree.n,
      keeps: days(r.studioFbx, 'Cleared once Studio has imported them, after') + (r.studioFbx > 0 ? '; a new one is made each time you send.' : '') },
    { key: 'rbxm', rule: 'rbxm', label: '.rbxm files', bytes: num(models.rbxm), freeable: num(rbxmFree.bytes), freeableCount: rbxmFree.n,
      keeps: days(r.rbxm, 'Cleared once the bot has posted them to Discord, after') },
    { key: 'refs', label: 'Card images, references and work sent to Assets', bytes: num(imgs.refs), count: imgs.refsCount, freeable: 0, keeps: 'Kept.' },
    { key: 'receipts', label: 'Receipts', bytes: use?.kinds.receipts?.bytes || 0, count: use?.kinds.receipts?.count || 0, freeable: 0, keeps: 'Kept.' },
  ];
  // Files still inside the database (waiting to be moved, or no bucket set up).
  const inDb = num(imgs.indb) + num(models.indb) + num(textures.indb);
  return {
    total, files: parts.reduce((n, p) => n + p.bytes, 0), other: total == null ? null : Math.max(0, total - inDb), inDatabase: inDb,
    bucket: use ? { configured: true, bytes: use.total, count: use.count } : { configured: bucket.isConfigured() },
    parts, rules: r, ruleInfo: Object.fromEntries(Object.entries(RULES).map(([k, v]) => [k, { label: v.label, max: v.max, default: v.days }])),
    freeable: parts.reduce((n, p) => n + p.freeable, 0), lastCleanup: await B.getMeta('storageCleanup', prisma),
  };
}

// Clears what the rules say can go. Returns what went.
async function cleanup(prisma = getPrisma(), now = new Date(), by = 'daily') {
  await B.ensureSchema(prisma);
  const r = await rules(prisma);
  const before = await report(prisma, now, { fresh: true });
  const gone = await prisma.$queryRawUnsafe(`DELETE FROM "BoardImage" WHERE id IN (${discordDone(r.discordImages > 0)}) RETURNING id`,
    ...(r.discordImages > 0 ? [cutoff(now, r.discordImages)] : []));
  // The messages' files lose their link to an image that's gone, so the list never shows a broken one.
  if (gone.length) {
    await prisma.$executeRawUnsafe(`UPDATE "BoardMessage" m SET attachments = (
        SELECT COALESCE(jsonb_agg(CASE WHEN a->>'imageId' = ANY($1::text[]) THEN a - 'imageId' - 'imageUrl' ELSE a END), '[]'::jsonb)
        FROM jsonb_array_elements(m.attachments) a)
      WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(m.attachments) a WHERE a->>'imageId' = ANY($1::text[]))`, gone.map(g => g.id));
  }
  let fbx = 0, rbxm = 0;
  if (await has(prisma, 'ModelFile')) {
    if (r.studioFbx > 0) fbx = await prisma.$executeRawUnsafe(`UPDATE "ModelFile" SET ${blobs.clear('studioFbx')} WHERE ${FBX_DONE}`, cutoff(now, r.studioFbx));
    if (r.rbxm > 0) rbxm = await prisma.$executeRawUnsafe(`UPDATE "ModelFile" SET ${blobs.clear('rbxm')} WHERE ${RBXM_DONE}`, cutoff(now, r.rbxm));
  }
  // Files on bugs closed long enough ago: the files go from the bucket, and the report stops listing them.
  let bugFiles = 0;
  if (r.bugFiles > 0 && bucket.isConfigured()) {
    try {
      const old = await closedBugFiles(prisma, cutoff(now, r.bugFiles));
      const keys = old.attachments.map(a => bucket.keyFromUrl(a.url));
      for (const m of old.messages) {
        const drop = m.attachments.filter(u => bucket.keyFromUrl(u));
        keys.push(...drop.map(u => bucket.keyFromUrl(u)));
        await prisma.$executeRawUnsafe(`UPDATE "Message" SET attachments = $2::text[] WHERE id = $1`, m.id, m.attachments.filter(u => !drop.includes(u)));
      }
      if (old.attachments.length) await prisma.$executeRawUnsafe(`DELETE FROM "Attachment" WHERE id = ANY($1::text[])`, old.attachments.map(a => a.id));
      for (const id of old.reports) keys.push(...(await bucket.list(`qa-proof/${id}/`)).map(f => f.key));
      bugFiles = await bucket.remove(keys);
    } catch (err) { console.error('[Storage] Clearing bug report files failed:', err.message); }
  }
  // Older versions of pages and whiteboards (see history.js), before the files only they showed.
  let versions = 0;
  try { versions = num(await require('./history').cleanup(prisma, now)); } catch (err) { console.error('[Storage] Thinning the version history failed:', err.message); }
  // Bucket files nothing points at any more (moved database files whose row went; Planning rows deleted for good).
  let swept = { removed: 0, bytes: 0 };
  try {
    const a = await blobs.sweep(prisma, now);
    const b = await require('./planning').sweepFiles(prisma, now);
    swept = { removed: a.removed + b.removed, bytes: a.bytes + b.bytes };
  } catch (err) { console.error('[Storage] Clearing unused files failed:', err.message); }
  const part = k => before.parts.find(p => p.key === k).freeable;
  const freed = part('discord') + part('fbx') + part('rbxm') + part('bugFiles') + swept.bytes;
  // Sign-ins older than half a year (see sessions.js).
  let signIns = 0;
  try { signIns = num(await require('./sessions').cleanup(prisma, now)); } catch (err) { console.error('[Storage] Clearing old sign-ins failed:', err.message); }
  // Access events older than half a year too (see access-log.js).
  let accessEvents = 0;
  try { accessEvents = num(await require('./access-log').cleanup(prisma, now)); } catch (err) { console.error('[Storage] Clearing old access events failed:', err.message); }
  const result = { at: now, by, images: gone.length, fbx: num(fbx), rbxm: num(rbxm), bugFiles, unused: swept.removed, signIns, accessEvents, versions, freed };
  await B.setMeta('storageCleanup', result, prisma);
  listed = null;
  if (freed) console.log(`[Storage] Cleared ${gone.length} Discord image(s), ${result.fbx} Studio FBX(s), ${result.rbxm} .rbxm(s), ${bugFiles} bug file(s), ${swept.removed} unused file(s): ${(freed / 1048576).toFixed(1)} MB`);
  return result;
}

// Once a day: checked every hour, run when the last one is a day old.
let timer = null;
function start(prisma = getPrisma()) {
  if (timer) return;
  blobs.start(prisma);
  require('./whiteboards').startMoving(prisma);
  const tick = async () => {
    try {
      const last = await B.getMeta('storageCleanup', prisma);
      if (!last?.at || Date.now() - new Date(last.at) >= DAY) await cleanup(prisma);
    } catch (err) { console.error('[Storage] Cleanup failed:', err.message); }
  };
  setTimeout(tick, 60 * 1000);
  timer = setInterval(tick, 60 * 60 * 1000);
}

module.exports = { report, cleanup, start, rules, setRules, RULES };
