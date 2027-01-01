import { waitingOnMeForTask } from './format.js';
import { THREAD_ID } from './store.js';
import { oneLine as sanitise } from './text.js';

/**
 * `iac await <thread>`: block until the caller's wait in one thread is answered (or claimed),
 * cleared, or the thread closes. Read-only: it never takes the store lock, writes seen-marks or
 * sweeps. An unchanged poll costs one stat of the thread file; the thread is re-read and
 * re-derived only when its size or mtime changes. No fs.watch: it is unreliable on drvfs.
 *
 * Exit codes: 0 resolved · 1 damaged thread or error · 2 usage or ambiguous wait · 3 timeout ·
 * 4 thread archived or gone · 130/143 interrupted (SIGINT/SIGTERM).
 *
 * `iac await --on-me` (awaitOnMe below): block until a wait appears that the brief's "waiting on
 * <me> for this task" rule would show. Read-only in the same way.
 */

export const AWAIT_INTERVAL_MS = 3_000;
export const AWAIT_MIN_INTERVAL_MS = 1_000;
export const AWAIT_TIMEOUT_MS = 10 * 60_000;
export const AWAIT_MAX_TIMEOUT_MS = 60 * 60_000;
export const AWAIT_LINE_MAX = 200;

/** "3s", "500ms", "10m", "1h" or a bare number of seconds, in ms; NaN when it is none of those. */
export function parseDuration(v) {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h)?\s*$/i.exec(String(v ?? ''));
  if (!m) return NaN;
  return Math.round(Number(m[1]) * { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 }[(m[2] || 's').toLowerCase()]);
}

const fmtMs = (ms) => (ms % 60_000 === 0 && ms ? `${ms / 60_000}m` : `${Math.round(ms / 100) / 10}s`);
/**
 * One line, no control characters (a post body is someone else's text), at most `max` UTF-16
 * units: the shared text.js sanitiser, then whitespace collapsed and trimmed.
 */
export function oneLine(s, max = AWAIT_LINE_MAX) {
  const t = sanitise(s).replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  let cut = max - 1;
  if (/[\ud800-\udbff]/.test(t[cut - 1])) cut--;   // never split a surrogate pair
  return t.slice(0, cut) + '…';
}
const firstLine = (body) => String(body ?? '').split('\n').find((l) => l.trim()) || '';
const pair = (w) => `${w.post}/${w.on}`;

/** A sleep that ends early, resolving, when `signal` aborts. */
export function abortableSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => { clearTimeout(t); signal?.removeEventListener('abort', done); resolve(); };
    const t = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/** Is wait `w` still outstanding (neither answered nor cleared, by verified events)? */
const outstanding = (w) => w.state !== 'answered' && w.state !== 'cleared';

/**
 * Pick the one wait to watch. `post`/`on` narrow. Without `post`, an identity (`me`) limits the
 * candidates to the waits this instance raised, and outstanding waits are preferred: an
 * already-resolved one is chosen (and reported at once) only when none is outstanding, so an
 * await started after the answer landed still ends. Returns { wait } or { code: 2, message }.
 */
export function selectWait(view, { post, on, me, instance, fallback } = {}) {
  const listed = (ws) => ws.map((w) => `${pair(w)} (${w.state})`).join(', ');
  let pool = view.waits;
  if (post) pool = pool.filter((w) => w.post === post);
  if (on) pool = pool.filter((w) => w.on === on);
  if (!pool.length) {
    return { code: 2, message: `no wait${post ? ` raised by post ${post}` : ''}${on ? ` on ${on}` : ''} in ${view.id}${view.waits.length ? `; waits here: ${listed(view.waits)}` : ''}` };
  }
  let cands = pool;
  if (!post && me) {
    cands = pool.filter((w) => w.from === me && (!w.fromInstance || w.fromInstance === instance ||
      (fallback && w.fromInstance === `${me}@${w.fromProject}`)));
    if (!cands.length) {
      return { code: 2, message: `no wait in ${view.id} was raised by this ${me} instance${instance ? ` (${instance})` : ''}: pass --post <id> [--on <agent>] to watch one. Waits here: ${listed(pool)}` };
    }
  }
  if (!post) { const open = cands.filter(outstanding); if (open.length) cands = open; }
  if (cands.length > 1) return { code: 2, message: `more than one wait matches in ${view.id}: pass --post <id> and --on <agent>. Matching: ${listed(cands)}` };
  return { wait: cands[0] };
}

