const clients = new Set();

// Railway cuts any request at 15 minutes, which browsers log as a network error. Ending the stream
// ourselves just before that is a normal close; the page opens a new one a few seconds later.
const MAX_MS = 14 * 60 * 1000;

function send(res, event, payload) {
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function addClient(req, res, _next, maxMs = MAX_MS) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('\n');

  const client = { res, userId: req.user?.id || null };
  clients.add(client);
  send(res, 'connected', { ok: true, timestamp: new Date().toISOString() });

  const close = setTimeout(() => { clients.delete(client); res.end(); }, maxMs);
  close.unref();

  req.on('close', () => {
    clearTimeout(close);
    clients.delete(client);
  });
}

function broadcast(event, payload) {
  const dead = [];
  for (const client of clients) {
    try {
      send(client.res, event, payload);
    } catch (err) {
      dead.push(client);
    }
  }
  dead.forEach(client => clients.delete(client));
}

setInterval(() => {
  broadcast('ping', { timestamp: new Date().toISOString() });
}, 25000).unref();

module.exports = { addClient, broadcast };
