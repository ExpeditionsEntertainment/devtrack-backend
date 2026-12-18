// The Assets board.
//   /api/board       the Assets page (admins): cards, tasks and subtasks, updates, images, notes,
//                    check-ins, the list of updates from Discord, settings
//   /api/board/img   an image, by its signed link (no sign-in, so <img> can show it)
//   /api/bot/board   the bot: which channels to read, the messages, and /assets, Give task and
//                    Send to Assets from Discord

const express = require('express');
const axios = require('axios');
const auth = require('../middleware/auth');
const { requirePageAccess } = require('../middleware/page-access');
const B = require('../board/board');
const DI = require('../board/delivery-images');
const CF = require('../board/card-files');
const T = require('../board/triage');
const R = require('../asset-requests');
const devs = require('../devs');
const notifier = require('../discord-notifier');

const wrap = fn => (req, res) => fn(req, res).catch(err => {
  if (!(err instanceof B.BoardError) && !(err instanceof devs.DevError) && !(err instanceof R.AssetRequestError) && !(err instanceof CF.CardFileError)) console.error('[Board]', err);
  res.status(err.status || (err.response?.status === 400 ? 400 : 500)).json({ error: err.status ? err.message : String(err.response?.data?.error || err.message) });
});
const who = req => req.user?.name || req.user?.email || null;
const header = (req, name) => { try { return decodeURIComponent(req.headers[name] || ''); } catch { return req.headers[name] || ''; } };

// The dots on the devs' places follow who has something in progress: tell the bot to look again.
function nudgeDots() {
  axios.post(`${process.env.BOT_WEBHOOK_URL || 'http://localhost:3002'}/dots-refresh`, {}, { headers: { 'x-bot-secret': process.env.BOT_SECRET }, timeout: 5000 })
    .catch(err => console.error('[Board] Could not nudge the bot:', err.code || err.message));
}

// GET / the requests; POST /:id/accept { task } | { card, name } | { newCard }; /:id/decline { reply }; /:id/reopen
function requestRoutes({ prisma } = {}) {
  const router = express.Router();
  const changed = r => {
    try { require('../events').broadcast('asset-request.changed', { id: r.id, pageId: r.pageId, status: r.status }); } catch { /* nobody listening */ }
    return r;
  };
  router.use(express.json());
  router.get('/', wrap(async (req, res) => res.json(await R.list(prisma))));
  router.post('/:id/accept', wrap(async (req, res) => res.json(changed(await R.accept(req.params.id, req.body || {}, who(req), prisma)))));
  router.post('/:id/decline', wrap(async (req, res) => res.json(changed(await R.decline(req.params.id, req.body?.reply, who(req), prisma)))));
  router.post('/:id/reopen', wrap(async (req, res) => res.json(changed(await R.reopen(req.params.id, prisma)))));
  return router;
}

