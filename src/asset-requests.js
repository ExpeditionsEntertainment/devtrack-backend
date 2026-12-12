// asset-requests.js
// Asking for an asset from Planning. A planner right-clicks words or a picture on a page (or types
// /asset request); it lands in the Asset requests tab of the Assets board, oldest first.
//
// A request keeps, as they were when it was sent:
//   title, details   what is needed
//   images           pictures of it ("BoardImage" rows with the request's id as issueId), or links to
//                    ones that couldn't be copied. Without any, the details have to say it all (noImage).
//   context          where it came from: the teamspace, every page above it with its properties when
//                    it's a database row (Rarity, Stage...), and the headings it sits under
// and points at the update and the Assets card it's for, worked out from the page and changeable
// before it's sent.
//
// On the board a request is taken on (onto a task that's there, a new task on a card, or a new card,
// with its pictures and words copied over), or turned down with a reason; either can be undone.

const { getPrisma, newId } = require('./assets/db');
const P = require('./planning');
const B = require('./board/board');

const LIMITS = { title: 80, details: 4000, least: 20, images: 4, reply: 500 };
const IMAGE = /^data:image\/(?:png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/;

class AssetRequestError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const ready = new WeakSet();
async function ensureSchema(prisma = getPrisma()) {
  if (ready.has(prisma)) return;
  await B.ensureSchema(prisma);
  await P.ensureSchema(prisma);
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "AssetRequest" (
    "id" TEXT PRIMARY KEY, "title" TEXT NOT NULL, "details" TEXT NOT NULL DEFAULT '', "noImage" BOOLEAN NOT NULL DEFAULT false,
    "links" JSONB NOT NULL DEFAULT '[]'::jsonb, "context" JSONB NOT NULL DEFAULT '{}'::jsonb,
    "spaceId" TEXT, "pageId" TEXT, "blockId" TEXT, "updateId" TEXT, "cardRef" TEXT, "userId" TEXT, "userName" TEXT,
    "status" TEXT NOT NULL DEFAULT 'new', "reply" TEXT, "resultRef" TEXT, "handledBy" TEXT, "handledAt" TIMESTAMP,
    "createdAt" TIMESTAMP NOT NULL DEFAULT now())`);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "AssetRequest_status" ON "AssetRequest" ("status", "createdAt")`);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "AssetRequest_page" ON "AssetRequest" ("pageId")`);
  ready.add(prisma);
}

const json = v => (typeof v === 'string' ? JSON.parse(v) : v);

// ── working out what it's for ──

const words = s => String(s || '').toLowerCase().match(/[\p{L}\p{N}.]+/gu)?.map(w => w.replace(/^\.+|\.+$/g, '')).filter(Boolean) || [];
const plain = s => words(s).join(' ');

const blockText = b => (Array.isArray(b?.content) ? b.content : [])
  .map(c => c?.text ?? c?.props?.name ?? c?.props?.title ?? (Array.isArray(c?.content) ? c.content.map(x => x?.text || '').join('') : '')).join('').trim();

/**
 * The headings (and the toggles or list items) a block sits under, outermost first, and the block
 * itself. Found by its id; or, as a page not written in the editor has none saved, by its place: at
 * "2.0" is the first block inside the third. null when it isn't there.
 */
function sectionOf(doc, blockId, at) {
  const path = /^\d+(\.\d+)*$/.test(at || '') ? at : null;
  const walk = (list, above, where) => {
    let heads = [];
    for (const [i, b] of (Array.isArray(list) ? list : []).entries()) {
      const place = where + i;
      const level = b?.type === 'heading' ? Number(b.props?.level) || 1 : null;
      if (level) heads = heads.filter(h => h.level < level);
      const here = [...above, ...heads.map(h => h.text)];
      if (b?.id ? b.id === blockId : place === path) return { block: b, section: here.filter(Boolean) };
      const inside = walk(b?.children, [...here, blockText(b).slice(0, 120)], `${place}.`);
      if (inside) return inside;
      if (level) heads.push({ level, text: blockText(b).slice(0, 120) });
    }
    return null;
  };
  return blockId || path ? walk(doc, [], '') : null;
}

/** The game update a name means: the same words in any order ("Update 6.0 Winter", "Winter Update [6.0]"), or the same version number. */
function updateNamed(name, updates) {
  const mine = words(name);
  if (!mine.length) return null;
  const key = list => [...new Set(list)].sort().join(' ');
  const same = updates.find(u => key(words(u.name)) === key(mine));
  if (same) return same;
  const version = list => list.find(w => /^v?\d+(\.\d+)+$/.test(w))?.replace(/^v/, '');
  const v = mine.includes('update') && version(mine);
  return (v && updates.find(u => version(words(u.name)) === v)) || null;
}

/**
 * Everything a page (and the spot on it) says about what an asset is for: the trail down to it, the
 * section, the cards it could be for (the likeliest first) and the update.
 */
async function lookAround(user, pageId, { block, at } = {}, prisma) {
  await ensureSchema(prisma);
  const { space, doc, pages } = await P.trail(user, pageId, 'editor', prisma);
  const spot = sectionOf(doc, block, at);
  const section = spot?.section || [];
  const updates = await prisma.$queryRawUnsafe(`SELECT id, name FROM "BoardUpdate" ORDER BY "createdAt" DESC, name`);
  const cards = await prisma.$queryRawUnsafe(`SELECT identifier AS ref, name, kind, rarity, element, category, "updateId" FROM "BoardCard" WHERE NOT archived ORDER BY name`);
  const byRef = new Map(cards.map(c => [c.ref.toUpperCase(), c]));
  const named = t => { const p = plain(t); return p ? cards.filter(c => plain(c.name) === p) : []; };
  const linked = v => P.linksIn(v).filter(([kind]) => kind === 'card').map(([, ref]) => byRef.get(ref)).filter(Boolean);
  const up = pages.slice().reverse(); // this page first, then the ones above it

  const sure = [
    ...linked(spot?.block ? [{ ...spot.block, children: [] }] : []),
    ...section.slice().reverse().flatMap(named),
    ...up.flatMap(p => [...p.cardRefs.map(r => byRef.get(r)).filter(Boolean), ...named(p.title)]),
  ];
  const mentioned = linked(doc);
  const near = [...new Set([...sure, ...mentioned])].slice(0, 30);
  const card = sure[0] || (mentioned.length === 1 ? mentioned[0] : null);

  const says = [...up.flatMap(p => [...p.props.filter(x => /update|patch|version/i.test(x.name)).map(x => x.value), p.title]), space.name];
  const update = updates.find(u => u.id === card?.updateId) || says.map(t => updateNamed(t, updates)).find(Boolean) || null;
  // Someone who can't open the board sees a card's name only where their own page already says it.
  const titles = new Set([...section, ...up.map(p => p.title)].map(plain));
  return { space, pages, section, updates, cards, near, card, update, knows: c => titles.has(plain(c.name)) };
}

/** For the request form: where this is, and what it looks like it's for. */
async function context(user, pageId, spot = {}, prisma = getPrisma()) {
  const a = await lookAround(user, pageId, spot, prisma);
  const all = await P.seesCards(user, prisma);
  const list = all ? [...a.near, ...a.cards.filter(c => !a.near.includes(c))] : a.near;
  return {
    space: a.space,
    pages: a.pages.map(p => ({ id: p.id, title: p.title, icon: p.icon, props: p.props })),
    section: a.section,
    updates: a.updates,
    updateId: a.update?.id || null,
    cards: list.map(c => ({ ref: c.ref, name: all || a.knows(c) ? c.name : null, kind: c.kind, updateId: c.updateId || null, near: a.near.includes(c) })),
    cardRef: a.card?.ref || null,
  };
}

// ── sending one ──

const clean = (v, max, what) => {
  const s = String(v ?? '').replace(/\r\n/g, '\n').trim();
  if (s.length > max) throw new AssetRequestError(400, `Keep the ${what} under ${max} characters`);
  return s;
};

// A picture as it comes from the page: pasted or picked ({ data }), or one that's on the page ({ url }).
// One kept in our own bucket is copied; one from elsewhere stays a link (nothing is fetched from here).
async function readImage(im, store) {
  const m = typeof im?.data === 'string' && im.data.match(IMAGE);
  if (m) return { data: Buffer.from(m[1], 'base64') };
  if (typeof im?.url !== 'string' || !/^https?:\/\/\S+$/i.test(im.url) || im.url.length > 2000) throw new AssetRequestError(400, 'Pictures must be PNG, JPEG, WebP or GIF');
  const key = store.keyFromUrl(im.url);
  if (key?.startsWith('planning/') && !key.includes('..')) {
    const data = await store.get(key).catch(() => null);
    if (data) return { data, url: im.url };
  }
  return { url: im.url };
}

async function create(user, body = {}, prisma = getPrisma(), store = require('./bucket')) {
  const title = clean(String(body.title ?? '').replace(/\s+/g, ' '), LIMITS.title, 'name');
  const details = clean(body.details, LIMITS.details, 'details');
  if (!title) throw new AssetRequestError(400, 'Say what is needed');
  const sent = Array.isArray(body.images) ? body.images : [];
  if (sent.length > LIMITS.images) throw new AssetRequestError(400, `Add ${LIMITS.images} pictures at most`);
  const noImage = body.noImage === true;
  if (!sent.length && !noImage) throw new AssetRequestError(400, 'Add a picture, or tick No image and describe it');
  if (noImage && details.length < LIMITS.least) throw new AssetRequestError(400, `Without a picture, describe it in detail (at least ${LIMITS.least} characters)`);

  const a = await lookAround(user, body.pageId, { block: body.blockId, at: body.at }, prisma);
  let card = null;
  if (body.cardRef) {
    const ref = String(body.cardRef).toUpperCase();
    card = a.near.find(c => c.ref.toUpperCase() === ref) || ((await P.seesCards(user, prisma)) && a.cards.find(c => c.ref.toUpperCase() === ref)) || null;
    if (!card) throw new AssetRequestError(400, 'That card is not on the Assets board any more');
  }
  const update = body.updateId ? a.updates.find(u => u.id === body.updateId) : null;
  if (body.updateId && !update) throw new AssetRequestError(400, 'That update is not on the Assets board any more');

  const id = newId();
  const links = [];
  if (!noImage) {
    try {
      for (const im of sent) {
        const got = await readImage(im, store);
        if (!got.data) { links.push(got.url); continue; }
        try {
          await B.addImage({ issueId: id, kind: 'ref', data: got.data, sourceUrl: got.url, by: user?.name }, prisma);
        } catch (err) {
          // One on the page that the board can't keep (an SVG, say) is still worth a link.
          if (!got.url || !err.status) throw err;
          links.push(got.url);
        }
      }
    } catch (err) {
      await prisma.$executeRawUnsafe(`DELETE FROM "BoardImage" WHERE "issueId" = $1`, id);
      throw err;
    }
  }
  const where = {
    space: a.space, section: a.section, update: update?.name || null,
    pages: a.pages.map(p => ({ id: p.id, title: p.title, icon: p.icon, props: p.props })),
    card: card && { ref: card.ref, name: card.name, kind: card.kind, rarity: card.rarity || null, element: card.element || null, category: card.category || null },
  };
  await prisma.$executeRawUnsafe(`INSERT INTO "AssetRequest" (id, title, details, "noImage", links, context, "spaceId", "pageId", "blockId", "updateId", "cardRef", "userId", "userName")
    VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9, $10, $11, $12, $13)`, id, title, details, noImage, JSON.stringify(links), JSON.stringify(where),
  a.space.id, a.pages.at(-1).id, body.blockId ? String(body.blockId).slice(0, 80) : null, update?.id || null, card?.ref || null,
  user?.id ? String(user.id) : null, user?.name || user?.email || null);
  return brief(await find(id, prisma));
}

// ── reading them ──

async function find(id, prisma) {
  await ensureSchema(prisma);
  const [r] = await prisma.$queryRawUnsafe(`SELECT * FROM "AssetRequest" WHERE id = $1`, String(id || ''));
  if (!r) throw new AssetRequestError(404, 'No such request');
  return r;
}

const brief = r => ({
  id: r.id, title: r.title, pageId: r.pageId, status: r.status, reply: r.reply || null, resultRef: r.resultRef || null,
  by: r.userName || 'Someone', handledBy: r.handledBy || null, handledAt: r.handledAt || null, createdAt: r.createdAt,
});

/** A page's own requests and where they stand, for the people planning it. */
async function ofPage(user, pageId, prisma = getPrisma()) {
  await ensureSchema(prisma);
  await P.trail(user, pageId, 'viewer', prisma);
  return (await prisma.$queryRawUnsafe(`SELECT * FROM "AssetRequest" WHERE "pageId" = $1 ORDER BY "createdAt" DESC LIMIT 50`, String(pageId))).map(brief);
}

async function openCount(prisma = getPrisma()) {
  await ensureSchema(prisma);
  const [{ n }] = await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "AssetRequest" WHERE status = 'new'`);
  return n;
}

