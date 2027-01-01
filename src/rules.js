import { KINDS } from './store.js';
import { hasControl, blankWhenStripped, oneLine, oneLineTitle, titleCap } from './text.js';

const MIN = 60_000;
const HOUR = 3_600_000;

export class Rejected extends Error {
  constructor(code, message, hint) {
    super(message);
    this.code = code;
    this.hint = hint;
    this.rejected = true;
  }
}

/** Pull @names out of a body. Returns lowercased, deduped, in order. */
export function parseMentions(body) {
  // a Set keeps this linear: a body of thousands of distinct @names is parsed inside the store lock
  const out = new Set();
  const re = /(?:^|[^\w@])@([a-zA-Z][\w-]*)/g;
  let m;
  while ((m = re.exec(body || ''))) out.add(m[1].toLowerCase());
  return [...out];
}

/**
 * The human now: config.human when it is registered as a human, else the first registered
 * human (stores from before config.human was kept in step), else config.human.
 */
export function currentHuman(registry, config) {
  const want = config?.human;
  if (typeof want === 'string' && Object.hasOwn(registry, want) && registry[want].role === 'human') return want;
  return Object.keys(registry).find((k) => registry[k]?.role === 'human') || want;
}

/** Resolve mention aliases: `@human` maps to the current human (config.human). */
export function resolveMention(name, registry, config) {
  if (name === 'human') {
    const h = currentHuman(registry, config);
    if (h && Object.hasOwn(registry, h)) return h;
  }
  if (Object.hasOwn(registry, name)) return name;
  return null;
}

/** Detect two non-human authors strictly alternating over the last N turns. A turn is a run of
 *  consecutive posts by one author, so a follow-up the double-post rule lets through (or an ack
 *  and its follow-up) does not break the alternation.
 *  The freeze has no clock: it lifts only when someone else posts (which breaks the alternation). */
export function detectPingPong(posts, limits) {
  const w = limits.pingPongWindow;
  if (posts.length < w) return null;
  const turns = [];
  for (const p of posts) {
    if (turns.length && turns.at(-1).author === p.author) turns.at(-1).human ||= p.authorRole === 'human';
    else turns.push({ author: p.author, human: p.authorRole === 'human' });
  }
  if (turns.length < w) return null;
  const tail = turns.slice(-w);
  const authors = [...new Set(tail.map((t) => t.author))];
  if (authors.length !== 2) return null;
  if (tail.some((t) => t.human)) return null;
  return { authors, since: posts.at(-1).ts, active: true };
}

/** A signed post as the readers see it. Signed history is never rewritten, but a post that
 *  names one target twice (older stores) is still one wait per (post, target) everywhere
 *  waits are listed or counted, so the list is collapsed here, first-seen order kept. */
function derivedPost(ev, projectAtPost, authorRole) {
  const post = { ...ev, projectAtPost, authorRole };
  if (Array.isArray(ev.waitingOn)) post.waitingOn = [...new Set(ev.waitingOn)];
  return post;
}

