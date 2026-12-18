// blender.js
// Runs Blender with no window, one job at a time, for the model viewer.
//
// BLENDER_PATH points at a Blender that is already installed. Without it, on
// Linux (Railway), the official build is downloaded the first time a model needs it, into
// BLENDER_DIR, by default the temp folder. That is about 385 MB, unpacked to about 1 GB, so it
// isn't fetched at start-up any more: Railway counts those freshly written files as memory for
// hours, and every deploy paid for them even when nobody opened a model. BLENDER_PREFETCH=true
// fetches it at start-up again. railpack.json installs the system libraries it needs.
//
// Where from: download.blender.org first, then Blender's official mirrors (blender.org sits behind
// Cloudflare, which turned Railway away with HTTP 403 on 2026-11-19). BLENDER_URL is tried before
// all of them. Whatever comes down is checked against Blender's own SHA-256 before it's unpacked:
// BLENDER_SHA256, the one known for this version, or the .sha256 list published with the release.
//
// .blend files can carry Python scripts; every run passes -Y so they never run.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { pipeline } = require('stream/promises');
const { Readable, Transform } = require('stream');

const VERSION = process.env.BLENDER_VERSION || '5.2.3';
const SERIES = VERSION.split('.').slice(0, 2).join('.');
const FILE = `blender-${VERSION}-linux-x64.tar.xz`;
const RELEASES = [
  'https://download.blender.org/release',
  'https://mirrors.ocf.berkeley.edu/blender/release',
  'https://mirror.clarkson.edu/blender/release',
  'https://ftp.nluug.nl/pub/graphics/blender/release',
];
// From https://download.blender.org/release/Blender5.2/blender-5.2.3.sha256
const KNOWN_SHA256 = { '5.2.3': '78486c018b4443efe5e75ab54c290ed8c15abafd249b862c2c9ce2530a918eec' };
const HEADERS = { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) blender-download' };
const DIR = process.env.BLENDER_DIR || path.join(os.tmpdir(), 'devtrack-blender');
const SCRIPTS = path.join(__dirname, 'blender');
const RUN_MS = 5 * 60 * 1000;

let installing = null;

const sources = () => [process.env.BLENDER_URL, ...RELEASES.map(r => `${r}/Blender${SERIES}/${FILE}`)].filter(Boolean);
const host = url => { try { return new URL(url).host; } catch { return url; } };

// The SHA-256 the download must have.
async function expectedSha256(get = fetch) {
  if (process.env.BLENDER_SHA256) return process.env.BLENDER_SHA256.trim().toLowerCase();
  if (KNOWN_SHA256[VERSION]) return KNOWN_SHA256[VERSION];
  for (const r of RELEASES) {
    try {
      const res = await get(`${r}/Blender${SERIES}/blender-${VERSION}.sha256`, { headers: HEADERS, signal: AbortSignal.timeout(30 * 1000) });
      if (!res.ok) continue;
      const line = (await res.text()).split('\n').find(l => l.trim().endsWith(FILE));
      if (line) return line.trim().split(/\s+/)[0].toLowerCase();
    } catch { /* the next one */ }
  }
  return null;
}

