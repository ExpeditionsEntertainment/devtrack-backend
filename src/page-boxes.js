// page-boxes.js
// The boxes under "Pages they can open" on an account (User.pageAccess): what each role starts with,
// and giving existing accounts the boxes added since.

const signin = require('./signin');

const PAGES = new Set(['bugs', 'suggestions', 'expenses', 'admin', 'tasks', 'reports', 'assets', 'revenue', 'planning', 'whiteboard']);

function defaultPageAccess(role) {
  if (['owner', 'admin'].includes(role)) return ['bugs', 'suggestions', 'expenses', 'admin', 'tasks', 'reports', 'assets', 'planning', 'whiteboard'];
  if (role === 'engineer') return ['bugs', 'suggestions', 'tasks', 'reports', 'planning'];
  if (role === 'planner') return []; // Planning and the Whiteboard, which come with the role (middleware/planner.js)
  return ['bugs', 'planning'];
}

const list = role => `ARRAY[${defaultPageAccess(role).map(p => `'${p}'`).join(',')}]::text[]`;
/** The same defaults in SQL, for the role in this column. */
const defaultsSql = col => `CASE WHEN ${col} IN ('owner', 'admin') THEN ${list('admin')} WHEN ${col} = 'engineer' THEN ${list('engineer')}
  WHEN ${col} = 'planner' THEN ARRAY[]::text[] ELSE ${list('qa')} END`;

// Planning used to be open to everyone and the Whiteboard came with Assets. Once, accounts from then get
// the boxes for what they could open. The marker goes in with the change, so a box unticked later stays so.
const ready = new WeakMap();
function ensurePageBoxes(prisma) {
  if (!ready.has(prisma)) {
    const run = (async () => {
      await signin.ensureSchema(prisma);
      await prisma.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "pageAccess" TEXT[]`);
      await prisma.$executeRawUnsafe(`WITH first AS (
          INSERT INTO "AuthSetting" (key, value) VALUES ('planningBoxes', 'given') ON CONFLICT (key) DO NOTHING RETURNING key)
        UPDATE "User" SET "pageAccess" = CASE
          WHEN "pageAccess" IS NULL THEN ${defaultsSql('role')}
          WHEN role IN ('owner', 'admin') OR 'assets' = ANY("pageAccess") THEN "pageAccess" || ARRAY['planning', 'whiteboard']
          ELSE "pageAccess" || ARRAY['planning'] END
        WHERE role <> 'planner' AND EXISTS (SELECT 1 FROM first)`);
    })();
    ready.set(prisma, run);
    run.catch(() => ready.delete(prisma));
  }
  return ready.get(prisma);
}

module.exports = { PAGES, defaultPageAccess, defaultsSql, ensurePageBoxes };
