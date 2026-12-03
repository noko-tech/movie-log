// Exercise the actual generated transport, with no sockets or real accounts.
const fs = require('node:fs'), vm = require('node:vm'), assert = require('node:assert/strict');
const { test } = require('node:test');
const html = fs.readFileSync(process.argv[2], 'utf8');
const begin = html.indexOf('        const movieNetworkRequests = new Set();');
const end = html.indexOf('        const privacyLogoutKey =', begin);
assert(begin >= 0 && end > begin);
function fixture(fetch) {
  const timers = new Map(); let id = 0;
  const c = { URL, AbortController, Response, fetch, projectUrl: 'https://mock.invalid',
    setTimeout(fn, ms) { assert.equal(ms, 30000); timers.set(++id, fn); return id; },
    clearTimeout(id) { timers.delete(id); } };
  vm.runInNewContext(html.slice(begin, end) + '\nthis.request = movieRequestFetch; this.cancel = () => { for (const c of movieNetworkRequests) c.abort(); };', c);
  return { ...c, timers, expire() { for (const f of [...timers.values()]) f(); } };
}
const url = 'https://mock.invalid/rest/v1/rpc/create_movie_log_with_series_order';
test('success preserves JSON body and headers and disposes the deadline', async () => {
  const f = fixture(async () => new Response('{"status":"saved"}', { headers: { 'Content-Range': '0-0/1' } }));
  const r = await f.request(url, { method: 'POST' });
  assert.deepEqual(await r.json(), { status: 'saved' }); assert.equal(r.headers.get('Content-Range'), '0-0/1'); assert.equal(f.timers.size, 0);
});
test('a held write times out once, aborts the transport and never retries', async () => {
  let calls = 0, signal;
  const f = fixture(async (_, init) => { calls++; signal = init.signal; return new Promise(() => {}); });
  const p = f.request(url, { method: 'POST' }); f.expire();
  await assert.rejects(p, e => e.name === 'TimeoutError'); assert(signal.aborted); assert.equal(calls, 1); assert.equal(f.timers.size, 0);
});
test('body read is bounded even when response headers already arrived', async () => {
  const f = fixture(async () => ({ status: 200, headers: {}, arrayBuffer: () => new Promise(() => {}) }));
  const p = f.request(url); await Promise.resolve(); f.expire();
  await assert.rejects(p, e => e.name === 'TimeoutError');
});
test('logout cancellation cannot adopt a late response and releases the timer', async () => {
  let release;
  const f = fixture(() => new Promise(resolve => { release = resolve; }));
  const p = f.request(url); f.cancel(); await assert.rejects(p, e => e.name === 'AbortError');
  release(new Response('{}')); await Promise.resolve(); assert.equal(f.timers.size, 0);
});
test('caller cancellation is preserved', async () => {
  const f = fixture(async () => new Promise(() => {})), controller = new AbortController();
  const p = f.request(url, { signal: controller.signal }); controller.abort();
  await assert.rejects(p, e => e.name === 'AbortError'); assert.equal(f.timers.size, 0);
});
test('HEAD and bodyless responses remain usable; password login is untouched', async () => {
  const f = fixture(async () => new Response(null, { status: 204 }));
  assert.equal((await f.request(url, { method: 'HEAD' })).status, 204);
  const untouched = new Response('{}'); const g = fixture(async () => untouched);
  assert.equal(await g.request('https://mock.invalid/auth/v1/token', { method: 'POST' }), untouched);
  assert.equal(g.timers.size, 0);
});
