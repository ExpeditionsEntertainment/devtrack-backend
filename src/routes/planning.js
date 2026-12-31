// The Planning page's API, for admins, planners, and anyone with the Planning box ticked on their
// account (Admin > Pages they can open). Each teamspace then decides who sees it
// (see planning.js for the roles).
//
//   GET    /spaces                         the teamspaces you can see, with your role
//   POST   /spaces                         a new one { name, icon, color }: you become its admin
//   PATCH  /spaces/:id                     { name, icon, color, sort }             (its admins)
//   DELETE /spaces/:id                     archive it                              (its admins)
//   GET    /deleted-spaces                 the deleted ones you can bring back     (their admins)
//   POST   /spaces/:id/restore             bring one back, pages and members included
//   GET    /spaces/:id/members             who is in it
//   PUT    /spaces/:id/members/:userId     add someone or change their role { role } (its admins)
//   DELETE /spaces/:id/members/:userId     take someone off (or leave it yourself)
//   GET    /spaces/:id/pages               its pages, without their bodies
//   POST   /spaces/:id/pages               a new page { parentId, title, icon, doc, kind: 'page'|'database', props }
//   GET    /spaces/:id/trash               its deleted pages
//   GET    /pages/:id                      one page with its body, path and backlinks
//   PATCH  /pages/:id                      { title, icon, cover, coverPos, doc, baseVersion }: 409 if someone saved first
//   POST   /pages/:id/duplicate            a copy right after it, values and body included
//   POST   /pages/:id/move                 { parentId, sort, spaceId } (spaceId: into another teamspace, with what is under it)
//   DELETE /pages/:id                      to the trash, with the pages under it
//   POST   /pages/:id/restore              back from the trash
//   GET    /pages/:id/versions             its earlier versions, and who left it as it is now
//   GET    /pages/:id/versions/:vid        one, with what was on it
//   POST   /pages/:id/versions/:vid/restore  go back to it (as it is now is kept first)
//   GET    /pages/:id/rows                 a database's rows with their values (and the cards they point at)
//   PUT    /pages/:id/schema               a database's properties and views, sent whole
//   PATCH  /pages/:id/props                some of a row's values { propId: value } (null clears one)
//   POST   /pages/:id/files                a file for a row's Files & media (raw bytes as application/octet-stream; x-file-name, x-file-type)
//   GET    /people                         everyone, for picking members
//   GET    /search?q=                      pages, Assets cards and whiteboards, for the @ menu
//   GET    /cards?refs=ASS-1,ASS-2         the cards a page mentions, as they are now
//   GET    /cards/:ref/pages               the pages that mention a card
//   GET    /boards?ids=a,b                 the whiteboards a page mentions, as they are now
//   GET    /pages/:id/share                its public link, or null
//   POST   /pages/:id/share                turn the public link on (its editors); DELETE turns it off
//   GET    /pages/:id/asset-context?block=&at= what an asset asked for here would be for: its trail, card and update
//   GET    /pages/:id/asset-requests       the assets asked for from this page, and where they stand
//   POST   /asset-requests                 ask for one { pageId, blockId, at, title, details, images, noImage, updateId, cardRef, assetType }
//   PATCH  /asset-requests/:id             whoever sent it, while it waits: { title, details, assetType }
//   GET    /asset-types                    the asset types to pick from; POST { name } adds one
//
// The calendar (calendar.js): events belong to a teamspace and follow its members.
//   GET    /calendar?from=&to=             what is on between two dates: events each time they happen, and database dates
//   POST   /calendar/events                a new one { spaceId, title, kind, allDay, start, end, tz, repeat, links, people, remind, channelId, notes }
//   GET    /calendar/events/:id            one, with when it next happens
//   PATCH  /calendar/events/:id            a change; { skipOn: date } skips one day of a repeating one, { unskipOn } brings it back
//   DELETE /calendar/events/:id            take it off (POST .../restore puts it back)
//   GET    /calendar/lookup?ids=a,b        several, for the chips that mention them in pages
//   GET    /pages/:id/events               the events that point at a page
//   GET    /calendar/feed                  your private address for Google Calendar, Outlook or Apple Calendar
//   POST   /calendar/feed/reset            a new one; the old one stops working
//
// Every change is announced on /api/events as plan.changed { spaceId, pageId, kind }.

const express = require('express');
const auth = require('../middleware/auth');
const { requirePageAccess } = require('../middleware/page-access');
const P = require('../planning');
const R = require('../asset-requests');
const C = require('../calendar');

