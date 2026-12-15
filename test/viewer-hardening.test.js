// Viewer request handling and page rendering against hostile input.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import vm from 'node:vm';
import { Agora } from '../src/api.js';
import { serve, MAX_BODY } from '../src/server.js';

function fresh(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-viewer-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const a = new Agora(home, { env: { IAC_PROJECT: 'o/r' }, fsync: false });
  a.init({ human: 'ada', agents: ['fable', 'sol'] });
  return { a, home };
}
async function started(t, a) {
  const log = console.log; console.log = () => {};
  const srv = await serve(a, 0).finally(() => { console.log = log; });
  t.after(() => new Promise((r) => { srv.closeAllConnections?.(); srv.close(r); }));
  return { srv, port: srv.address().port, base: `http://127.0.0.1:${srv.address().port}` };
}
/** A raw HTTP/1.1 request, so the request target and Host are exactly what we write. */
function raw(port, text) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1', () => s.write(text));
    let out = ''; s.on('data', (d) => { out += d; if (/\r\n\r\n/.test(out)) { s.destroy(); resolve(out.split('\r\n')[0]); } });
    setTimeout(() => { s.destroy(); resolve('no response within 3 s'); }, 3000).unref();
    s.on('error', (e) => resolve(`socket ${e.code}`)); s.on('close', () => resolve(out ? out.split('\r\n')[0] : 'closed without a response'));
  });
}
function request(port, { method = 'POST', path: p = '/api/post', headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const rq = http.request({ host: '127.0.0.1', port, path: p, method, headers }, (rs) => {
      let b = ''; rs.on('data', (c) => { b += c; }); rs.on('end', () => resolve({ status: rs.statusCode, body: b }));
    });
    rq.on('error', reject);
    if (typeof body === 'function') body(rq); else rq.end(body);
  });
}
const nonceOf = (html) => /const NONCE = '([0-9a-f]{32})'/.exec(html)[1];

test('viewer: failed directory reads cannot establish an empty notification baseline', async (t) => {
  const { a } = fresh(t);
  const { base } = await started(t, a);
  const read = () => fetch(base + '/api/state');
  const empty = await read();
  assert.equal(empty.status, 200);
  assert.deepEqual((await empty.json()).threads, []);
  const wait = await a.open({ as: 'sol', title: 'Review', body: 'Please review.', kind: 'question', waitingOn: ['fable'] });
  const original = fs.readdirSync;
  let failure, reads = 0;
  try {
    fs.readdirSync = function (dir, ...args) {
      if (dir === a.store.threadsDir) {
        reads++;
        if (failure) throw Object.assign(new Error('synthetic path detail'), { code: failure });
      }
      return original.call(this, dir, ...args);
    };
    for (failure of ['EACCES', 'EPERM', 'EBUSY', 'ENOENT']) {
      const unavailable = await read();
      assert.equal(unavailable.status, 503, failure);
      assert.deepEqual(await unavailable.json(), { error: 'Thread list unavailable. Retry refresh.' });
      assert.deepEqual(a.store.threadIds(), []);
      assert.deepEqual(a.store.threadNames(), []);
    }
    failure = null;
    reads = 0;
    const recovered = await read();
    assert.equal(recovered.status, 200);
    const state = await recovered.json();
    assert.equal(reads, 1, 'threads and waits share one listing');
    assert.deepEqual(state.threads.map(t => t.id), [wait.thread]);
    assert.deepEqual(state.waiting.map(w => w.post), [wait.post]);
  } finally {
    fs.readdirSync = original;
  }
});

test('viewer: an unparseable request target is a 4xx and the server keeps serving', async (t) => {
  const { a } = fresh(t);
  const { port, base } = await started(t, a);
  assert.match(await raw(port, `GET // HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`), /^HTTP\/1\.1 400 /);
  assert.match(await raw(port, `GET http://[ HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`), /^HTTP\/1\.1 4\d\d /);
  // the Host check runs first: a rebound host never reaches URL parsing
  assert.match(await raw(port, `GET // HTTP/1.1\r\nHost: evil.example\r\n\r\n`), /^HTTP\/1\.1 403 /);
  assert.equal((await fetch(base + '/api/state')).status, 200, 'still serving after malformed requests');
});

