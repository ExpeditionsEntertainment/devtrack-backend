// bucket.js — where files are kept: a Railway Bucket (S3-compatible object storage).
//
// The bucket is private: nobody can fetch from it directly. Files are opened through this
// server instead: GET /files/<key> answers with a short-lived signed link to the file
// (a redirect), so the page and Discord can use a plain, lasting address. Keys under
// private/ (receipts) are never served that way; only the code that owns them reads them.
//
// Railway's variables, referenced on the service (see the PR):
//   BUCKET_ENDPOINT, BUCKET_NAME, BUCKET_REGION, BUCKET_ACCESS_KEY_ID, BUCKET_SECRET_ACCESS_KEY
//   FILES_URL     the address files are served from; defaults to https://<this service>/files
//
// The old Cloudflare R2 functions keep their names (uploadBuffer, uploadPrivateFile…), so the code
// that stores bug report attachments and receipts didn't have to change.

const { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, DeleteObjectsCommand,
  ListObjectsV2Command, HeadObjectCommand } = require('@aws-sdk/client-s3');
const crypto = require('crypto');
const fs = require('fs');

const env = () => ({
  endpoint: process.env.BUCKET_ENDPOINT,
  bucket: process.env.BUCKET_NAME,
  region: process.env.BUCKET_REGION || 'auto',
  key: process.env.BUCKET_ACCESS_KEY_ID,
  secret: process.env.BUCKET_SECRET_ACCESS_KEY,
});

let client = null;
let override = null; // tests: a stand-in store (see test/helpers/memory-bucket.js)

function isConfigured() {
  if (override) return true;
  const e = env();
  return !!(e.endpoint && e.bucket && e.key && e.secret);
}

function getClient() {
  if (!client) {
    const e = env();
    client = new S3Client({ region: e.region, endpoint: e.endpoint, credentials: { accessKeyId: e.key, secretAccessKey: e.secret } });
  }
  return client;
}

// Where /files is served from: this service's own public address unless FILES_URL says otherwise.
function filesBase() {
  if (process.env.FILES_URL) return process.env.FILES_URL.replace(/\/+$/, '');
  const domain = process.env.RAILWAY_PUBLIC_DOMAIN;
  return domain ? `https://${domain}/files` : '/files';
}

const encodeKey = key => key.split('/').map(encodeURIComponent).join('/');
const urlFor = key => `${filesBase()}/${encodeKey(key)}`;

// The key of a file this server stored, from its address; null for anything else (Discord, old R2…).
function keyFromUrl(url) {
  if (typeof url !== 'string') return null;
  const base = filesBase();
  for (const b of new Set([base, '/files'])) {
    if (url.startsWith(`${b}/`)) {
      try { return url.slice(b.length + 1).split('/').map(decodeURIComponent).join('/'); } catch { return null; }
    }
  }
  return null;
}

// ── the basics ──

async function put(key, body, mime = 'application/octet-stream') {
  if (override) return override.put(key, body, mime);
  await getClient().send(new PutObjectCommand({ Bucket: env().bucket, Key: key, Body: body, ContentType: mime }));
}

// The whole file as a Buffer, or null when it isn't there.
async function get(key) {
  if (override) return override.get(key);
  try {
    const out = await getClient().send(new GetObjectCommand({ Bucket: env().bucket, Key: key }));
    return Buffer.from(await out.Body.transformToByteArray());
  } catch (err) {
    if (err.name === 'NoSuchKey' || err.$metadata?.httpStatusCode === 404) return null;
    throw err;
  }
}

async function head(key) {
  if (override) return override.head(key);
  try {
    const out = await getClient().send(new HeadObjectCommand({ Bucket: env().bucket, Key: key }));
    return { size: Number(out.ContentLength || 0), type: out.ContentType || null };
  } catch (err) {
    if (err.name === 'NotFound' || err.$metadata?.httpStatusCode === 404) return null;
    throw err;
  }
}

async function remove(keys) {
  keys = [].concat(keys).filter(Boolean);
  if (!keys.length) return 0;
  if (override) return override.remove(keys);
  let n = 0;
  for (let i = 0; i < keys.length; i += 1000) {
    const part = keys.slice(i, i + 1000);
    await getClient().send(new DeleteObjectsCommand({ Bucket: env().bucket, Delete: { Objects: part.map(Key => ({ Key })), Quiet: true } }));
    n += part.length;
  }
  return n;
}

