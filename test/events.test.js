// The live-updates stream ends itself before Railway would cut it off.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { addClient, broadcast } = require('../src/events');

test('a stream gets events, then ends cleanly at its time limit', async () => {
  const server = http.createServer((req, res) => addClient(req, res, null, 300)).listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/`);
    broadcast('plan.changed', { spaceId: 's1' });
    const text = await res.text(); // rejects if the connection is cut rather than ended
    assert.match(text, /event: connected/);
    assert.match(text, /event: plan\.changed\ndata: \{"spaceId":"s1"\}/);
    broadcast('plan.changed', { spaceId: 's2' }); // nobody left: no write after the end
  } finally { server.close(); }
});