test('viewer: the page is sent with a CSP that runs only its own nonced script, and refuses framing', async (t) => {
  const { a } = fresh(t);
  const { base } = await started(t, a);
  const r = await fetch(base + '/');
  const html = await r.text();
  const csp = r.headers.get('content-security-policy') || '';
  const m = /script-src 'nonce-([A-Za-z0-9+/=]+)'/.exec(csp);
  assert.ok(m, `CSP names a script nonce: ${csp}`);
  assert.ok(html.includes(`<script nonce="${m[1]}">`), 'the page script carries the same nonce');
  assert.equal((html.match(/<script\b/g) || []).length, 1, 'exactly one script element');
  assert.doesNotMatch(html, /__IAC_(SCRIPT_)?NONCE__/, 'both placeholders are filled');
  assert.doesNotMatch(csp, /script-src[^;]*'unsafe-inline'/);
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /base-uri 'none'/);
  assert.match(csp, /form-action 'none'/);
  assert.doesNotMatch(csp, /data:/, 'no data: source anywhere in the policy');
  assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  const r2 = await fetch(base + '/');
  const m2 = /script-src 'nonce-([^']+)'/.exec(r2.headers.get('content-security-policy'));
  assert.equal(m2[1], m[1], 'one nonce per server start');
  const other = await started(t, a);
  const m3 = /script-src 'nonce-([^']+)'/.exec((await fetch(other.base + '/')).headers.get('content-security-policy'));
  assert.notEqual(m3[1], m[1], 'a fresh nonce on every server start');
  assert.ok(Buffer.from(m[1], 'base64').length >= 16, 'at least 128 bits');
  assert.equal((await fetch(base + '/api/state')).headers.get('x-content-type-options'), 'nosniff');
});

test('viewer: a malformed or oversized body is a 400/413, never buffered whole or a 500', async (t) => {
  const { a } = fresh(t);
  const { port, base } = await started(t, a);
  const nonce = nonceOf(await (await fetch(base + '/')).text());
  const h = { 'content-type': 'application/json', 'x-iac-nonce': nonce };
  const bad = await request(port, { headers: h, body: '{nope' });
  assert.equal(bad.status, 400); assert.doesNotMatch(bad.body, /SyntaxError|Unexpected token/);
  assert.equal((await request(port, { headers: h, body: 'null' })).status, 400);
  assert.equal((await request(port, { headers: h, body: '[]' })).status, 400);
  assert.equal((await request(port, { headers: h, body: '"x"' })).status, 400);
  assert.match(await raw(port, `POST /api/post HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\ncontent-type: application/json\r\nx-iac-nonce: ${nonce}\r\ncontent-length: ${MAX_BODY + 1}\r\n\r\n{`), /^HTTP\/1\.1 413 /, 'declared length over the cap is refused before reading');
  // chunked, no declared length: stops buffering at the cap and still answers on the same socket
  const big = await request(port, { headers: h, body: (rq) => { const c = Buffer.alloc(256 * 1024, 0x20); for (let i = 0; i < 6; i++) rq.write(c); rq.end(); } });
  assert.equal(big.status, 413);
  // wrongly typed fields are the client's mistake: 400, never a 500
  for (const [p, b] of [['/api/post', ''], ['/api/post', '{"thread":{},"body":"x"}'], ['/api/post', '{"thread":"t-1","body":7}'], ['/api/post', '{"thread":"t-1","body":"x","re":{}}'], ['/api/post', '{"thread":"t-1","body":"x","kind":1}'],
    ['/api/post', '{"thread":"t-1","body":"x","waitingOn":"sol"}'], ['/api/open', '{"title":["x"],"body":"x"}'],
    ['/api/action', '{"action":"lock","thread":["x"]}'], ['/api/action', '{}']]) {
    const r = await request(port, { path: p, headers: h, body: b });
    assert.equal(r.status, 400, `${p} ${b}: ${r.body}`);
  }
  assert.equal(a.threads().length, 0, 'no refused body may write');
  assert.equal((await fetch(base + '/api/state')).status, 200);
});

test('viewer: Origin pins (null, userinfo trick, cross-origin GET) are refused', async (t) => {
  const { a } = fresh(t);
  const { port, base } = await started(t, a);
  const nonce = nonceOf(await (await fetch(base + '/')).text());
  const body = JSON.stringify({ title: 'x', kind: 'status', body: 'x' });
  for (const origin of ['null', 'http://127.0.0.1:80@evil.example', 'https://evil.example']) {
    const r = await request(port, { path: '/api/open', headers: { 'content-type': 'application/json', 'x-iac-nonce': nonce, origin }, body });
    assert.equal(r.status, 403, origin);
  }
  assert.equal((await request(port, { method: 'GET', path: '/api/state', headers: { origin: 'https://evil.example' } })).status, 403);
  assert.equal(a.threads().length, 0);
});