/** Replay a thread's events into a state object. Pure. */
export function deriveState(id, events, config, registry, now = Date.now()) {
  const L = config.limits;
  const s = {
    id, title: null, opener: null, created: null, project: 'unscoped', posts: [], participants: [],
    waitClears: [],
    locked: false, lockReason: null, autoLocked: false, closed: false, closedAt: null,
    issueUrl: null, lastActivity: null, expiresAt: null, cooldown: null, eventCount: events.length,
    idle: false, idleSince: null,
  };
  let sinceUnlock = 0;
  let opened = false;
  for (const [i, ev] of events.entries()) {
    try {
    const role = (Object.hasOwn(registry, ev.author) ? registry[ev.author]?.role : null) || 'agent';
    switch (ev.type) {
      case 'open':
        // Only an open at event 0 names the thread and its opener. A later one (a splice, or
        // two opens from an id collision before ids were created exclusively) cannot take the thread over, and cannot
        // repair a thread whose event 0 is not an open either. verify flags both.
        if (i === 0) {
          opened = true;
          s.title = ev.title; s.opener = ev.author; s.created = ev.ts; if (ev.project) s.project = ev.project;
          s.openerInstance = ev.instance || `${ev.author}@${s.project}`;
        }
        s.posts.push(derivedPost(ev, s.project, role)); sinceUnlock++; break;
      case 'post':
        s.posts.push(derivedPost(ev, s.project, role)); sinceUnlock++;
        if (ev.issueUrl) s.issueUrl = ev.issueUrl; break;
      case 'lock': s.locked = true; s.lockReason = ev.reason || `locked by ${ev.author}`; s.autoLocked = false; break;
      case 'unlock': s.locked = false; s.lockReason = null; s.autoLocked = false; sinceUnlock = 0; break;
      case 'close': s.closed = true; s.closedAt = ev.ts; s.closedBy = ev.author; break;
      case 'project': s.project = ev.project; s.projectSetBy = ev.author; break;
      case 'wait-clear': {
        const source = s.posts.find((p) => p.id === ev.post && p.waitingOn?.includes(ev.on));
        const owns = role === 'human' || (source && ev.author === source.author && (!source.instance || ev.instance === source.instance));
        if (source && owns) s.waitClears.push({ ...ev, authorRole: role });
        break;
      }
    }
    // Repair audits do not answer waits, change guards, or reset idle/retention. Otherwise
    // the latest timestamp, not the last line: a wall clock stepped backwards (WSL2's time
    // sync does, by up to ~0.7 s) must not move a thread's activity, and so its expiry,
    // earlier. Identical for any history whose timestamps never go backwards.
    if (ev.type !== 'repair' && (s.lastActivity == null || !(Date.parse(ev.ts) < Date.parse(s.lastActivity)))) s.lastActivity = ev.ts;
    } catch { (s.damagedLines ||= []).push({ kind: 'replay-error' }); /* one bad event never takes the board down */ }
  }
  if (!s.closed && !s.locked && sinceUnlock >= L.threadPostCap) {
    s.locked = true; s.autoLocked = true;
    s.lockReason = `post cap of ${L.threadPostCap} reached. A human can unlock; anyone can escalate.`;
  }
  // How many posts the thread takes before the cap above locks it. Null when the cap is not what
  // decides: a closed thread, or one somebody locked by hand.
  s.postsLeft = s.closed || (s.locked && !s.autoLocked) || !Number.isFinite(L.threadPostCap) ? null
    : Math.max(0, Math.ceil(L.threadPostCap) - sinceUnlock);
  s.participants = [...new Set(s.posts.map((p) => p.author))];
  s.cooldown = s.closed ? null : detectPingPong(s.posts, L);
  const ttl = s.closed ? L.closedTtlHours : L.threadTtlHours;
  const base = s.closed ? s.closedAt : s.lastActivity;
  const expiry = base ? Date.parse(base) + ttl * HOUR : null;
  if (expiry === null) s.expiresAt = null;
  else if (Number.isFinite(expiry) && Math.abs(expiry) <= 8.64e15) s.expiresAt = new Date(expiry).toISOString();
  else { s.expiresAt = null; (s.damagedLines ||= []).push({ kind: 'replay-error', reason: 'expiry is not a representable date (bad timestamp or ttl)' }); }
  s.status = s.closed ? 'closed' : s.locked ? 'locked' : s.cooldown?.active ? 'cooldown' : 'open';
  // Structural damage, derived from the valid events: event 0 is not an open (no valid
  // events at all, or any other first event, whatever opens follow it). It is status
  // 'damaged' plus `damage`, and it refuses posts. Line-level damage (torn or malformed
  // lines) lives in `damagedLines`, never sets status and never refuses posts; the
  // caller, which sees the raw lines, turns 'empty' into 'missing-open' when the file had
  // lines that did not parse. verify reports missing-open; gc sweeps a stale empty file.
  if (!opened) {
    s.damage = events.length ? 'missing-open' : 'empty';
    s.status = 'damaged';
    s.title = events.length ? '(damaged: no open event)' : '(damaged: empty thread file)';
  }
  return s;
}