/** The resolution of `w` in `view`, or null while it is still waiting. */
function resolution(view, w, until) {
  const t = view.id;
  if (w.state === 'answered') return { state: 'answered', by: w.answer.author, event: w.answer.id, line: `${t} ${w.post} answered by ${w.answer.author} ${w.answer.id}: ${firstLine(w.answer.body)}` };
  if (w.state === 'cleared') return { state: 'cleared', by: w.clear.author, event: w.clear.id, line: `${t} ${w.post} cleared by ${w.clear.author} ${w.clear.id}: ${firstLine(w.clear.reason)}` };
  if (view.closed) return { state: 'closed', by: null, event: null, line: `${t} ${w.post} closed` };
  if (until === 'claimed' && w.claimedBy) return { state: 'claimed', by: w.claimedBy, event: w.claim.id, line: `${t} ${w.post} claimed by ${w.claimedBy} ${w.claim.id}: ${firstLine(w.claim.body)}` };
  return null;
}
const waitingStatus = (w) => (w.claimedBy ? `claimed by ${w.claimedBy}${w.staleClaim ? ' (stale claim, owner unchanged)' : ''}` : w.stalled ? 'stalled' : w.state === 'expired' ? 'unclaimed, expired' : 'unclaimed');

/**
 * Block until the wait resolves. `clock` (monotonic by default) and `sleep(ms, signal)` are
 * injectable (tests pass fake ones); `note` receives stderr-worthy remarks. Returns
 * { code, state, line, ...fields }. A problem that may be transient (damage, a read error such as
 * EBUSY, the watched wait missing from the file) is confirmed on the next poll before it ends
 * the wait with exit 1: a write or a scanner may have been in the way.
 */
export async function awaitWait(agora, opts, { clock = () => performance.now(), sleep = abortableSleep, signal, note = () => {} } = {}) {
  const { thread, post, on, until = 'answered', me, instanceFor, fallback } = opts;
  const timeoutMs = opts.timeoutMs ?? AWAIT_TIMEOUT_MS;
  const intervalMs = opts.intervalMs ?? AWAIT_INTERVAL_MS;
  // exit 0 and 3 are the one-line answers an agent reads; the rest are kept whole (a usage
  // listing must not lose its hint to the cap), only stripped of control characters
  const result = (code, state, line, extra = {}) => ({ code, state, thread, ...extra, line: oneLine(line, code === 0 || code === 3 ? AWAIT_LINE_MAX : Infinity) });
  if (!THREAD_ID.test(String(thread || ''))) return result(2, 'usage', `bad thread id: ${thread}`);
  const store = agora.store;
  const gone = () => (store.isArchived(thread)
    ? result(4, 'archived', `${thread} was archived (expired); it takes no more activity: iac show ${thread} reads it`)
    : result(4, 'gone', `${thread} is gone: no such thread in ${store.threadsDir}`));
  const ids = () => (wait ? { post: wait.post, on: wait.on } : {});
  const start = clock();
  let lastKey = null; let view = null; let wait = null; let warned = 0; let wasLocked = false;
  let suspect = null;   // { kind, line }: a problem seen once, ended on only if the next poll sees it too
  const trouble = (kind, line) => {
    if (suspect?.kind === kind) return result(1, kind, line, ids());
    suspect = { kind, line }; return null;
  };
  for (;;) {
    if (signal?.aborted) return result(signal.reason === 'SIGTERM' ? 143 : 130, 'interrupted', `${thread} await interrupted`, ids());
    let st; let fresh = false; let r = null;
    try {
      st = store.threadStat(thread);
      if (!st) return gone();
      const key = `${st.size}:${st.mtimeMs}`;
      // re-read only on a change, or to confirm a problem seen once
      if (key !== lastKey || suspect) {
        lastKey = key; store.invalidate();
        view = agora.awaitView(thread); fresh = true;
        if (!view) return gone();
      }
    } catch (e) {
      const first = String(e.message || e).split('\n')[0];
      r = trouble('error', e?.iacUnreadable && e.thread === thread
        ? first
        : `${thread}: cannot read the thread file (${e.code || 'error'}: ${first})`);
      if (r) return r;
    }
    if (fresh) {
      const was = suspect; suspect = null;
      let found = wait && view.waits.find((w) => w.post === wait.post && w.on === wait.on);
      if (!wait) {
        const sel = selectWait(view, { post, on, me, instance: me && instanceFor ? instanceFor(view.project) : null, fallback });
        found = sel.wait || null;
        // damage first: in a damaged thread "no such wait" may only mean its line is unreadable
        if (!found && !view.damaged) return result(sel.code, 'usage', sel.message);
      }
      const res = found && resolution(view, found, until);
      if (res) return result(0, res.state, res.line, { post: found.post, on: found.on, by: res.by, event: res.event });
      if (view.damaged) {
        suspect = was;
        if ((r = trouble('damaged', `${thread} is damaged (${view.damage}); not waiting on it: iac verify ${thread}`))) return r;
      } else if (!found) {
        suspect = was;
        if ((r = trouble('vanished', `${thread}: the watched wait ${wait.post}/${wait.on} is no longer in the thread file; iac verify ${thread}`))) return r;
      }
      if (found) wait = found;
      if (wait && !!wait.locked !== wasLocked) {
        wasLocked = !!wait.locked;
        if (wasLocked) note(`iac await: ${thread} is locked, so ${wait.on} cannot answer there; look for the answer in a new thread, or ask the human to unlock it`);
      }
      if (wait && wait.unverifiedReplies > warned) {
        warned = wait.unverifiedReplies;
        note(`iac await: ${thread} has a reply from ${wait.on} that fails verification; it does not count (iac verify ${thread})`);
      }
    }
    const left = timeoutMs - (clock() - start);
    if (left <= 0) {
      // the deadline ends an unconfirmed problem: report it rather than a timeout on a wait never read
      if (suspect || !wait) return result(1, suspect?.kind || 'error', suspect?.line || `${thread}: could not read the thread`, ids());
      // stalled and expired are time-derived: derive once more so the status is current
      try { const v = agora.awaitView(thread); const w = v?.waits.find((x) => x.post === wait.post && x.on === wait.on); if (w) wait = w; } catch { /* keep the last view */ }
      return result(3, 'timeout', `${thread} ${wait.post} still waiting (${waitingStatus(wait)}${wait.locked ? ', thread locked' : ''}) after ${fmtMs(timeoutMs)}`,
        { post: wait.post, on: wait.on, waiting: waitingStatus(wait), ...(wait.locked ? { locked: true } : {}) });
    }
    await sleep(Math.min(intervalMs, left), signal);
  }
}

