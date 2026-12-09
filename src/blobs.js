// blobs.js — the files that used to be kept inside the database, moved out to the bucket.
//
// On 2026-11-27 the 500 MB database disk filled up and Postgres stopped. Most of that room was
// files: model .blends and previews, Studio FBX and .rbxm files, part textures, and images from
// Discord. They're now kept in the bucket (bucket.js), and the database keeps where each one is.
//
// How it works, so the code that saves these files didn't have to change:
//   - Saving still writes the file into its column (ModelFile.blend, BoardImage.data…).
//   - Every few minutes, move() copies each one found there into the bucket, notes the key in the
//     row's "stored" column ({ blend: { key, size } }) and empties the column.
//   - Reading goes through load(): the column if it's still there, else the bucket.
//   - Clearing a file clears both (clear()), and sweep() deletes bucket files no row points at.
// Without a bucket set up, nothing moves and everything works as before.

const crypto = require('crypto');
const bucket = require('./bucket');

// Every column whose files move, by table.
const COLUMNS = {
  ModelFile: ['blend', 'glb', 'editedBlend', 'editedGlb', 'studioFbx', 'rbxm'],
  ModelTexture: ['data'],
  BoardImage: ['data'],
};
const PREFIX = 'db/';

const has = async (prisma, table) => (await prisma.$queryRawUnsafe(`SELECT to_regclass($1) IS NOT NULL AS ok`, `"${table}"`))[0].ok;

// Called by each table's own ensureSchema once it has made the table, and before moving.
const ready = new WeakMap();
async function ensureSchema(prisma, tables = Object.keys(COLUMNS)) {
  if (!ready.has(prisma)) ready.set(prisma, new Set());
  const done = ready.get(prisma);
  for (const table of [].concat(tables)) {
    if (done.has(table) || !(await has(prisma, table))) continue;
    await prisma.$executeRawUnsafe(`ALTER TABLE "${table}" ADD COLUMN IF NOT EXISTS "stored" JSONB NOT NULL DEFAULT '{}'::jsonb`);
    // A file kept in the bucket leaves its column empty.
    for (const col of COLUMNS[table]) await prisma.$executeRawUnsafe(`ALTER TABLE "${table}" ALTER COLUMN "${col}" DROP NOT NULL`);
    done.add(table);
  }
}

const json = v => (typeof v === 'string' ? JSON.parse(v) : v || {});

// SQL for "this file is there", its size in bytes, and clearing it (in an UPDATE's SET).
const present = col => `("${col}" IS NOT NULL OR "stored" ? '${col}')`;
const sizeOf = col => `COALESCE(octet_length("${col}")::bigint, ("stored"->'${col}'->>'size')::bigint, 0)`;
const clear = (...cols) => `${cols.map(c => `"${c}" = NULL`).join(', ')}, "stored" = "stored"${cols.map(c => ` - '${c}'`).join('')}`;

// A file from a row that has the column and "stored" in it. null when there's none.
async function load(row, col) {
  if (!row) return null;
  if (row[col] != null) return Buffer.from(row[col]);
  const s = json(row.stored)[col];
  if (!s?.key) return null;
  const data = await bucket.get(s.key);
  if (!data) throw Object.assign(new Error('That file is missing from storage'), { status: 410 });
  return data;
}

// Moves files out of the database into the bucket, a few at a time. Returns how many moved.
async function move(prisma, { limit = 20 } = {}) {
  if (!bucket.isConfigured()) return { moved: 0, bytes: 0 };
  await ensureSchema(prisma);
  let moved = 0, bytes = 0;
  for (const [table, cols] of Object.entries(COLUMNS)) {
    if (!(await has(prisma, table))) continue;
    for (const col of cols) {
      const rows = await prisma.$queryRawUnsafe(`SELECT id FROM "${table}" WHERE "${col}" IS NOT NULL LIMIT ${Math.max(1, limit - moved)}`);
      for (const { id } of rows) {
        const [row] = await prisma.$queryRawUnsafe(`SELECT "${col}" AS data, "stored", md5("${col}") AS sum FROM "${table}" WHERE id = $1`, id);
        if (!row?.data) continue;
        const data = Buffer.from(row.data);
        const key = `${PREFIX}${table}/${id}/${col}-${crypto.randomBytes(6).toString('hex')}`;
        await bucket.put(key, data, 'application/octet-stream');
        // Only if nobody saved a new file meanwhile (the sum still matches).
        const done = await prisma.$executeRawUnsafe(`UPDATE "${table}" SET "${col}" = NULL,
            "stored" = jsonb_set("stored", ARRAY[$2], $3::jsonb) WHERE id = $1 AND md5("${col}") = $4`,
          id, col, JSON.stringify({ key, size: data.length }), row.sum);
        // A file it replaces is left for sweep(): another row may point at it too (a texture copied to a split part).
        if (done) {
          moved++; bytes += data.length;
        } else {
          await bucket.remove(key).catch(() => {});
        }
        if (moved >= limit) return { moved, bytes };
      }
    }
  }
  return { moved, bytes };
}

// Bucket files under db/ that no row points at any more (the row or its file was deleted).
// Only ones older than an hour, so a file being moved right now is never caught.
async function sweep(prisma, now = new Date()) {
  if (!bucket.isConfigured()) return { removed: 0, bytes: 0 };
  await ensureSchema(prisma);
  const wanted = new Set();
  for (const table of Object.keys(COLUMNS)) {
    if (!(await has(prisma, table))) continue;
    for (const r of await prisma.$queryRawUnsafe(`SELECT v->>'key' AS key FROM "${table}", jsonb_each("stored") AS e(k, v)`)) wanted.add(r.key);
  }
  const old = (await bucket.list(PREFIX)).filter(o => !wanted.has(o.key) && (!o.at || now - o.at > 3600000));
  await bucket.remove(old.map(o => o.key));
  return { removed: old.length, bytes: old.reduce((n, o) => n + o.size, 0) };
}

// Moves everything waiting, then every few minutes (new uploads still land in the database first).
let timer = null;
function start(prisma) {
  if (timer || !bucket.isConfigured()) return;
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      for (;;) {
        const r = await move(prisma, { limit: 20 });
        if (r.moved) console.log(`[Blobs] Moved ${r.moved} file(s) to the bucket (${(r.bytes / 1048576).toFixed(1)} MB)`);
        if (r.moved < 20) break;
      }
    } catch (err) { console.error('[Blobs] Moving files failed:', err.message); }
    busy = false;
  };
  setTimeout(tick, 30 * 1000);
  timer = setInterval(tick, 5 * 60 * 1000);
}

module.exports = { COLUMNS, ensureSchema, present, sizeOf, clear, load, move, sweep, start };