/** For the board: the waiting ones in the order they came in, then the latest dealt with. */
async function list(prisma = getPrisma()) {
  await ensureSchema(prisma);
  const open = await prisma.$queryRawUnsafe(`SELECT * FROM "AssetRequest" WHERE status = 'new' ORDER BY "createdAt", id LIMIT 500`);
  const handled = await prisma.$queryRawUnsafe(`SELECT * FROM "AssetRequest" WHERE status <> 'new' ORDER BY "handledAt" DESC, id LIMIT 50`);
  const ids = [...open, ...handled].map(r => r.id);
  const images = ids.length ? await prisma.$queryRawUnsafe(`SELECT id, "issueId" FROM "BoardImage" WHERE "issueId" = ANY($1::text[]) ORDER BY "createdAt", id`, ids) : [];
  const view = r => ({
    ...brief(r), details: r.details, noImage: r.noImage, links: json(r.links) || [], context: json(r.context) || {},
    updateId: r.updateId || null, cardRef: r.cardRef || null,
    images: images.filter(i => i.issueId === r.id).map(i => ({ id: i.id, url: B.imageUrl(i.id) })),
  });
  return { open: open.map(view), handled: handled.map(view) };
}

// ── dealing with them ──

// Claimed first, so two people pressing at once can't both take it on.
async function settle(id, status, { reply = null, by }, prisma) {
  const rows = await prisma.$queryRawUnsafe(`UPDATE "AssetRequest" SET status = $2, reply = $3, "handledBy" = $4, "handledAt" = now()
    WHERE id = $1 AND status = 'new' RETURNING *`, String(id || ''), status, reply, by || null);
  if (rows.length) return rows[0];
  const r = await find(id, prisma);
  throw new AssetRequestError(409, `${r.handledBy || 'Someone'} already ${r.status === 'declined' ? 'turned this down' : 'took this on'}`);
}