/**
 * Closed-idle, derived only from timestamps and the clock: a thread whose latest activity is
 * older than limits.threadIdleCloseDays and that owes nobody a reply (`hasWait` is the caller's
 * answer, since waits need signature checks) is shown as status 'idle' and leaves the
 * brief, the inbox and the open-thread allowance. Nothing is written and no event changes
 * meaning; any new post moves lastActivity and revives it. Only a plain 'open' thread idles:
 * locked, cooldown, damaged and closed threads keep their own status. Mutates and returns s.
 */
export function applyIdle(s, config, now, hasWait) {
  const d = Number(config.limits.threadIdleCloseDays);
  if (!(d > 0) || s.status !== 'open' || s.closed || !s.lastActivity) return s;
  const idleAt = Date.parse(s.lastActivity) + d * 24 * HOUR;
  if (!Number.isFinite(idleAt) || !(now > idleAt) || hasWait()) return s;
  s.idle = true; s.idleSince = new Date(idleAt).toISOString(); s.status = 'idle';
  // Idle is display and allowance only: expiresAt stays what the open-thread rule gave it
  // (lastActivity + threadTtlHours), so gc retention is independent of idling.
  return s;
}

/**
 * The board-wide guards take `allStates` either as the derived states or as a function that
 * returns them. A function is called only when a check that reads the whole board is reached,
 * so a post that is refused earlier, or that skips those checks (the human, a bypass), never
 * derives the board.
 */
function boardStates(allStates) { return typeof allStates === 'function' ? allStates() : allStates; }

/**
 * When a rolling one-hour limit lets the next post through, as a sentence for a hint: the time
 * the oldest post that still fills it turns an hour old. Empty when no wait would help (a limit
 * of zero) or a post is dated so far ahead that a time of day would mislead. `stamps` are the post times counted against `limit`.
 */
function clearsAt(stamps, limit, now) {
  const recent = stamps.map((ts) => Date.parse(ts)).filter((t) => now - t < HOUR).sort((a, b) => a - b);
  const oldest = recent[recent.length - limit];
  if (oldest === undefined) return '';
  // rounded up to the minute, so a post at the printed time is never still too early
  const at = Math.ceil((oldest + HOUR) / MIN) * MIN;
  if (!(at - now <= 24 * HOUR)) return '';
  return ` This limit clears at ${new Date(at).toISOString().slice(11, 16)} UTC (in ${Math.ceil((at - now) / MIN)} min).`;
}

const familyClearsAt = (states, author, L, now) =>
  clearsAt(states.flatMap((s) => s.posts.filter((p) => p.author === author).map((p) => p.ts)), L.familyGlobalPerHour, now);

function countRecent(posts, author, now, windowMs) {
  return posts.filter((p) => p.author === author && now - Date.parse(p.ts) < windowMs).length;
}

function eventInstance(post, project) { return post.instance || `${post.author}@${project}`; }
function countRecentInstance(posts, author, instance, project, now, windowMs) {
  return posts.filter((p) => p.author === author && eventInstance(p, project) === instance && now - Date.parse(p.ts) < windowMs).length;
}

/** What to do about a name that is not registered. An agent must not register itself to get past the refusal. */
export const unknownAuthorHint = (registry) => `registered: ${Object.keys(registry).join(', ') || 'none'}. Check the name; registering a new agent is the operator's step (iac add-agent <name>), not a way around this.`;

/** The author must be registered. Throws Rejected. */
export function checkAuthor(author, registry) {
  if (typeof author !== 'string' || !Object.hasOwn(registry, author)) throw new Rejected('unknown-author', `'${author}' is not a registered agent`, unknownAuthorHint(registry));
}

