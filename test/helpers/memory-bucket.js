// A bucket in memory for tests: bucket.useStore(memoryBucket()) and everything that keeps files uses it.

function memoryBucket() {
  const files = new Map();
  return {
    files,
    put: async (key, body, type) => { files.set(key, { data: Buffer.from(body), type, at: new Date() }); },
    get: async key => (files.has(key) ? files.get(key).data : null),
    head: async key => (files.has(key) ? { size: files.get(key).data.length, type: files.get(key).type } : null),
    remove: async keys => { let n = 0; for (const k of keys) n += files.delete(k) ? 1 : 0; return keys.length; },
    list: async (prefix = '') => [...files].filter(([k]) => k.startsWith(prefix)).map(([key, f]) => ({ key, size: f.data.length, at: f.at })),
    signedUrl: async key => `https://signed.example/${key}?sig=1`,
    // Makes a file look older, for the "only ones over an hour/day old" rules.
    age: (key, ms) => { files.get(key).at = new Date(Date.now() - ms); },
  };
}

module.exports = { memoryBucket };
