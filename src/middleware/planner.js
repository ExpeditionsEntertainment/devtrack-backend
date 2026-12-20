// planner.js
// The planner role: Planning and the Whiteboard, and nothing else. Much of the API is open to
// anyone signed in, so a planner is let into the addresses listed here and refused everywhere
// else (middleware/auth.js). Anything added later is closed to planners until it is listed.

const OPEN = ['/api/plan', '/api/whiteboards', '/api/auth', '/api/events', '/api/feature-requests', '/api/search'];
// What a planner's live updates carry: the rest is about reports, tasks and the Assets board.
const EVENTS = new Set(['connected', 'ping', 'plan.changed', 'whiteboard.changed', 'whiteboard.pointer', 'asset-request.changed']);

const isPlanner = user => user?.role === 'planner';
const pathOf = req => String(req.originalUrl || req.url || '').split('?')[0];
const plannerMayOpen = path => OPEN.some(p => path === p || path.startsWith(`${p}/`));

module.exports = { isPlanner, pathOf, plannerMayOpen, plannerHears: event => EVENTS.has(event) };