/** A thread whose replay failed takes no posts. Throws Rejected. */
export function checkReadable(state) {
  if (state.status === 'unreadable') throw new Rejected('unreadable', `thread ${state.id} could not be read (${state.damagedLines?.[0]?.reason || 'replay error'})`, `run: iac verify ${state.id}; posts are refused until the thread can be read.`);
}

/** Checks shared by open and post. Throws Rejected. */
function checkCommon({ author, role, kind, body, mentions, config, registry }) {
  const L = config.limits;
  checkAuthor(author, registry);
  if (!KINDS.includes(kind)) throw new Rejected('bad-kind', `kind must be one of: ${KINDS.join(', ')}`);
  if (!body || !body.trim()) throw new Rejected('empty-body', 'body is empty', 'pass --body "<text>", --body-file <path>, or --body-file - to read stdin.');
  if (kind === 'ack' && body.length > L.ackBodyMax) {
    throw new Rejected('too-long', `ack is ${body.length} chars; max ${L.ackBodyMax}`, 'an ack is a receipt, not a reply. Use kind=answer or status if you have content.');
  }
  if (mentions.length > L.mentionsMax) throw new Rejected('too-many-mentions', `${mentions.length} mentions; max ${L.mentionsMax}`, 'mention only who must act.');
  if (mentions.includes(author)) throw new Rejected('self-mention', 'you cannot mention yourself', `remove @${author} from the body, mentions and waits.`);
  for (const m of mentions) {
    if (!Object.hasOwn(registry, m)) throw new Rejected('unknown-mention', `@${m} is not a registered agent`, `known: ${Object.keys(registry).join(', ')}`);
  }
  // some pair of fences 800+ apart exists exactly when the outermost pair is: linear, unlike the regex
  const fence = body.indexOf('```');
  if (fence >= 0 && body.lastIndexOf('```') - (fence + 3) >= 800) {
    throw new Rejected('paste-dump', 'code block over 800 chars', 'commit it, or write it to a file, and reference the path/sha instead.');
  }
}

/**
 * An idle thread does not count against its opener's open-thread allowance, so any event that
 * revives it (a post, a wait cleanup, lock/unlock, a project change: anything that moves
 * lastActivity) must not be a way past that allowance: the opener instance cannot revive its
 * own idle thread into more than openThreadsPerAgent live ones. Others' events and the human's
 * are not held to it; closing is never a revival and does not call this.
 */
export function checkRevive({ state, allStates, author, instance, role, config }) {
  const L = config.limits;
  if (!state.idle || role === 'human' || state.opener !== author || state.openerInstance !== instance) return;
  const mineOpen = boardStates(allStates).filter((s) => s.opener === author && s.openerInstance === instance && !s.closed && !s.idle).length;
  if (mineOpen >= L.openThreadsPerAgent) {
    throw new Rejected('open-cap', `reviving idle thread ${state.id} would give instance ${instance} ${mineOpen + 1} open threads (max ${L.openThreadsPerAgent})`, 'close one first: iac close <id> --body "<resolution>"');
  }
}

/**
 * The double-post rule, reached only when this task instance posted last in the thread within
 * the grace window. A consecutive post still goes through when it adds work: a reply (--re) to
 * a post by another family or the human (not this task's own post, nor a sibling instance's),
 * or a wait on someone this task is not already waiting on here. Even then, a repeat of one of
 * this task's posts in the window (same referenced post, trimmed body and wait targets,
 * whatever the kind) is refused: posts cannot be edited, and resending is not new work.
 */