// Every file under a prefix: [{ key, size, at }].
async function list(prefix = '') {
  if (override) return override.list(prefix);
  const out = [];
  let token;
  do {
    const page = await getClient().send(new ListObjectsV2Command({ Bucket: env().bucket, Prefix: prefix, ContinuationToken: token }));
    for (const o of page.Contents || []) out.push({ key: o.Key, size: Number(o.Size || 0), at: o.LastModified ? new Date(o.LastModified) : null });
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  return out;
}

// A signed link that opens the file for `seconds` (S3's "query string" signing, AWS Signature V4).
const rfc3986 = s => encodeURIComponent(s).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const hmac = (k, s) => crypto.createHmac('sha256', k).update(s).digest();
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');

// download: save it under this file name (S3's response-content-disposition) rather than show it.
// Content-Disposition for a download: a plain-ASCII name for old browsers and the real one (RFC 5987).
const attachment = name => `attachment; filename="${String(name).replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${rfc3986(String(name))}`;

async function signedUrl(key, seconds = 3600, now = new Date(), { download } = {}) {
  if (override) return override.signedUrl(key, seconds, { download });
  const e = env();
  // Virtual-hosted style: the bucket is part of the host name.
  const host = `${e.bucket}.${new URL(e.endpoint).host}`;
  const path = '/' + key.split('/').map(rfc3986).join('/');
  const t = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
  const day = t.slice(0, 8);
  const scope = `${day}/${e.region}/s3/aws4_request`;
  const query = Object.entries({
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256', 'X-Amz-Credential': `${e.key}/${scope}`, 'X-Amz-Date': t,
    'X-Amz-Expires': String(seconds), 'X-Amz-SignedHeaders': 'host',
    ...(download ? { 'response-content-disposition': attachment(download) } : {}),
  }).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${rfc3986(k)}=${rfc3986(v)}`).join('&');
  const request = ['GET', path, query, `host:${host}`, '', 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const toSign = ['AWS4-HMAC-SHA256', t, scope, sha256(request)].join('\n');
  const signingKey = ['s3', 'aws4_request'].reduce(hmac, hmac(hmac(`AWS4${e.secret}`, day), e.region));
  return `https://${host}${path}?${query}&X-Amz-Signature=${hmac(signingKey, toSign).toString('hex')}`;
}

// ── the old R2 names ──

async function uploadBuffer(buffer, key, mimeType) {
  if (!isConfigured()) return null;
  try {
    await put(key, buffer, mimeType || 'application/octet-stream');
    return urlFor(key);
  } catch (err) {
    console.error('[Bucket] Upload failed:', err.message);
    return null;
  }
}

async function uploadFile(localPath, key, mimeType) {
  if (!isConfigured()) return null;
  return uploadBuffer(fs.readFileSync(localPath), key, mimeType);
}

// Private files (receipts) sit under private/; the key is kept, not an address.
const privateKey = key => (key.startsWith('private/') ? key : `private/${key}`);

async function uploadPrivateFile(localPath, key, mimeType) {
  return uploadPrivateBuffer(fs.readFileSync(localPath), key, mimeType);
}

async function uploadPrivateBuffer(buffer, key, mimeType) {
  if (!isConfigured()) return null;
  try {
    await put(privateKey(key), buffer, mimeType || 'application/octet-stream');
    return privateKey(key);
  } catch (err) {
    console.error('[Bucket] Private upload failed:', err.message);
    return null;
  }
}

async function getPrivateObject(key) {
  const data = await get(privateKey(key));
  return data && { data };
}

async function deletePrivateObject(key) {
  try { await remove(privateKey(key)); return true; } catch (err) { console.error('[Bucket] Delete failed:', err.message); return false; }
}

// ── GET /files/<key> ──

function filesRoute() {
  const router = require('express').Router();
  router.get(/^\/(.+)$/, async (req, res) => {
    let key;
    try { key = req.params[0].split('/').map(decodeURIComponent).join('/'); } catch { return res.status(400).end(); }
    if (!isConfigured() || key.startsWith('private/') || key.includes('..')) return res.status(404).json({ error: 'Not found' });
    try {
      // The link lasts an hour; the browser keeps using it for 50 minutes.
      res.set('Cache-Control', 'private, max-age=3000');
      res.redirect(302, await signedUrl(key, 3600));
    } catch (err) {
      console.error('[Bucket] Could not sign a link:', err.message);
      res.status(502).json({ error: 'Could not open that file' });
    }
  });
  return router;
}

function useStore(store) { override = store; client = null; }

module.exports = {
  isConfigured, put, get, head, remove, list, signedUrl, urlFor, keyFromUrl, filesBase, filesRoute, useStore,
  uploadBuffer, uploadFile, uploadPrivateFile, uploadPrivateBuffer, getPrivateObject, deletePrivateObject,
  isPrivateConfigured: isConfigured,
};