const undo = (id, prisma) => prisma.$executeRawUnsafe(`UPDATE "AssetRequest" SET status = 'new', reply = NULL, "resultRef" = NULL, "handledBy" = NULL, "handledAt" = NULL WHERE id = $1`, String(id));

// What goes in the notes of the task (or card) it became.
function noteOf(r) {
  const c = json(r.context) || {};
  const links = json(r.links) || [];
  const base = (process.env.DASHBOARD_URL || 'https://aedevtrack.netlify.app').replace(/\/+$/, '');
  return [
    `Asset request from ${r.userName || 'Planning'}: ${r.title}`,
    r.details,
    `From: ${[c.space?.name, ...(c.pages || []).map(p => p.title || 'Untitled'), ...(c.section || [])].filter(Boolean).join(' › ')}`,
    `${base}/planning/p/${encodeURIComponent(r.pageId)}`,
    ...links.map(l => `Picture: ${l}`),
  ].filter(Boolean).join('\n');
}

/**
 * Taken on: { task } puts it on a task that's there, { card, name } makes a new task on a card, and
 * { newCard: { name, kind, category, updateId, tasks } } makes a card for it.
 */
async function accept(id, { task, card, name, newCard } = {}, by, prisma = getPrisma()) {
  await ensureSchema(prisma);
  if (!task && !card && !newCard) throw new AssetRequestError(400, 'Pick the card or task it goes on');
  const r = await settle(id, 'accepted', { by }, prisma);
  try {
    const target = task ? await B.findTask(task, prisma)
      : card ? await B.addTask(card, { name: name || r.title }, by, prisma)
        : await B.createCard({ ...newCard, name: newCard.name || r.title }, by, prisma);
    for (const im of await prisma.$queryRawUnsafe(`SELECT id FROM "BoardImage" WHERE "issueId" = $1 ORDER BY "createdAt", id`, r.id)) {
      await B.useImage(im.id, target.id, 'ref', by, prisma);
    }
    const [old] = await prisma.$queryRawUnsafe(`SELECT text FROM "BoardNote" WHERE "issueId" = $1`, target.id);
    await B.setNotes(target.id, [old?.text, noteOf(r)].filter(Boolean).join('\n\n'), by, prisma);
    await prisma.$executeRawUnsafe(`UPDATE "AssetRequest" SET "resultRef" = $2 WHERE id = $1`, r.id, target.identifier);
    return { ...brief({ ...r, resultRef: target.identifier }), kind: newCard && !task && !card ? 'card' : 'item' };
  } catch (err) {
    await undo(r.id, prisma);
    throw err;
  }
}

async function decline(id, reply, by, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const why = clean(reply, LIMITS.reply, 'reason');
  if (!why) throw new AssetRequestError(400, 'Say why, so the planner knows');
  return brief(await settle(id, 'declined', { reply: why, by }, prisma));
}

/** Back to waiting. What was made for it on the board stays there. */
async function reopen(id, prisma = getPrisma()) {
  const r = await find(id, prisma);
  await undo(r.id, prisma);
  return brief(await find(id, prisma));
}

module.exports = { LIMITS, AssetRequestError, ensureSchema, sectionOf, updateNamed, context, create, ofPage, openCount, list, accept, decline, reopen };