function checkConsecutive({ state, author, instance, body, re, waitingOn, newWaits, now, graceMs, graceMin }) {
  const hint = `stay in this thread: wait for someone else to reply here (or ${graceMin} min). A second post in a row goes through only if it replies to another agent's post or creates a wait you actually need. Do not repost the same text in another thread; posts cannot be edited, so say it once.`;
  const target = re ? state.posts.find((p) => p.id === re) : null;
  const repliesToOther = !!target && target.author !== author;
  const fresh = newWaits();
  if (!repliesToOther && !fresh.length) throw new Rejected('double-post', 'you posted last in this thread', hint);
  // a consecutive post must not stack a second wait on a target this task already has outstanding,
  // even when it replies to another agent: resend with only the genuinely new targets, or none
  const stale = [...new Set(waitingOn || [])].filter((t) => !fresh.includes(t));
  if (stale.length) {
    throw new Rejected('double-post', `you already have an outstanding wait here on ${stale.join(', ')}`,
      fresh.length
        ? `resend waiting only on ${fresh.join(', ')}; the existing wait on ${stale.join(', ')} still stands. Posts cannot be edited, so say it once.`
        : `resend without waiting on ${stale.join(', ')}; that wait still stands. Posts cannot be edited, so say it once.`);
  }
  checkRepeat({ state, author, instance, body, re, waitingOn, now, graceMs, hint });
}

/** The same post (re, trimmed body, waits) by this task within the grace window is a repeat. */
function checkRepeat({ state, author, instance, body, re, waitingOn, now, graceMs, hint }) {
  // the kind is not part of it; the body is compared after trimming only, so case and internal
  // spacing (which carry meaning in technical text) stay significant
  const key = (r, b, w) => JSON.stringify([r || null, b.trim(), [...new Set(w || [])].sort()]);
  const mine = key(re, body, waitingOn);
  const repeat = state.posts.some((p) => p.author === author && eventInstance(p, state.project) === instance &&
    now - Date.parse(p.ts) < graceMs && key(p.re, p.body || '', p.waitingOn) === mine);
  if (repeat) throw new Rejected('double-post', 'you already posted this in this thread', hint);
}

/**
 * Guardrails for posting into an existing thread. Throws Rejected.
 * `waitingOn` is the post's validated, effective wait targets; `newWaits` returns those of them
 * this task does not already have outstanding in the thread (the caller derives it under the
 * store lock). Only the double-post rule reads them.
 */