const who = req => req.user?.name || req.user?.email || null;

function announce(req, spaceId, pageId, kind, version = null, parentId = null) {
  try {
    require('../events').broadcast('plan.changed', { spaceId, pageId, parentId, kind, version, by: who(req), userId: req.user?.id || null, timestamp: new Date().toISOString() });
  } catch { /* nobody listening */ }
}

function planningRouter({ guard = [auth, requirePageAccess('planning', { roles: ['planner'] })], prisma } = {}) {
  const router = express.Router();
  const db = () => prisma || undefined;
  const wrap = fn => (req, res) => fn(req, res).catch(err => {
    if (!(err instanceof P.PlanError) && !err.status) console.error('[Planning]', err);
    res.status(err.status || 500).json({ error: err.status ? err.message : 'Something went wrong. Nothing was changed.', ...(err.extra || {}) });
  });

  // An asset request brings its pictures along as data URLs.
  router.use('/asset-requests', express.json({ limit: '16mb' }));
  router.use(express.json({ limit: '3mb' }));
  router.use(...guard);

  router.get('/spaces', wrap(async (req, res) => res.json(await P.spaces(req.user, db()))));
  router.post('/spaces', wrap(async (req, res) => {
    const space = await P.createSpace(req.user, req.body || {}, db());
    announce(req, space.id, null, 'space');
    res.status(201).json(space);
  }));
  router.patch('/spaces/:id', wrap(async (req, res) => {
    const space = await P.updateSpace(req.user, req.params.id, req.body || {}, db());
    announce(req, req.params.id, null, 'space');
    res.json(space);
  }));
  router.delete('/spaces/:id', wrap(async (req, res) => {
    await P.archiveSpace(req.user, req.params.id, db());
    announce(req, req.params.id, null, 'space');
    res.json({ ok: true });
  }));

  router.get('/deleted-spaces', wrap(async (req, res) => res.json(await P.deletedSpaces(req.user, db()))));
  router.post('/spaces/:id/restore', wrap(async (req, res) => {
    const space = await P.restoreSpace(req.user, req.params.id, db());
    announce(req, space.id, null, 'space');
    res.json(space);
  }));

  router.get('/spaces/:id/members', wrap(async (req, res) => res.json(await P.members(req.user, req.params.id, db()))));
  router.put('/spaces/:id/members/:userId', wrap(async (req, res) => {
    const list = await P.setMember(req.user, req.params.id, req.params.userId, req.body?.role, db());
    announce(req, req.params.id, null, 'members');
    res.json(list);
  }));
  router.delete('/spaces/:id/members/:userId', wrap(async (req, res) => {
    await P.removeMember(req.user, req.params.id, req.params.userId, db());
    announce(req, req.params.id, null, 'members');
    res.json({ ok: true });
  }));

  router.get('/spaces/:id/pages', wrap(async (req, res) => res.json(await P.pages(req.user, req.params.id, db()))));
  router.post('/spaces/:id/pages', wrap(async (req, res) => {
    const page = await P.createPage(req.user, req.params.id, req.body || {}, db());
    announce(req, page.spaceId, page.id, 'created', page.version, page.parentId);
    res.status(201).json(page);
  }));
  router.get('/spaces/:id/trash', wrap(async (req, res) => res.json(await P.trash(req.user, req.params.id, db()))));

  router.get('/pages/:id', wrap(async (req, res) => res.json(await P.page(req.user, req.params.id, db()))));
  router.patch('/pages/:id', wrap(async (req, res) => {
    const page = await P.updatePage(req.user, req.params.id, req.body || {}, db());
    if (page.saved) announce(req, page.spaceId, page.id, 'saved', page.version, page.parentId);
    res.json(page);
  }));
  router.post('/pages/:id/duplicate', wrap(async (req, res) => {
    const page = await P.duplicatePage(req.user, req.params.id, db());
    announce(req, page.spaceId, page.id, 'created', page.version, page.parentId);
    res.status(201).json(page);
  }));
  router.post('/pages/:id/move', wrap(async (req, res) => {
    const { fromSpaceId, fromParentId, ...page } = await P.movePage(req.user, req.params.id, req.body || {}, db());
    // Into another teamspace: the one it left hears too, so its tree drops the page.
    if (fromSpaceId) announce(req, fromSpaceId, page.id, 'moved', page.version, fromParentId);
    announce(req, page.spaceId, page.id, 'moved', page.version, page.parentId);
    res.json(page);
  }));
  router.delete('/pages/:id', wrap(async (req, res) => {
    const out = await P.archivePage(req.user, req.params.id, db());
    announce(req, out.spaceId, req.params.id, 'removed', null, out.parentId);
    res.json({ ok: true, ids: out.ids });
  }));
  router.post('/pages/:id/restore', wrap(async (req, res) => {
    const page = await P.restorePage(req.user, req.params.id, db());
    announce(req, page.spaceId, page.id, 'restored', page.version, page.parentId);
    res.json(page);
  }));
  router.get('/pages/:id/versions', wrap(async (req, res) => res.json(await P.pageVersions(req.user, req.params.id, db()))));
  router.get('/pages/:id/versions/:vid', wrap(async (req, res) => res.json(await P.pageVersion(req.user, req.params.id, req.params.vid, db()))));
  router.post('/pages/:id/versions/:vid/restore', wrap(async (req, res) => {
    const page = await P.restoreVersion(req.user, req.params.id, req.params.vid, db());
    announce(req, page.spaceId, page.id, 'saved', page.version, page.parentId);
    if (page.kind === 'database') announce(req, page.spaceId, page.id, 'schema');
    if (page.database) announce(req, page.spaceId, page.id, 'props', page.version, page.parentId);
    res.json(page);
  }));
  router.get('/pages/:id/rows', wrap(async (req, res) => res.json(await P.rows(req.user, req.params.id, db()))));
  router.put('/pages/:id/schema', wrap(async (req, res) => {
    const out = await P.updateSchema(req.user, req.params.id, req.body || {}, db());
    announce(req, out.spaceId, out.id, 'schema');
    res.json(out);
  }));
  router.patch('/pages/:id/props', wrap(async (req, res) => {
    const row = await P.setProps(req.user, req.params.id, req.body || {}, db());
    announce(req, row.spaceId, row.id, 'props', row.version, row.parentId);
    res.json(row);
  }));

  router.post('/pages/:id/files', express.raw({ type: () => true, limit: '26mb' }), wrap(async (req, res) => {
    let name = 'file';
    try { name = decodeURIComponent(String(req.headers['x-file-name'] || 'file')); } catch { /* keep 'file' */ }
    res.status(201).json(await P.uploadFile(req.user, req.params.id, { data: req.body, name, type: req.headers['x-file-type'] || req.headers['content-type'] }, db()));
  }));

  router.get('/pages/:id/share', wrap(async (req, res) => res.json(await P.shareOf(req.user, req.params.id, db()))));
  router.post('/pages/:id/share', wrap(async (req, res) => res.json(await P.share(req.user, req.params.id, db()))));
  router.delete('/pages/:id/share', wrap(async (req, res) => res.json(await P.unshare(req.user, req.params.id, db()))));

  router.get('/pages/:id/asset-context', wrap(async (req, res) => res.json(await R.context(req.user, req.params.id, { block: String(req.query.block || ''), at: String(req.query.at || '') }, db()))));
  router.get('/pages/:id/asset-requests', wrap(async (req, res) => res.json(await R.ofPage(req.user, req.params.id, db()))));
  router.get('/asset-types', wrap(async (req, res) => res.json(await R.types(db()))));
  router.post('/asset-types', wrap(async (req, res) => res.status(201).json(await R.addType(req.user, req.body?.name, db()))));
  router.patch('/asset-requests/:id', wrap(async (req, res) => {
    const out = await R.edit(req.user, req.params.id, req.body || {}, db());
    try { require('../events').broadcast('asset-request.changed', { id: out.id, pageId: out.pageId, status: out.status }); } catch { /* nobody listening */ }
    res.json(out);
  }));
  router.post('/asset-requests', wrap(async (req, res) => {
    const out = await R.create(req.user, { ...req.body, boardId: undefined }, db());
    try { require('../events').broadcast('asset-request.changed', { id: out.id, pageId: out.pageId, status: out.status }); } catch { /* nobody listening */ }
    res.status(201).json(out);
  }));

  // ── the calendar ──
  const calendarChanged = (req, spaceId) => announce(req, spaceId, null, 'calendar');
  router.get('/calendar', wrap(async (req, res) => res.json(await C.range(req.user, { from: String(req.query.from || ''), to: String(req.query.to || '') }, db()))));
  router.get('/calendar/lookup', wrap(async (req, res) => res.json(await C.lookup(req.user, String(req.query.ids || '').split(',').filter(Boolean), db()))));
  router.get('/calendar/feed', wrap(async (req, res) => res.json({ token: await C.feedToken(req.user, {}, db()) })));
  router.post('/calendar/feed/reset', wrap(async (req, res) => res.json({ token: await C.feedToken(req.user, { reset: true }, db()) })));
  router.post('/calendar/events', wrap(async (req, res) => {
    const ev = await C.createEvent(req.user, req.body || {}, db());
    calendarChanged(req, ev.spaceId);
    res.status(201).json(ev);
  }));
  router.get('/calendar/events/:id', wrap(async (req, res) => res.json(await C.getEvent(req.user, req.params.id, db()))));
  router.patch('/calendar/events/:id', wrap(async (req, res) => {
    const ev = await C.updateEvent(req.user, req.params.id, req.body || {}, db());
    calendarChanged(req, ev.spaceId);
    if (ev.movedFrom) calendarChanged(req, ev.movedFrom);
    res.json(ev);
  }));
  router.delete('/calendar/events/:id', wrap(async (req, res) => {
    const out = await C.deleteEvent(req.user, req.params.id, db());
    calendarChanged(req, out.spaceId);
    res.json({ ok: true });
  }));
  router.post('/calendar/events/:id/restore', wrap(async (req, res) => {
    const ev = await C.restoreEvent(req.user, req.params.id, db());
    calendarChanged(req, ev.spaceId);
    res.json(ev);
  }));
  router.get('/pages/:id/events', wrap(async (req, res) => res.json(await C.ofPage(req.user, req.params.id, db()))));

  router.get('/people', wrap(async (req, res) => res.json(await P.people(db()))));
  router.get('/search', wrap(async (req, res) => {
    const [found, events] = await Promise.all([P.search(req.user, req.query.q, db()), C.search(req.user, req.query.q, db())]);
    res.json({ ...found, events });
  }));
  router.get('/cards', wrap(async (req, res) => {
    const refs = typeof req.query.refs === 'string' && req.query.refs ? req.query.refs.split(',') : [];
    res.json(await P.cards(req.user, refs, db()));
  }));
  router.get('/boards', wrap(async (req, res) => {
    const ids = typeof req.query.ids === 'string' && req.query.ids ? req.query.ids.split(',') : [];
    res.json(await P.boards(req.user, ids, db()));
  }));
  router.get('/cards/:ref/pages', wrap(async (req, res) => res.json(await P.backlinks(req.user, 'card', req.params.ref, db()))));
  return router;
}

