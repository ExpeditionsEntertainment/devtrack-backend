// delivery-images.js
// Pictures of the work sent with "Send to Assets", so the Assets board can show them.
//
// The message's link is what's saved on the task, and the files stay on Discord. Discord's own
// file links expire after a day, so a smaller copy of each picture is kept here ("BoardImage",
// kind 'sent', "deliveryId"), and goes to the bucket with the other images (blobs.js).
//
//   straight away   the bot sends a message's pictures right after it's sent to Assets
//   catching up     pending() lists the links nobody has looked at yet (the ones sent before
//                   this existed, and any that failed); the bot opens each message and sends
//                   its pictures, or says the message is gone
//
// "BoardDelivery"."imagesAt" is when a link was dealt with; "imageTries" counts the failures.

const { getPrisma } = require('../assets/db');
const B = require('./board');

const LONGEST = 1000; // pixels, the longest side of a copy
const MAX_PICTURES = 6;
const MAX_BYTES = 6 * 1024 * 1024;
const MAX_TRIES = 4;
const DISCORD_MESSAGE = '^https://([a-z]+\\.)?discord(app)?\\.com/channels/(@me|[0-9]+)/[0-9]+/[0-9]+';
const HOSTS = new Set(['cdn.discordapp.com', 'media.discordapp.net']);

const isPicture = f => /^image\/(png|jpe?g|webp|gif)\b/i.test(f.contentType || '') || (!f.contentType && /\.(png|jpe?g|webp|gif)$/i.test(f.name || ''));

// Where to get a picture: Discord makes the smaller copy itself when asked for a size; the file as it is, if that fails.
function sources(f) {
  let url;
  try { url = new URL(f.url); } catch { return []; }
  if (url.protocol !== 'https:' || !HOSTS.has(url.hostname)) return [];
  const out = [];
  const w = Number(f.width), h = Number(f.height);
  if (w > 0 && h > 0) {
    const k = Math.min(1, LONGEST / Math.max(w, h));
    const small = new URL(url);
    small.hostname = 'media.discordapp.net';
    small.searchParams.set('format', 'webp');
    small.searchParams.set('width', String(Math.max(1, Math.round(w * k))));
    small.searchParams.set('height', String(Math.max(1, Math.round(h * k))));
    out.push({ url: small.href, width: Math.round(w * k), height: Math.round(h * k) });
  }
  if (!(Number(f.size) > MAX_BYTES)) out.push({ url: url.href, width: w || undefined, height: h || undefined });
  return out;
}

async function fetchPicture(f, download) {
  let why = 'not a Discord file';
  for (const s of sources(f)) {
    try {
      const res = await download(s.url, { signal: AbortSignal.timeout(30000) });
      if (!res.ok) { why = `HTTP ${res.status}`; continue; }
      const data = Buffer.from(await res.arrayBuffer());
      if (data.length && data.length <= MAX_BYTES) return { ...s, data };
      why = 'too big';
    } catch (err) { why = err.message; }
  }
  throw new Error(why);
}

const tried = (prisma, id) => prisma.$executeRawUnsafe(`UPDATE "BoardDelivery" SET "imageTries" = "imageTries" + 1 WHERE id = $1`, id);

// A link's pictures. files: [{ name, url, contentType, size, width, height }], as Discord has them now;
// failed: the bot couldn't open the message this time. An empty list means there's nothing to keep.
const busy = new Set();
async function save(id, { files, failed } = {}, prisma = getPrisma(), download = fetch) {
  await B.ensureSchema(prisma);
  if (busy.has(id)) return { saved: 0, busy: true };
  busy.add(id);
  try {
    const [d] = await prisma.$queryRawUnsafe(`SELECT id, "taskId", url, by, "imagesAt" FROM "BoardDelivery" WHERE id = $1`, id);
    if (!d) throw new B.BoardError(404, 'No such link');
    if (d.imagesAt) return { saved: 0, already: true };
    if (failed) { await tried(prisma, id); return { saved: 0 }; }
    if (!Array.isArray(files)) throw new B.BoardError(400, 'files must be a list');
    const pictures = files.filter(f => f && isPicture(f)).slice(0, MAX_PICTURES);
    const got = [];
    for (const f of pictures) {
      try { got.push({ f, ...(await fetchPicture(f, download)) }); } catch (err) { console.error(`[Board] Could not keep ${String(f.name || 'a picture').slice(0, 120)} from Discord:`, err.message); }
    }
    let saved = 0;
    // The link may have been taken off the task while its pictures were downloading.
    const [still] = await prisma.$queryRawUnsafe(`SELECT id FROM "BoardDelivery" WHERE id = $1`, id);
    if (!still) return { saved };
    for (const g of got) {
      try {
        await B.addImage({ issueId: d.taskId, kind: 'sent', deliveryId: id, data: g.data, width: g.width, height: g.height, caption: g.f.name, sourceUrl: d.url, by: d.by }, prisma);
        saved++;
      } catch (err) { console.error('[Board] Could not save a picture from Discord:', err.message); }
    }
    if (pictures.length && !saved) await tried(prisma, id);
    else await prisma.$executeRawUnsafe(`UPDATE "BoardDelivery" SET "imagesAt" = now() WHERE id = $1`, id);
    return { saved };
  } finally {
    busy.delete(id);
  }
}

// Links still to look at, newest first. One just sent is left to the bot's own follow-up for a few minutes,
// and ones that failed come last.
async function pending(prisma = getPrisma(), limit = 25) {
  await B.ensureSchema(prisma);
  return prisma.$queryRawUnsafe(`SELECT id, url FROM "BoardDelivery"
    WHERE "imagesAt" IS NULL AND "imageTries" < $1 AND url ~ $2 AND at < now() - interval '3 minutes'
    ORDER BY "imageTries", at DESC LIMIT ${Math.min(100, Math.max(1, Number(limit) || 25))}`, MAX_TRIES, DISCORD_MESSAGE);
}

module.exports = { save, pending, sources };