function pageRouter() {
  const router = express.Router();
  // Images first: they're fetched by <img>, which can't sign in; the link itself is signed.
  router.get('/img/:id', wrap(async (req, res) => {
    const { mime, data } = await B.image(req.params.id, req.query.s);
    res.set('Content-Type', mime);
    res.set('Cache-Control', 'private, max-age=31536000, immutable');
    res.send(data);
  }));
  // Admins, and anyone with the Assets box ticked on their account (Admin > Page Access).
  router.use(auth, requirePageAccess('assets'));

  router.get('/', wrap(async (req, res) => res.json({ ...(await B.board()), requests: { open: await R.openCount() } })));

  // Assets asked for from Planning (asset-requests.js).
  router.use('/requests', requestRoutes());

  // Game updates
  router.post('/updates', wrap(async (req, res) => res.status(201).json(await B.createUpdate(req.body?.name))));
  router.patch('/updates/:id', wrap(async (req, res) => res.json(await B.renameUpdate(req.params.id, req.body?.name))));
  router.delete('/updates/:id', wrap(async (req, res) => res.json(await B.removeUpdate(req.params.id))));

  // Cards
  router.post('/cards', wrap(async (req, res) => res.status(201).json(await B.createCard(req.body || {}, who(req)))));
  router.patch('/cards/:ref', wrap(async (req, res) => res.json(await B.updateCard(req.params.ref, req.body || {}))));
  router.delete('/cards/:ref', wrap(async (req, res) => { await B.archiveCard(req.params.ref); nudgeDots(); res.json({ ok: true }); }));
  // A card's Storage (card-files.js): any files, uploaded as the raw body (sent as octet-stream, so
  // the app-wide JSON reader leaves a .json file alone) with its name in x-name and type in x-mime.
  router.get('/cards/:ref/files', wrap(async (req, res) => res.json({ files: await CF.list(req.params.ref) })));
  router.post('/cards/:ref/files', express.raw({ type: () => true, limit: CF.LIMITS.bytes }), wrap(async (req, res) => {
    res.status(201).json(await CF.add(req.params.ref, { name: header(req, 'x-name'), mime: header(req, 'x-mime'), data: req.body, by: who(req) }));
  }));
  router.patch('/cards/:ref/files/:id', wrap(async (req, res) => res.json(await CF.rename(req.params.ref, req.params.id, req.body?.name))));
  router.put('/cards/:ref/files/:id/tags', wrap(async (req, res) => res.json(await CF.setTags(req.params.ref, req.params.id, req.body?.tags))));
  // The tags that sort Storage files, one list for the whole board.
  router.get('/file-tags', wrap(async (_req, res) => res.json({ tags: await CF.tagList(), colors: CF.TAG_COLORS })));
  router.post('/file-tags', wrap(async (req, res) => res.status(201).json(await CF.tagAdd(req.body))));
  router.patch('/file-tags/:id', wrap(async (req, res) => res.json(await CF.tagEdit(req.params.id, req.body))));
  router.delete('/file-tags/:id', wrap(async (req, res) => res.json(await CF.tagRemove(req.params.id))));
  router.delete('/cards/:ref/files/:id', wrap(async (req, res) => res.json(await CF.remove(req.params.ref, req.params.id))));
  router.get('/cards/:ref/files/:id/download', wrap(async (req, res) => res.json(await CF.download(req.params.ref, req.params.id))));
  router.get('/cards/:ref/files/:id/raw', wrap(async (req, res) => {
    const f = await CF.bytes(req.params.ref, req.params.id);
    res.set('Content-Type', f.mime);
    res.set('X-Content-Type-Options', 'nosniff');
    res.attachment(f.name);
    res.send(f.data);
  }));
  router.post('/cards/:ref/tasks', wrap(async (req, res) => res.status(201).json(await B.addTask(req.params.ref, { name: req.body?.name, parentId: req.body?.parentId }, who(req)))));

  // Tasks and subtasks: a status (with the dev; blocking takes a reason, and unblocking a resolution), a new name,
  // or a new place (parentId: the task to go under, or null for its own task on the card)
  router.patch('/items/:ref', wrap(async (req, res) => {
    let t = null;
    if ('parentId' in (req.body || {})) t = await B.moveTask(req.params.ref, req.body.parentId, who(req));
    if ('name' in (req.body || {})) t = await B.renameTask(req.params.ref, req.body.name, who(req));
    if ('status' in (req.body || {})) {
      t = await B.setStatus(req.params.ref, req.body.status, req.body.devId, who(req), undefined, { reason: req.body.reason, resolution: req.body.resolution });
      nudgeDots();
    }
    if (!t) throw new B.BoardError(400, 'Send a status, a name or a parentId');
    res.json({ ok: true, identifier: t.identifier, name: t.name, status: t.status });
  }));
  // A task's subtasks in a new order: { order: [identifiers] }, every subtask once.
  router.put('/items/:ref/subtasks/order', wrap(async (req, res) => {
    const t = await B.orderSubtasks(req.params.ref, req.body?.order);
    res.json({ ok: true, identifier: t.identifier });
  }));
  router.delete('/items/:ref', wrap(async (req, res) => { const r = await B.removeTask(req.params.ref); nudgeDots(); res.json(r); }));
  router.delete('/deliveries/:id', wrap(async (req, res) => { await B.removeDelivery(req.params.id); res.json({ ok: true }); }));

  // Notes, check-ins and history: on a card or a task.
  router.put('/items/:ref/notes', wrap(async (req, res) => res.json({ notes: await B.setNotes(await B.idOf(req.params.ref), req.body?.text, who(req)) })));
  router.post('/items/:ref/checkin', wrap(async (req, res) => {
    await B.addActivity((await B.findTask(req.params.ref)).id, 'checkin', { text: req.body?.note, by: who(req) });
    res.json({ ok: true });
  }));
  router.get('/items/:ref/history', wrap(async (req, res) => res.json(await B.history(req.params.ref))));

  // Ask the dev how it's going: a message in their place on Discord (their channel on the Developers
  // tab), mentioning them. Not a DM.
  router.post('/items/:ref/ping', wrap(async (req, res) => {
    const b = await B.board();
    const all = b.cards.flatMap(u => u.tasks.flatMap(t => B.itemsOf(t).map(({ x }) => ({ unit: u, task: t, x }))));
    const hit = all.find(a => a.x.identifier === req.params.ref || a.x.id === req.params.ref);
    if (!hit) throw new B.BoardError(404, 'No such task');
    const dev = hit.x.dev;
    if (!dev) throw new B.BoardError(400, `${hit.x.devName || 'Nobody'} is not on the Developers tab`);
    if (!dev.channelId) throw new B.BoardError(400, `${dev.name} has no channel on the Developers tab to ask in. Pick one with Edit on their card.`);
    const what = hit.x === hit.task ? hit.task.name : `${hit.task.name} (${hit.x.name})`;
    const text = String(req.body?.text || '').trim() || `Hey! How's the **${what}** for **${hit.unit.name}** going? Any update or a WIP shot you can share?`;
    const sent = await notifier.boardPing({
      userId: dev.discordUserId, channelId: dev.channelId, text: text.slice(0, 1800), from: who(req), card: hit.unit.name, task: hit.task.name,
    });
    await B.addActivity(hit.x.id, 'ping', { text, by: who(req) });
    res.json({ ok: true, queued: !sent });
  }));

  // Images: a card's base image, or a reference on anything. The page resizes before it uploads.
  router.post('/images', express.raw({ type: () => true, limit: '10mb' }), wrap(async (req, res) => {
    const ref = header(req, 'x-issue');
    const issueId = ref ? await B.idOf(ref) : null;
    res.status(201).json(await B.addImage({
      issueId, kind: header(req, 'x-kind') || 'ref', data: req.body, width: Number(req.headers['x-width']), height: Number(req.headers['x-height']),
      caption: header(req, 'x-caption'), by: who(req),
    }));
  }));
  router.post('/images/:id/use', wrap(async (req, res) => {
    res.status(201).json(await B.useImage(req.params.id, await B.idOf(req.body?.issue), req.body?.kind || 'ref', who(req)));
  }));
  router.delete('/images/:id', wrap(async (req, res) => { await B.removeImage(req.params.id); res.json({ ok: true }); }));

  // What's using the database's room, and clearing out what isn't needed (see storage.js).
  router.get('/storage', wrap(async (req, res) => res.json(await require('../storage').report())));
  router.post('/storage/cleanup', wrap(async (req, res) => {
    const storage = require('../storage');
    const done = await storage.cleanup(undefined, new Date(), who(req));
    res.json({ done, ...(await storage.report()) });
  }));

  router.get('/settings', wrap(async (req, res) => res.json(await settingsView())));
  router.put('/settings', wrap(async (req, res) => { await B.setSettings(req.body || {}); res.json(await settingsView()); }));

  router.get('/inbox', wrap(async (req, res) => res.json(await T.inbox())));
  router.post('/inbox/:id', wrap(async (req, res) => {
    await T.decide(req.params.id, req.body?.decision, who(req), undefined, { devId: req.body?.devId, reason: req.body?.reason, resolution: req.body?.resolution });
    if (req.body?.decision === 'apply') nudgeDots();
    res.json(await T.inbox());
  }));
  router.post('/triage', wrap(async (req, res) => { const r = await T.triage(); res.json({ ...r, ...(await T.inbox()) }); }));
  router.post('/digest', wrap(async (req, res) => res.json(await T.digest(undefined, undefined, new Date(), true))));
  return router;
}

