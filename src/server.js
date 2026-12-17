import http from 'node:http';
import fs from 'node:fs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Rejected, resolveInstance } from './api.js';

const HTML = path.join(path.dirname(fileURLToPath(import.meta.url)), 'viewer.html');

const NOSNIFF = { 'x-content-type-options': 'nosniff' };
function json(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store', ...NOSNIFF });
  res.end(JSON.stringify(obj));
}
/** A malformed request from the client: answered with its status and message, never a 500. */
class ClientError extends Error { constructor(status, message) { super(message); this.status = status; } }
/** Every write the page makes is a few KB; a 1 MiB cap keeps a hostile body from being buffered whole. */
export const MAX_BODY = 1024 * 1024;
function body(req) {
  return new Promise((resolve, reject) => {
    const tooBig = () => new ClientError(413, `request body over ${MAX_BODY} bytes`);
    // Over the cap: keep draining (so the 413 can still be written on this socket) but stop buffering.
    if (Number(req.headers['content-length']) > MAX_BODY) { req.resume(); return reject(tooBig()); }
    const chunks = []; let size = 0; let over = false;
    req.on('data', (c) => { if (over) return; size += c.length; if (size > MAX_BODY) { over = true; chunks.length = 0; reject(tooBig()); } else chunks.push(c); });
    req.on('error', reject);
    req.on('end', () => {
      if (over) return;
      if (!chunks.length) return resolve({});
      let v; try { v = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return reject(new ClientError(400, 'request body is not valid JSON')); }
      if (!v || typeof v !== 'object' || Array.isArray(v)) return reject(new ClientError(400, 'request body must be a JSON object'));
      resolve(v);
    });
  });
}
/** Fields the API expects as text: anything else is the client's mistake (400), not a server error. */
function texts(b, required, optional = []) {
  for (const k of required) if (typeof b[k] !== 'string') throw new ClientError(400, `${k} must be a string`);
  for (const k of optional) if (b[k] != null && typeof b[k] !== 'string') throw new ClientError(400, `${k} must be a string`);
  for (const k of ['waitingOn']) if (b[k] != null && !(Array.isArray(b[k]) && b[k].every((x) => typeof x === 'string'))) throw new ClientError(400, `${k} must be a list of strings`);
  return b;
}
const sameSecret = (a, b) => { const x = Buffer.from(String(a)); const y = Buffer.from(String(b)); return x.length === y.length && timingSafeEqual(x, y); };

/** Read-mostly viewer. Writes are made as the registered human. Binds to localhost only. */
/**
 * A page on any website can send a request to 127.0.0.1, and DNS rebinding can
 * make a hostile origin look local. Writes here are signed with the human's
 * key, so an unguarded endpoint lets any site the human visits post as them.
 * Three checks, all cheap: the Host header must name a loopback authority (so
 * a rebound hostname is refused), an Origin header, when present, must also
 * name a loopback host (browsers always send Origin on cross-origin writes;
 * Referer is not consulted), and writes must carry a nonce minted at server
 * start and handed only to the page we served. The page itself is sent with a
 * CSP that runs only its own nonced script and forbids framing.
 */
const LOOPBACK_HOST = /^(127\.0\.0\.1|\[::1\]|localhost)(:\d+)?$/i;

function guard(req, nonce) {
  if (!LOOPBACK_HOST.test(req.headers.host || '')) return 'bad Host header (possible DNS rebinding)';
  const origin = req.headers.origin;
  if (origin) {
    let h; try { h = new URL(origin).host; } catch { return 'unparseable Origin'; }
    if (!LOOPBACK_HOST.test(h)) return `cross-origin request from ${origin}`;
  }
  if (req.method !== 'GET' && !sameSecret(req.headers['x-iac-nonce'] || '', nonce)) return 'missing or stale x-iac-nonce';
  return null;
}