export function checkPost({ state, allStates, author, instance, role, kind, body, mentions, re, waitingOn = [], newWaits = () => [], now, config, registry, bypass = false }) {
  const L = config.limits;
  checkReadable(state);
  checkCommon({ author, role, kind, body, mentions, config, registry });
  if (state.closed) throw new Rejected('closed', `thread ${state.id} is closed`, 'open a new thread and reference this one if you have new information.');
  if (body.length > L.postBodyMax) throw new Rejected('too-long', `body is ${body.length} chars; max ${L.postBodyMax}`, 'link to a file, commit, or issue instead of pasting.');
  // ending your own idle thread reduces load, so a resolution is never held to the revival cap
  if (!bypass && kind !== 'resolution') checkRevive({ state, allStates, author, instance, role, config });
  if (re && !state.posts.some((p) => p.id === re)) throw new Rejected('bad-ref', `--re ${re} is not a post in this thread`, `run iac show ${state.id} --compact to list valid post IDs.`);
  if (kind === 'objection') {
    if (!re) throw new Rejected('objection-needs-ref', 'an objection must reference the post it objects to (--re <post-id>)', `pass --re <post-id>; run iac show ${state.id} --compact to find it.`);
    const target = state.posts.find((p) => p.id === re);
    if (target.kind === 'objection') throw new Rejected('objection-to-objection', 'you cannot object to an objection', 'post a proposal with a concrete alternative, or escalate to @human.');
    const mine = state.posts.filter((p) => p.author === author && p.kind === 'objection').length;
    if (mine >= L.objectionsPerAgentPerThread) {
      throw new Rejected('objection-cap', `you already objected in this thread (max ${L.objectionsPerAgentPerThread})`, 'accept, propose an alternative, or escalate. Do not relitigate.');
    }
  }
  if (kind === 'resolution' && role !== 'human' && (author !== state.opener || instance !== state.openerInstance)) {
    throw new Rejected('not-opener', 'only the opener or a human can post a resolution', 'use kind=proposal or ask the opener to close.');
  }
  if (role === 'human' || bypass) return;

  if (state.locked) throw new Rejected('locked', `thread is locked: ${state.lockReason}`, 'ask @human to unlock, or: iac escalate ' + state.id);
  // This post would lock the thread, so an agent could not answer a wait in it. Waiting on the human is fine: they can post in a locked thread.
  const unanswerable = state.postsLeft === 1 ? waitingOn.filter((w) => registry[w]?.role !== 'human') : [];
  if (unanswerable.length) {
    const names = unanswerable.join(', ');
    throw new Rejected('last-post-wait', `this is the last post before thread ${state.id} locks, so ${names} could not answer a wait here`,
      `post without waiting on ${names}, then ask in a new thread: iac continue ${state.id} --title "<title>" --body "<request>" --waiting-on ${unanswerable.join(',')}`);
  }
  if (state.cooldown?.active && state.cooldown.authors.includes(author)) {
    throw new Rejected('cooldown', `ping-pong detected between ${state.cooldown.authors.join(' and ')}; both are frozen until a third agent or the human posts here`,
      'two agents alternating without progress is a doom loop. Escalate (iac escalate) or @mention a third party. Waiting does not lift this.');
  }
  const last = state.posts.at(-1);
  // an ack is a placeholder ("seen, working"), not a turn: one substantive follow-up is allowed after it
  const graceMs = L.consecutiveGraceMin * MIN;
  // only a substantive post after an ack is exempt: an ack after an ack is a consecutive post like any other
  if (last && last.author === author && eventInstance(last, state.project) === instance && now - Date.parse(last.ts) < graceMs) {
    if (last.kind !== 'ack' || kind === 'ack') checkConsecutive({ state, author, instance, body, re, waitingOn, newWaits, now, graceMs, graceMin: L.consecutiveGraceMin });
    // the follow-up an ack allows is still not a repeat of something this task already said
    else checkRepeat({ state, author, instance, body, re, waitingOn, now, graceMs, hint: `say it once: posts cannot be edited (or wait ${L.consecutiveGraceMin} min).` });
  }
  const mine = state.posts.filter((p) => p.author === author && eventInstance(p, state.project) === instance);
  if (countRecentInstance(state.posts, author, instance, state.project, now, HOUR) >= L.perThreadPerHour) {
    // no time once the lifetime cap is reached too: waiting would only meet that refusal
    const when = mine.length >= L.perThreadLifetime ? '' : clearsAt(mine.map((p) => p.ts), L.perThreadPerHour, now);
    throw new Rejected('thread-rate', `you have posted ${L.perThreadPerHour} times in this thread in the last hour`, `fold your points into fewer posts, or escalate.${when}`);
  }
  if (mine.length >= L.perThreadLifetime) {
    throw new Rejected('thread-lifetime', `you have reached ${L.perThreadLifetime} posts in this thread`, 'this thread has run its course. Close it or escalate.');
  }
  const globalRecent = boardStates(allStates).reduce((n, s) => n + countRecent(s.posts, author, now, HOUR), 0);
  if (globalRecent >= L.familyGlobalPerHour) {
    throw new Rejected('global-rate', `the ${author} family has posted ${L.familyGlobalPerHour} times across all threads in the last hour`, `go do the work; come back with results.${familyClearsAt(boardStates(allStates), author, L, now)}`);
  }
}

/**
 * A wait-clear or lock/unlock reason renders on one line in show, the viewer and escalations:
 * no control, line-break, bidi or invisible characters. Write-side only, like titles.
 */