// The settings, with the channels the bot can see (for the picker) and the ones it reads now.
async function settingsView() {
  const s = await B.settings();
  const all = await devs.overview();
  return { settings: s, channels: all.channels || [], reading: await T.watchList(), devPlaces: all.devs.filter(d => d.channelId).length, digest: await B.getMeta('digest') };
}

// Discord can't ask what unblocked a task, so a blocked one is moved on from the board.
const DASHBOARD = () => (process.env.DASHBOARD_URL || 'https://aedevtrack.netlify.app').replace(/\/+$/, '');
function notBlocked(t) {
  if (t.status !== 'blocked') return;
  throw new B.BoardError(409, `${t.identifier} is blocked. Unblock it on the Assets board, where it asks what fixed it: ${DASHBOARD()}/assets/?item=${encodeURIComponent(t.identifier)}`);
}

function botRouter() {
  const router = express.Router();
  router.use((req, res, next) => {
    if (!req.headers['x-bot-secret'] || req.headers['x-bot-secret'] !== process.env.BOT_SECRET) return res.status(401).json({ error: 'Unauthorized bot request' });
    next();
  });
  router.use(express.json({ limit: '1mb' }));
  router.get('/watch', wrap(async (req, res) => res.json({ channelIds: await T.watchList() })));
  router.post('/messages', wrap(async (req, res) => res.json(await T.addMessage(req.body || {}))));

  // /assets and the right-click menus.
  router.get('/search', wrap(async (req, res) => res.json({ tasks: await B.search(req.query.q, { withDone: req.query.done === '1' }) })));
  router.get('/dev-tasks', wrap(async (req, res) => {
    const { byDiscord } = await B.roster();
    const dev = byDiscord.get(String(req.query.discordUserId || ''));
    res.json({ dev: dev || null, tasks: dev ? await B.tasksOf(dev.id) : [] });
  }));
  // Give a task to someone on Discord (added to the Developers tab if they aren't on it).
  router.post('/give', wrap(async (req, res) => {
    const before = await B.findTask(req.body?.task);
    notBlocked(before);
    const dev = await devs.forDiscord(req.body?.discordUserId, req.body?.name);
    const t = await B.setStatus(before.id, 'in_progress', dev.id, req.body?.by);
    nudgeDots();
    res.json({ task: { identifier: t.identifier, label: `${t.cardName} › ${t.name}` }, dev: dev.name, was: before.devName && before.devId !== dev.id ? before.devName : null });
  }));
  router.post('/remove', wrap(async (req, res) => {
    const before = await B.findTask(req.body?.task);
    notBlocked(before);
    if (before.status !== 'in_progress' && !before.devName) throw new B.BoardError(400, `${before.identifier} isn't anyone's`);
    const t = await B.setStatus(before.id, 'untasked', null, req.body?.by);
    nudgeDots();
    res.json({ task: { identifier: t.identifier, label: `${t.cardName} › ${t.name}` }, was: before.devName });
  }));
  // Add Subtask: the tasks it could go under, the channel's own in-progress ones first.
  router.get('/parents', wrap(async (req, res) => {
    const list = v => String(v || '').split(',').map(x => x.trim()).filter(Boolean);
    res.json({ tasks: await B.parentsFor({ channelIds: list(req.query.channels), names: [req.query.names || ''], discordUserId: req.query.discordUserId }) });
  }));
  // A new subtask from a Discord message: its link goes on the subtask's activity. give: 'parent'
  // puts it In progress with whoever has the parent in progress.
  router.post('/subtask', wrap(async (req, res) => {
    const by = req.body?.by || null;
    const parent = await B.findTask(req.body?.parent);
    const made = await B.addTask(parent.cardId, { name: req.body?.name, parentId: parent.id }, by);
    if (req.body?.url) await B.addActivity(made.id, 'discord', { text: String(req.body?.quote || `Added from Discord${by ? ` by ${by}` : ''}`), url: req.body.url, by });
    let dev = null;
    if (req.body?.give === 'parent' && parent.devId && ['in_progress', 'blocked'].includes(parent.status)) {
      const t = await B.setStatus(made.id, 'in_progress', parent.devId, by);
      dev = t.devName || parent.devName || null;
      nudgeDots();
    }
    res.status(201).json({
      task: { identifier: made.identifier, label: `${parent.cardName} › ${parent.name} › ${made.name}` },
      parent: { identifier: parent.identifier, label: `${parent.cardName} › ${parent.name}` }, dev,
    });
  }));
  // Send to Assets: the message's link goes on the task, and it's done.
  router.post('/deliver', wrap(async (req, res) => {
    let dev = null;
    if (req.body?.discordUserId) dev = await devs.forDiscord(req.body.discordUserId, req.body.name);
    const { task, was, delivery } = await B.deliver(req.body?.task, { url: req.body?.url, files: req.body?.files, note: req.body?.note, devId: dev?.id, devName: req.body?.name, by: req.body?.by });
    nudgeDots();
    res.json({ task: { identifier: task.identifier, label: `${task.cardName} › ${task.name}` }, was, dev: dev?.name || null, delivery });
  }));
  // The pictures that came with those links (delivery-images.js): the ones still to fetch, and what the bot found.
  router.get('/delivery-images', wrap(async (req, res) => res.json({ deliveries: await DI.pending() })));
  router.post('/delivery-images/:id', wrap(async (req, res) => res.json(await DI.save(req.params.id, req.body || {}))));
  router.get('/deliveries', wrap(async (req, res) => res.json(await B.deliveriesOf(req.query.task))));
  // For the dots: each dev and what they have in progress.
  router.get('/working', wrap(async (req, res) => res.json({ devs: await B.working() })));
  return router;
}

module.exports = { pageRouter, botRouter, requestRoutes };