const waitKey = (w) => `${w.thread} ${w.post} ${w.on}`;

/**
 * Block until a wait on `me` appears that the brief would list under "waiting on <me> for this
 * task" (format.js waitingOnMeForTask: `project` scope plus global threads plus threads this
 * `instance` opened, or everything without `project`; a wait another instance of the family
 * claimed is not mine). Read-only: no lock, no seen-marks, no sweep.
 *
 * Baseline. The first poll reads the board as it is. By default a qualifying wait that this
 * instance has not acked is reported at once (exit 0, `existing: true`): it is work the agent
 * should handle, and waiting past it would hide it. Waits this instance already acked are the
 * baseline: it knows of them, so they never end the await. With `newOnly`, every qualifying wait
 * present at the first poll is baseline too (a thread read late is covered below), and only one
 * that appears later ends the await.
 * When several qualify, the oldest is reported.
 *
 * Cost per poll: one readdir of threads/ plus one stat per thread file, `concurrency` (16) at a
 * time; a thread is read and re-derived only when it is new or its size or mtime changed (the
 * first poll prefetches every file concurrently, as brief does). On a WSL /mnt/c board a stat
 * costs about as much as a read, so 1,000 threads take about 0.4-0.6 s a poll: keep the
 * interval at its 3 s default or longer there. A thread whose stat or read fails keeps its last
 * derivation and is tried again on the next poll. A thread listed at the start that cannot be
 * read then joins the baseline under the same rule when it first reads, so an unreadable first
 * poll never makes an old wait look new; with `newOnly` a late-read thread baselines only waits
 * whose `since` predates the await's start, so one posted while it was unreadable is still new
 * (and reported with `existing: false`). That late-read comparison trusts writers' wall clocks:
 * skew can cause a miss (writer behind) or a false wake (writer ahead). Threads that read on the
 * first poll are baselined without any clock comparison. A thread unreadable on two polls in a
 * row gets one `note`, and the timeout line counts the threads the last poll could not read.
 *
 * Returns { code, state, line, ...fields }: 0 found · 1 error (threads/ unreadable; do not loop) · 3 timeout · 130/143 interrupted.
 */