/**
 * The calendar feed: /api/calendar-feed/<token>.ics, for other calendar apps to subscribe to. They
 * can't sign in, so the token in the address is the key; it is turned away once its person can't
 * open Planning, and replacing it ends the old one.
 */
function calendarFeedRouter({ prisma } = {}) {
  const router = express.Router();
  router.get('/:token', async (req, res) => {
    try {
      const user = await C.feedUser(String(req.params.token).replace(/\.ics$/i, ''), prisma);
      if (!user) return res.status(404).type('text/plain').send('This calendar address no longer works. Get a new one from the Calendar in DevTrack.');
      res.set({ 'Content-Type': 'text/calendar; charset=utf-8', 'Cache-Control': 'private, max-age=300', 'Content-Disposition': 'inline; filename="devtrack.ics"' });
      res.send(await C.feed(user, prisma));
    } catch (err) {
      console.error('[Calendar feed]', err);
      res.status(500).type('text/plain').send('The calendar could not be made just now.');
    }
  });
  return router;
}

/**
 * A page shared by its public link: /api/shared/<token>, read without signing in. It gives that
 * one page and nothing else (planning.js shared()); kept out of search engines.
 */
function sharedPageRouter({ prisma } = {}) {
  const router = express.Router();
  router.get('/:token', async (req, res) => {
    res.set({ 'X-Robots-Tag': 'noindex, nofollow', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    try {
      const page = await P.shared(String(req.params.token), prisma);
      if (!page) return res.status(404).json({ error: 'This link no longer works. Ask whoever shared it for a new one.' });
      res.json(page);
    } catch (err) {
      console.error('[Shared page]', err);
      res.status(500).json({ error: 'The page could not be opened just now.' });
    }
  });
  return router;
}

module.exports = { planningRouter, calendarFeedRouter, sharedPageRouter };