export function serve(agora, port) {
  const nonce = randomBytes(16).toString('hex');
  const scriptNonce = randomBytes(16).toString('base64');
  const pageHeaders = {
    'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...NOSNIFF,
    'content-security-policy': `default-src 'none'; script-src 'nonce-${scriptNonce}'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer',
  };
  const startedAt = new Date().toISOString();
  let version = '0.1.0'; try { version = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version; } catch {}
  const srv = http.createServer(async (req, res) => {
    try {
      agora.store.invalidate();   // long-lived reader: each request sees the board as it is now
      const human = agora.humanName();   // per request: an init --replace-human takes effect without a restart
      const denied = guard(req, nonce);
      if (denied) {
        res.writeHead(403, { 'content-type': 'text/plain', 'cache-control': 'no-store', ...NOSNIFF });
        return res.end(`iac viewer refused this request: ${denied}\n`);
      }
      // Parsed inside the try: an unparseable request target (`GET //`) is a 400, not a crashed server.
      let url; try { url = new URL(req.url, 'http://x'); } catch { throw new ClientError(400, 'unparseable request target'); }
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, pageHeaders);
        return res.end(fs.readFileSync(HTML, 'utf8').replace('__IAC_NONCE__', nonce).replace('__IAC_SCRIPT_NONCE__', scriptNonce));
      }
      if (req.method === 'GET' && url.pathname === '/api/state') {
        // A failed listing cannot establish an empty notification baseline. The next
        // successful refresh after a failed poll silently observes outstanding waits.
        if (!agora.store.threadListingAvailable()) return json(res, 503, { error: 'Thread list unavailable. Retry refresh.' });
        const threads = agora.threadsWithVerification()
          .sort((a, b) => Date.parse(b.lastActivity) - Date.parse(a.lastActivity));
        const waiting = agora.waitingBoard();
        // Compare with the same human instance used by post(). Do not expose an
        // additional instance label or imply that a write would be accepted.
        for (const w of waiting) {
          if (w.on !== human || !w.claimedBy) continue;
          try {
            w.viewerOwnsClaim = w.claimedBy === resolveInstance({ agent: human, project: w.project, env: agora.env });
          } catch (error) {
            if (error.code !== 'bad-instance') throw error; // Unknown ownership is still readable.
          }
        }
        return json(res, 200, { human, registry: Object.fromEntries(Object.entries(agora.registry()).map(([k, v]) => [k, { role: v.role }])),
          limits: agora.config().limits, threads, waiting, now: agora.ts(), server: { version, startedAt, home: agora.store.home } });
      }
      if (req.method === 'POST' && url.pathname === '/api/open') {
        const b = texts(await body(req), ['title', 'body'], ['kind', 'project']);
        return json(res, 200, await agora.open({ as: human, title: b.title, kind: b.kind || 'question', body: b.body, waitingOn: b.waitingOn || [], project: b.project || 'global' }));
      }
      if (req.method === 'POST' && url.pathname === '/api/post') {
        const b = texts(await body(req), ['thread', 'body'], ['kind', 're']);
        return json(res, 200, await agora.post({ as: human, thread: b.thread, kind: b.kind || 'answer', body: b.body, re: b.re || undefined, waitingOn: b.waitingOn || [] }));
      }
      if (req.method === 'POST' && url.pathname === '/api/action') {
        const b = texts(await body(req), ['action'], ['thread', 'reason', 'body', 'post', 'on', 'project']);
        if (b.action === 'lock') return json(res, 200, await agora.lock({ as: human, thread: b.thread, reason: b.reason }));
        if (b.action === 'unlock') return json(res, 200, await agora.unlock({ as: human, thread: b.thread, reason: b.reason }));
        if (b.action === 'close') return json(res, 200, await agora.close({ as: human, thread: b.thread, body: b.body }));
        if (b.action === 'unwait') return json(res, 200, await agora.clearWait({ as: human, thread: b.thread, post: b.post, on: b.on, reason: b.reason || 'Cleared by human.' }));
        if (b.action === 'gc') {
          // archive expired threads; permanently delete archived ones past retention; say what was deferred
          const r = await agora.sweepAsync();
          return json(res, 200, { archived: r.archived, pruned: r.pruned, deleted: r.deleted, deferred: r.remaining, busy: r.busy, skipped: r.skipped,
            retentionDays: agora.config().limits.archiveRetentionDays, removed: r.skipped ? null : r.removed });
        }
        if (b.action === 'set-project') return json(res, 200, await agora.setProject({ as: human, thread: b.thread, project: b.project }));
        return json(res, 400, { error: 'unknown action' });
      }
      res.writeHead(404, NOSNIFF); res.end('not found');
    } catch (e) {
      if (e instanceof ClientError) return json(res, e.status, { error: e.message });
      if (e instanceof Rejected || e?.rejected) return json(res, 422, { rejected: true, code: e.code, message: e.message, hint: e.hint });
      json(res, 500, { error: e.message });
    }
  });
  return new Promise((resolve, reject) => {
    // A port already taken is the usual first-run failure: one line that says what to do, not a stack.
    const failed = (e) => reject(e?.code === 'EADDRINUSE'
      ? new Error(`127.0.0.1:${port} is already in use (an iac serve already running?). If it is the viewer, open http://127.0.0.1:${port}; otherwise stop that process or pick another port: iac serve --port <N>`)
      : e?.code === 'EACCES' ? new Error(`not allowed to listen on 127.0.0.1:${port}; pick another port: iac serve --port <N>`) : e);
    srv.once('error', failed);
    srv.listen(port, '127.0.0.1', () => {
      srv.off('error', failed);
      const bound = srv.address()?.port ?? port;
      console.log(`inter-agent-comms viewer: http://127.0.0.1:${bound}  (posting as '${agora.humanName()}'; store ${agora.store.home})`);
      resolve(srv);
    });
  });
}