// The archive, from the first place that hands over a file with the right checksum.
async function fetchArchive(archive, get = fetch) {
  const want = await expectedSha256(get);
  if (!want) console.warn(`[Blender] No checksum found for ${FILE}; the download is not checked`);
  const failed = [];
  for (const url of sources()) {
    try {
      const res = await get(url, { headers: HEADERS, signal: AbortSignal.timeout(15 * 60 * 1000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const hash = crypto.createHash('sha256');
      const tee = new Transform({ transform(chunk, enc, done) { hash.update(chunk); done(null, chunk); } });
      await pipeline(Readable.fromWeb(res.body), tee, fs.createWriteStream(archive));
      const got = hash.digest('hex');
      if (want && got !== want) throw new Error(`the file's checksum is wrong (${got.slice(0, 12)}…)`);
      return host(url);
    } catch (err) {
      failed.push(`${host(url)}: ${err.message}`);
      console.error(`[Blender] ${host(url)}: ${err.message}`);
      fs.rmSync(archive, { force: true });
    }
  }
  throw new Error(`Could not download Blender ${VERSION} (${failed.join('; ')})`);
}

async function install() {
  const bin = path.join(DIR, `blender-${VERSION}-linux-x64`, 'blender');
  if (fs.existsSync(bin)) return bin;
  if (process.platform !== 'linux') throw new Error('Set BLENDER_PATH to blender.exe to use the model viewer here.');
  fs.mkdirSync(DIR, { recursive: true });
  const archive = path.join(DIR, `blender-${VERSION}.tar.xz`);
  const started = Date.now();
  console.log(`[Blender] Downloading ${VERSION}…`);
  const from = await fetchArchive(archive);
  console.log(`[Blender] Downloaded from ${from}`);
  await new Promise((resolve, reject) => execFile('tar', ['-xJf', archive, '-C', DIR], { timeout: 10 * 60 * 1000 },
    err => (err ? reject(new Error(`Could not unpack Blender: ${err.message}`)) : resolve())));
  fs.rmSync(archive, { force: true });
  if (!fs.existsSync(bin)) throw new Error('Blender unpacked, but the program is not where it should be.');
  console.log(`[Blender] Ready in ${Math.round((Date.now() - started) / 1000)}s`);
  return bin;
}

function blenderPath() {
  if (process.env.BLENDER_PATH) return Promise.resolve(process.env.BLENDER_PATH);
  if (!installing) installing = install().catch(err => { installing = null; throw err; });
  return installing;
}

// One Blender at a time: each can take a few hundred MB of memory.
let queue = Promise.resolve();
function run(blendFile, script, args) {
  const job = queue.then(async () => {
    const bin = await blenderPath();
    return new Promise((resolve, reject) => {
      // No .blend (an FBX accessory): Blender starts empty and the script imports the file.
      execFile(bin, ['-b', '-Y', '--factory-startup', '-noaudio', ...(blendFile ? [blendFile] : []), '--python-exit-code', '1',
        '--python', path.join(SCRIPTS, script), '--', ...args], { timeout: RUN_MS, maxBuffer: 32 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (!err) return resolve(stdout);
        const said = `${stdout}\n${stderr}`.split('\n').filter(l => /error|exception|could not|unsupported|SystemExit/i.test(l)).slice(-6).join('\n');
        reject(new Error(err.killed ? 'Blender took too long and was stopped.' : (said || err.message).slice(0, 1500)));
      });
    });
  });
  queue = job.catch(() => {});
  return job;
}

// A scratch folder for one job, removed afterwards.
async function withTemp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-model-'));
  try { return await fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// .blend (or .fbx) in, { glb, parts, blender, splits } out. splits: parts to cut into their loose pieces first.
function inspect(blend, format = 'blend', splits = []) {
  return withTemp(async dir => {
    const file = path.join(dir, format === 'fbx' ? 'model.fbx' : 'model.blend');
    fs.writeFileSync(file, blend);
    const glb = path.join(dir, 'model.glb');
    const meta = path.join(dir, 'model.json');
    const extra = [];
    if (splits?.length) {
      const list = path.join(dir, 'splits.json');
      fs.writeFileSync(list, JSON.stringify(splits));
      extra.push(`splits=${list}`);
    }
    if (format === 'fbx') await run(null, 'inspect.py', [glb, meta, file]);
    else await run(file, 'inspect.py', [glb, meta, ...extra]);
    const info = JSON.parse(fs.readFileSync(meta, 'utf8'));
    // config, skinned, armatures, bones: what a rigged .blend (edited and uploaded back) holds
    return { ...info, glb: fs.readFileSync(glb) };
  });
}

// .blend + { rename: {old: new}, drop: [old], embed, scale, fixFaces, accessories, rigs } in, FBX bytes out.
// Each accessory brings its file as data; it's written next to the plan for Blender to add.
function exportFbx(blend, plan) {
  return runExport(blend, plan, 'model.fbx');
}

// The same, saved as a .blend (textures packed in) instead of exported: "Download rigged .blend".
function saveBlend(blend, plan) {
  return runExport(blend, { ...plan, saveBlend: true }, 'rigged.blend');
}

function runExport(blend, plan, outName) {
  return withTemp(async dir => {
    const file = path.join(dir, 'model.blend');
    fs.writeFileSync(file, blend);
    const accessories = (plan.accessories || []).map((a, i) => {
      if (a.inFile) return a; // a weapon in the unit's own file: nothing to bring in
      const accFile = path.join(dir, `accessory${i + 1}.${a.format === 'fbx' ? 'fbx' : 'blend'}`);
      fs.writeFileSync(accFile, a.data);
      const { data, ...rest } = a;
      return { ...rest, path: accFile };
    });
    // Textures uploaded for parts: each image written out for Blender to load (textures.py).
    const textures = (plan.textures || []).map((t, i) => {
      const texFile = path.join(dir, `texture${i + 1}.${t.format === 'png' ? 'png' : 'jpg'}`);
      fs.writeFileSync(texFile, t.data);
      const { data, ...rest } = t;
      return { ...rest, path: texFile };
    });
    const planFile = path.join(dir, 'plan.json');
    fs.writeFileSync(planFile, JSON.stringify({ ...plan, accessories, textures }));
    const out = path.join(dir, outName);
    await run(file, 'export.py', [planFile, out]);
    return fs.readFileSync(out);
  });
}

// Fetch Blender ahead of the first model, so nobody waits for the download: only when
// BLENDER_PREFETCH=true (see the top of this file for why it's off).
function prefetch() {
  if (process.env.BLENDER_PREFETCH !== 'true' || process.env.BLENDER_PATH || process.platform !== 'linux') return;
  setTimeout(() => blenderPath().catch(err => console.error('[Blender]', err.message)), 30 * 1000);
}

module.exports = { inspect, exportFbx, saveBlend, prefetch, VERSION, fetchArchive };