export async function awaitOnMe(agora, opts, { clock = () => performance.now(), sleep = abortableSleep, signal, concurrency = 16, note = () => {} } = {}) {
  const { me, project, instance, newOnly = false } = opts;
  const timeoutMs = opts.timeoutMs ?? AWAIT_TIMEOUT_MS;
  const intervalMs = opts.intervalMs ?? AWAIT_INTERVAL_MS;
  const where = project ? `${project} (+global)` : 'all projects';
  const result = (code, state, line, extra = {}) => ({ code, state, on: me, project: project || null, ...extra, line: oneLine(line) });
  const store = agora.store;
  const memo = new Map();   // id -> { key, waits }: the last derivation of each thread file
  const baseline = new Set();   // wait keys that never end this await
  const known = new Set();      // wait keys already there when their thread was first read
  const atStart = new Set();    // threads listed at the first poll and not yet read since
  const streak = new Map();     // id -> consecutive polls on which it could not be read
  const noted = new Set();
  const start = clock();
  const startedAt = agora.now();   // wall time: tells a wait that predates the await from one posted during it
  let listErrors = 0;
  for (let first = true; ; ) {
    if (signal?.aborted) return result(signal.reason === 'SIGTERM' ? 143 : 130, 'interrupted', `await --on-me interrupted`);
    store.invalidate();   // a fresh listing; unchanged threads are answered from `memo`, not the cache
    let ids;
    try { ids = store.threadIdsStrict(); listErrors = 0; } catch (e) {
      const code = e?.code || 'error';
      if (code === 'EPERM' || code === 'EACCES' || ++listErrors >= 2 || timeoutMs - (clock() - start) <= 0) {
        return result(1, 'error', `${store.threadsDir}: cannot list threads (${code}: ${e?.message || e})`);
      }
      await sleep(Math.min(intervalMs, timeoutMs - (clock() - start)), signal);
      continue;
    }
    if (first) for (const id of ids) atStart.add(id);
    const stats = await store.threadStats(ids, { concurrency });
    const changed = []; const failed = new Map();   // id -> error code, this poll
    for (const id of ids) {
      const st = stats.get(id);
      if (st === null) { memo.delete(id); atStart.delete(id); continue; }
      if (st.error) { failed.set(id, st.error); continue; }   // keep what we had; try again next poll
      const key = `${st.size}:${st.mtimeMs}`;
      if (memo.get(id)?.key !== key) changed.push([id, key]);
    }
    for (const id of memo.keys()) if (!stats.has(id)) memo.delete(id);
    for (const id of atStart) if (!stats.has(id)) atStart.delete(id);
    if (changed.length) { try { await store.prefetchThreads({ ids: changed.map(([id]) => id), concurrency }); } catch { /* the sync reads go to disk */ } }
    const initial = new Set();   // threads listed at the start, read for the first time this poll
    agora.snapshot(() => {
      for (const [id, key] of changed) {
        try {
          memo.set(id, { key, waits: agora.threadWaitsOn(id, me) });
          if (atStart.delete(id)) initial.add(id);
        } catch (e) { failed.set(id, e?.code || 'error'); }   // a read error (EBUSY, say): retried next poll
      }
    });
    for (const id of ids) {
      if (!failed.has(id)) { streak.delete(id); continue; }
      const n = (streak.get(id) || 0) + 1; streak.set(id, n);
      if (n >= 2 && !noted.has(id)) { noted.add(id); note(`iac await: ${id} could not be read on two polls in a row (${failed.get(id)}); still watching the rest (iac verify ${id})`); }
    }
    for (const id of streak.keys()) if (!stats.has(id)) streak.delete(id);
    const all = [...memo.values()].flatMap((m) => m.waits).sort((a, b) => Date.parse(a.since) - Date.parse(b.since));
    const qualifying = waitingOnMeForTask(all, { project, instance });
    // the baseline rule, applied to each thread present at the start as soon as it first reads
    for (const w of qualifying) if (initial.has(w.thread) && ((newOnly && (first || Date.parse(w.since) < startedAt)) || (instance && w.claimedBy === instance))) baseline.add(waitKey(w));
    for (const w of qualifying) if (initial.has(w.thread)) known.add(waitKey(w));
    // the baseline covers waits in locked threads too; of those, only ones this instance has not marked read end the await
    const hit = agora.unreadLocked(qualifying, { agent: me, instance }).find((w) => !baseline.has(waitKey(w)));
    if (hit) {
      const damaged = `${hit.locked ? ' (thread locked)' : ''}${hit.damagedLines?.length ? ' (damaged thread)' : ''}`;
      return result(0, 'waiting', `${hit.thread} ${hit.post} waiting on ${me} from ${hit.from}${damaged}: ${firstLine(hit.body)}`,
        { thread: hit.thread, post: hit.post, from: hit.from, threadProject: hit.project, since: hit.since, claimedBy: hit.claimedBy || null, existing: known.has(waitKey(hit)) && (first || Date.parse(hit.since) < startedAt), ...(hit.locked ? { locked: true } : {}) });
    }
    first = false;
    const left = timeoutMs - (clock() - start);
    if (left <= 0) {
      const unreadable = failed.size;
      return result(3, 'timeout', `no ${newOnly ? 'new ' : ''}wait on ${me} for this task in ${where} after ${fmtMs(timeoutMs)}${unreadable ? `; ${unreadable} thread${unreadable > 1 ? 's' : ''} unreadable` : ''}`,
        { baseline: baseline.size, unreadable });
    }
    await sleep(Math.min(intervalMs, left), signal);
  }
}
