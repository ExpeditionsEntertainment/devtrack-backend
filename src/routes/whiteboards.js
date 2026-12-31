// The Whiteboard page's API, for admins, planners, and anyone with the Whiteboard
// box ticked on their account (Admin > Pages they can open).
//
//   GET    /                  the boards, without their scenes
//   POST   /                  a new board { name, projectId? }
//   GET    /:id               one board and its scene
//   GET    /:id/changes?since=N  only the shapes saved since version N (the whole scene when that is unknown)
//   PUT    /:id/scene         save { elements, app, baseVersion }: merged element by element
//   PATCH  /:id               rename or move { name?, projectId? } (projectId null: no project)
//   GET    /projects          the projects boards are grouped in, with how many boards each has
//   POST   /projects          a new one { name }
//   PATCH  /projects/:id      rename it { name }
//   DELETE /projects/:id      delete it; its boards stay, in no project
//   DELETE /:id               archive it
//   GET    /deleted           the deleted boards
//   POST   /:id/restore       bring one back
//   GET    /:id/versions      its earlier versions, and who left it as it is now
//   GET    /:id/versions/:vid one, with its scene
//   POST   /:id/versions/:vid/restore  go back to it (as it is now is kept first)
//   POST   /:id/files         pictures { files: [{ id, mimeType, dataURL, created }] }
//   GET    /:id/files?ids=    pictures by id as data URLs (all of them without ids)
//   GET    /:id/files/:fileId one picture as an image file, which the browser keeps: a stored
//                             picture never changes, so it is only fetched once per browser
//   PUT    /:id/preview       the small picture for the list { dataURL }
//   GET    /updates           the game updates a board can be for (the Assets board's)
//   GET    /asset-types       the asset types to pick from; POST { name } adds one
//   GET    /:id/asset-context?elements=a,b  what an asset asked for here would be for
//   GET    /:id/asset-requests  what was asked for from this board, and where it stands; POST asks
//   POST   /:id/pointer       where your mouse is { x, y, down } or { gone: true }: passed on
//                             as whiteboard.pointer so the others see your cursor with your name
//
// Every change is announced on /api/events as whiteboard.changed, so anyone looking at
// the board pulls it in.

const express = require('express');
const auth = require('../middleware/auth');
const { requirePageAccess } = require('../middleware/page-access');
const W = require('../whiteboards');
const R = require('../asset-requests');

const who = req => req.user?.name || req.user?.email || null;

function announce(id, kind, req, version = null) {
  try {
    require('../events').broadcast('whiteboard.changed', { id, kind, version, by: who(req), userId: req.user?.id || null, timestamp: new Date().toISOString() });
  } catch { /* nobody listening */ }
}