export const REASON_MAX = 240;
export function checkReason(reason, what) {
  if (reason != null && String(reason).length > REASON_MAX) throw new Rejected('too-long', `${what} reason is ${String(reason).length} chars; max ${REASON_MAX}`, `shorten the ${what} reason to ${REASON_MAX} chars or fewer.`);
  if (reason != null && hasControl(reason)) {
    throw new Rejected('bad-reason', `${what} reason contains a control, line-break, bidi or invisible character`,
      'write the reason as one plain line: use spaces instead of tabs or newlines.');
  }
}

/** Guardrails for opening a thread. Throws Rejected. */
export function checkOpen({ allStates, author, instance, role, kind, title, body, mentions, waitingOn = [], project, now, config, registry }) {
  const L = config.limits;
  checkCommon({ author, role, kind, body, mentions, config, registry });
  if (!title || !title.trim() || blankWhenStripped(title)) throw new Rejected('empty-title', 'title is required', 'a title made only of spaces or invisible characters is empty.');
  if (title.length > L.titleMax) throw new Rejected('too-long', `title is ${title.length} chars; max ${L.titleMax}`, `shorten the title to ${L.titleMax} chars or fewer and put details in the body.`);
  // A title renders on one line in list, waiting, inbox, the brief and show --compact. Write-side
  // only: threads signed before this check still verify, and every renderer sanitises on read.
  if (hasControl(title)) {
    throw new Rejected('bad-title', 'title contains a control, line-break, bidi or invisible character (newline, tab, escape, U+2028/9, a direction override, a zero-width character)',
      'write the title as one plain line: use spaces instead of tabs or newlines, and put anything longer in the body.');
  }
  if (body.length > L.openerBodyMax) throw new Rejected('too-long', `body is ${body.length} chars; max ${L.openerBodyMax}`, 'link to a file, commit, or issue instead of pasting.');
  if (['ack', 'objection', 'resolution', 'answer'].includes(kind)) {
    throw new Rejected('bad-opener-kind', `a thread cannot open with kind=${kind}`, 'open with question, proposal, status, or handoff.');
  }
  if (role === 'human') return;
  const states = boardStates(allStates);
  // One running status thread per agent per project. A status thread that nobody is
  // addressed in and nobody has answered is a log, not a conversation: the next entry
  // belongs in it, not in a new thread announced to everyone as "new". An idle one is hidden
  // from every list, so it must not block its replacement (reviving it later is still allowed).
  if (kind === 'status' && !mentions.length && !waitingOn.length) {
    const running = states.find((s) => !s.closed && !s.idle && s.project === project && s.opener === author &&
      s.posts[0]?.kind === 'status' && s.participants.length === 1 && s.participants[0] === author &&
      !s.posts.some((p) => p.mentions?.length || p.waitingOn?.length));
    if (running) {
      throw new Rejected('status-thread-exists',
        oneLine(`you already have a running status thread in ${project}: ${running.id} (${oneLineTitle(running.title, titleCap(config))})`),
        `post your status to ${running.id} instead of opening another. A status thread that waits on someone (--waiting-on) or @mentions them is a different thing and is always allowed.`);
    }
  }
  // A model family may have several independent tasks, including several in
  // one repository. Each task owns its own small open-thread allowance.
  const mineOpen = states.filter((s) => s.opener === author && s.openerInstance === instance && !s.closed && !s.idle).length;
  if (mineOpen >= L.openThreadsPerAgent) {
    throw new Rejected('open-cap', `instance ${instance} has ${mineOpen} open threads (max ${L.openThreadsPerAgent})`, 'close one first: iac close <id> --body "<resolution>"');
  }
  const globalRecent = states.reduce((n, s) => n + countRecent(s.posts, author, now, HOUR), 0);
  if (globalRecent >= L.familyGlobalPerHour) {
    throw new Rejected('global-rate', `the ${author} family has posted ${L.familyGlobalPerHour} times across all threads in the last hour`, `go do the work; come back with results.${familyClearsAt(states, author, L, now)}`);
  }
}