/**
 * Run the page's own script in a VM with an inert DOM, then render a thread with its own thread().
 * Everything the script touches at load is a stub; only the pure render path is real.
 */
function pageRenderer(html) {
  const src = html.slice(html.indexOf('>', html.indexOf('<script')) + 1, html.lastIndexOf('</script>'));
  const stub = new Proxy(function () {}, {
    get: (_, k) => (k === Symbol.toPrimitive ? () => '' : k === 'then' ? undefined : stub),
    apply: () => stub, construct: () => stub, set: () => true,
  });
  const ctx = vm.createContext({
    document: stub, window: stub, localStorage: stub, navigator: stub, Notification: stub, location: stub, history: stub,
    matchMedia: () => stub, getComputedStyle: () => stub, requestAnimationFrame: () => 0,
    setInterval: () => 0, setTimeout: () => 0, clearTimeout: () => {}, clearInterval: () => {},
    fetch: () => new Promise(() => {}), console, URL, Date, Intl, Math, JSON,
  });
  vm.runInContext(`${src}\n;globalThis.__render = (s, t) => { state = s; return thread(t); };`, ctx);
  return ctx.__render;
}

test('viewer: forged post fields and a javascript: issueUrl render as text, not markup', async (t) => {
  const { a } = fresh(t);
  const { thread, post: openPost } = await a.open({ as: 'fable', title: 'Legit', kind: 'question', body: 'hello', project: 'o/r', waitingOn: ['sol'] });
  const file = a.store.threadPath(thread);
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  const tmpl = JSON.parse(lines[lines.length - 1]);
  const payload = '"><img src=x onerror=alert(1)>';
  const forged = { ...tmpl, type: 'post', kind: 'answer', author: 'mallory', sig: 'AAAA', body: 'forged',
    id: `p-1${payload}`, ts: `Jan 1 2026 12:00 (${payload})`, re: `p-2${payload}`, issueUrl: 'javascript:alert(document.domain)' };
  fs.appendFileSync(file, JSON.stringify(forged) + '\n');
  const { base } = await started(t, a);
  const state = await (await fetch(base + '/api/state')).json();
  const tv = state.threads.find((x) => x.id === thread);
  assert.ok(tv.posts.some((p) => p.author === 'mallory'), 'the forged line is served (unverified), so rendering must neutralise it');
  if (!tv.issueUrl) tv.issueUrl = 'javascript:alert(document.domain)';
  tv.cooldown = { active: true, authors: [`x${payload}`, 'sol'] };
  // values the server normally computes or validates are escaped too (defence in depth)
  tv.status = `open${payload}`;
  tv.posts.find((p) => p.author === 'mallory').kind = `answer${payload}`;
  // ids that collide with the composer's element ids stay namespaced
  tv.posts.push({ ...tv.posts.find((p) => p.author === 'mallory'), id: 'send', kind: 'answer' }, { ...tv.posts.find((p) => p.author === 'mallory'), id: 'body', kind: 'answer' });
  tv.waitClears = [...(tv.waitClears || []), { id: 'send', author: 'mallory', ts: tmpl.ts, post: 'p-y', on: 'sol', reason: 'r', verified: false }, { id: `e-1${payload}`, author: 'mallory', ts: tmpl.ts, post: 'p-x', on: 'sol', reason: 'r', verified: false }];
  const out = pageRenderer(await (await fetch(base + '/')).text())(state, tv);
  assert.doesNotMatch(out, /<img/i, 'no injected element');
  for (const id of ['send', 'body']) assert.equal(out.split(`id="${id}"`).length - 1, 1, `only the composer's own #${id}; a store id never takes it`);
  assert.match(out, /<article class="post" id="post-send">/);
  assert.ok(openPost && out.includes(`href="#post-${openPost}"`), 'wait-timeline links point at the namespaced anchor');
  assert.match(out, /href="#post-p-2&quot;&gt;&lt;img/, 'reply links point at the namespaced anchor');
  assert.doesNotMatch(out, /href="javascript:/i, 'no javascript: link');
  assert.match(out, /escalated to javascript:alert/, 'the unsafe URL is still shown, as text');
  assert.match(out, /&lt;img src=x onerror=alert\(1\)&gt;/, 'the payload is visible as escaped text');
  // a real https issue link still renders as a link, opened without an opener
  tv.issueUrl = 'https://example.com/escalated/1';
  assert.match(pageRenderer(await (await fetch(base + '/')).text())(state, tv), /<a href="https:\/\/example\.com\/escalated\/1" target="_blank" rel="noopener noreferrer">/);
});