/** guard: what runs before every route (the demo server signs people in its own way). */
function whiteboardRouter({ guard = [auth, requirePageAccess('whiteboard', { roles: ['planner'] })], prisma } = {}) {
  const router = express.Router();
  const db = () => prisma || undefined;
  const wrap = fn => (req, res) => fn(req, res).catch(err => {
    if (!(err instanceof W.WhiteboardError) && !(err instanceof R.AssetRequestError)) console.error('[Whiteboards]', err);
    res.status(err.status || 500).json({ error: err.status ? err.message : 'Something went wrong. Nothing was changed.' });
  });

  router.use('/:id/asset-requests', express.json({ limit: '16mb' })); // up to four pictures
  router.use(express.json({ limit: '8mb' }));
  router.use(...guard);

  router.get('/', wrap(async (req, res) => res.json(await W.list(db()))));
  router.post('/', wrap(async (req, res) => {
    const board = await W.create(req.body?.name, who(req), db(), req.body?.projectId, req.body?.categories, req.body?.updateIds);
    announce(board.id, 'created', req, board.version);
    res.status(201).json(board);
  }));
  router.get('/updates', wrap(async (req, res) => res.json(await W.updates(db()))));
  // Asking for an asset from a picture on a board (asset-requests.js), for people who may not have Planning.
  router.get('/asset-types', wrap(async (req, res) => res.json(await R.types(db()))));
  router.post('/asset-types', wrap(async (req, res) => res.status(201).json(await R.addType(req.user, req.body?.name, db()))));
  router.get('/:id/asset-context', wrap(async (req, res) => res.json(await R.boardContext(req.user, req.params.id, String(req.query.elements || '').split(',').filter(Boolean), db()))));
  router.get('/:id/asset-requests', wrap(async (req, res) => res.json(await R.ofBoard(req.user, req.params.id, db()))));
  router.post('/:id/asset-requests', wrap(async (req, res) => {
    const out = await R.create(req.user, { ...req.body, pageId: undefined, boardId: req.params.id }, db());
    try { require('../events').broadcast('asset-request.changed', { id: out.id, boardId: out.boardId, status: out.status }); } catch { /* nobody listening */ }
    res.status(201).json(out);
  }));
  router.get('/categories', wrap(async (req, res) => res.json(await W.categories(db()))));
  router.get('/projects', wrap(async (req, res) => res.json(await W.projects(db()))));
  router.post('/projects', wrap(async (req, res) => {
    const p = await W.createProject(req.body?.name, who(req), db());
    announce(p.id, 'projects', req);
    res.status(201).json(p);
  }));
  router.patch('/projects/:pid', wrap(async (req, res) => {
    const p = await W.renameProject(req.params.pid, req.body?.name, db());
    announce(p.id, 'projects', req);
    res.json(p);
  }));
  router.delete('/projects/:pid', wrap(async (req, res) => {
    await W.removeProject(req.params.pid, db());
    announce(req.params.pid, 'projects', req);
    res.json({ ok: true });
  }));
  router.get('/deleted', wrap(async (req, res) => res.json(await W.deleted(db()))));
  router.get('/:id', wrap(async (req, res) => res.json(await W.get(req.params.id, db()))));
  // An open board catching up: only the shapes saved since ?since=<version> (see W.changes).
  router.get('/:id/changes', wrap(async (req, res) => res.json(await W.changes(req.params.id, req.query.since, db()))));
  router.get('/:id/elements/:elementId/author', wrap(async (req, res) => res.json(await W.author(req.params.id, req.params.elementId, db()))));
  router.put('/:id/scene', wrap(async (req, res) => {
    const out = await W.save(req.params.id, req.body || {}, who(req), db());
    if (out.saved) announce(req.params.id, 'scene', req, out.version);
    res.json(out);
  }));
  router.patch('/:id', wrap(async (req, res) => {
    const board = await W.rename(req.params.id, { name: req.body?.name, projectId: req.body?.projectId, categories: req.body?.categories, updateIds: req.body?.updateIds }, db());
    announce(board.id, 'name', req, board.version);
    res.json(board);
  }));
  router.delete('/:id', wrap(async (req, res) => {
    await W.remove(req.params.id, who(req), db());
    announce(req.params.id, 'removed', req);
    res.json({ ok: true });
  }));
  router.post('/:id/restore', wrap(async (req, res) => {
    const board = await W.restore(req.params.id, who(req), db());
    announce(board.id, 'restored', req, board.version);
    res.json(board);
  }));
  router.get('/:id/versions', wrap(async (req, res) => res.json(await W.versions(req.params.id, db()))));
  router.get('/:id/versions/:vid', wrap(async (req, res) => res.json(await W.version(req.params.id, req.params.vid, db()))));
  router.post('/:id/versions/:vid/restore', wrap(async (req, res) => {
    const board = await W.restoreVersion(req.params.id, req.params.vid, who(req), db());
    announce(board.id, 'scene', req, board.version);
    res.json(board);
  }));
  router.post('/:id/files', wrap(async (req, res) => res.json(await W.addFiles(req.params.id, req.body?.files, who(req), db()))));
  router.get('/:id/files', wrap(async (req, res) => {
    const ids = typeof req.query.ids === 'string' && req.query.ids ? req.query.ids.split(',') : null;
    res.json({ files: await W.files(req.params.id, ids, db()) });
  }));
  // Cursors: nothing is stored, it only goes out on /api/events. The page sends a few a second.
  router.post('/:id/pointer', (req, res) => {
    const b = req.body || {};
    const gone = b.gone === true;
    const x = Number(b.x), y = Number(b.y);
    if (!gone && !(Number.isFinite(x) && Number.isFinite(y) && Math.abs(x) < 1e7 && Math.abs(y) < 1e7)) {
      return res.status(400).json({ error: 'x and y must be numbers' });
    }
    try {
      require('../events').broadcast('whiteboard.pointer', {
        id: String(req.params.id).slice(0, 100), userId: req.user?.id || null, name: req.user?.name || 'Someone',
        ...(gone ? { gone: true } : { x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10, down: b.down === true }),
      });
    } catch { /* nobody listening */ }
    res.status(204).end();
  });
  router.get('/:id/files/:fileId', wrap(async (req, res) => {
    const f = await W.file(req.params.id, req.params.fileId, db());
    res.set('Content-Type', f.mimeType);
    res.set('Cache-Control', 'private, max-age=31536000, immutable');
    res.set('X-Content-Type-Options', 'nosniff');
    res.send(f.data);
  }));
  router.put('/:id/preview', wrap(async (req, res) => {
    await W.setPreview(req.params.id, req.body?.dataURL ?? null, db());
    announce(req.params.id, 'preview', req);
    res.json({ ok: true });
  }));
  return router;
}

module.exports = { whiteboardRouter };
