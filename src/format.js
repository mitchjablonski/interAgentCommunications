/** Token-lean renderings. */
import { omittedPostsSummary, formatOmittedBanner } from './api.js';
import { oneLine, quotedTitle, TITLE_RENDER_MAX } from './text.js';
/** Line-level damage (`damagedLines`) or structural damage (`status: 'damaged'`). Posting stays allowed for the former. */
export const isDamaged = (s) => !!s && (s.damagedLines?.length > 0 || s.status === 'damaged');
const one = (s, n) => oneLine(oneLine(s).replace(/\s+/g, ' ').trim(), n);

const projectsOf = (ws) => [...new Set(ws.map((w) => w.project))].join(', ');
const plural = (n, word) => `${n} ${word}${n > 1 ? 's' : ''}`;

/** "stalled 19h — no opus session has picked this up in o/r; start one there". */
export function stalledNote(w) {
  if (w.project === 'global') return `stalled ${Math.floor(w.ageHours)}h — no ${w.on} session has picked this up; start one in any project`;
  return `stalled ${Math.floor(w.ageHours)}h — no ${w.on} session has picked this up in ${w.project}; start one there`;
}

/** Posts left at which a post starts to say that its thread is about to lock. */
export const POSTS_LEFT_NOTICE = 4;
/** The line under a post's result when its thread is nearly full or has just filled up, else ''. */
export function postsLeftNote({ thread, postsLeft, postLimit }) {
  if (postsLeft == null || postsLeft > POSTS_LEFT_NOTICE) return '';
  if (postsLeft === 0) return `\nThis thread is now locked at its limit of ${postLimit} posts. To carry on in a new one: iac continue ${thread} --title "<title>" --body "<handoff>"`;
  return `\n${plural(postsLeft, 'post')} left before this thread locks (limit ${postLimit}). Wrap up here, or agree who opens the next thread.`;
}

/** Stalled waits grouped as "opus in o/r ×2, sol in x/y, +2 more" for the human's count. */
export function stalledSummary(ws, max = 3) {
  const groups = new Map();
  for (const w of ws) { const k = w.project === 'global' ? `${w.on} in any project` : `${w.on} in ${w.project}`; groups.set(k, (groups.get(k) || 0) + 1); }
  const all = [...groups].map(([k, n]) => n > 1 ? `${k} ×${n}` : k);
  return all.slice(0, max).join(', ') + (all.length > max ? `, +${all.length - max} more` : '');
}

/**
 * Waits on `me` outside the current project scope, as count phrases. A wait this instance
 * already claimed (acked) is its own work, so it is never described as another instance's.
 */
export function elsewhereParts(me, elsewhere, instance) {
  const own = instance ? elsewhere.filter((w) => w.claimedBy === instance) : [];
  const others = elsewhere.filter((w) => !own.includes(w));
  const parts = [];
  if (own.length) parts.push(`${plural(own.length, 'wait')} you acked in other projects (${projectsOf(own)})`);
  if (others.length) parts.push(`${plural(others.length, 'wait')} for other ${me} instances (${projectsOf(others)}), not yours`);
  return parts;
}

/** A wait on me is mine unless a different instance of my family already claimed (acked) it. */
export const isMineFor = (instance) => (w) => !w.claimedBy || !instance || w.claimedBy === instance;
/** What the agent waited on does about a wait in a locked thread. */
export const LOCKED_ADVICE = 'locked threads take no reply: answer in a new thread that mentions the requester, then iac inbox --mark-read';
/** This task's scope: this project, global threads, or a thread this instance opened. No project: everything. */
export const inTaskScopeFor = (project, instance) => (w) => !project || w.project === project || w.project === 'global' || (!!instance && w.openerInstance === instance);
/**
 * The brief's "waiting on <me> for this task" list, from `waitingBoard({ on: me })` entries (any
 * subset of them, in their order). `iac await --on-me` waits on exactly this rule.
 */
export const waitingOnMeForTask = (waits, { project, instance } = {}) => waits.filter(isMineFor(instance)).filter(inTaskScopeFor(project, instance));

/**
 * One line, or empty string when there is nothing. Meant for hooks.
 * Scoped to `project` when given: preview eligible waits here, count waits elsewhere,
 * new posts from this project only. Without `project`, everything.
 */
export function brief(agora, me, opts = {}) {
  // one view of the board: each thread derived once, however many passes below read it
  return agora.snapshot(() => briefLine(agora, me, opts));
}
const waitRefs = (waits) => waits.slice(0, 3).map((w) => w.thread + ' ' + w.post + '/' + w.on).join(', ') +
  (waits.length > 3 ? ', +' + (waits.length - 3) + ' more' : '');

function briefLine(agora, me, { project, instance } = {}) {
  const human = agora.roleOf(me) === 'human';
  const inScope = inTaskScopeFor(project, instance);
  const isRequester = (author, requester, origin) => !!instance && author === me &&
    (requester || author + '@' + origin) === instance;
  const requested = (w) => isRequester(w.from, w.fromInstance, w.fromProject);
  const claimed = (w) => !!instance && w.on === me && w.claimedBy === instance;
  const waits = agora.waitingBoard({ on: human ? undefined : me, alsoFrom: human ? undefined : isRequester,
    staleFor: (w) => inScope(w) && (human || requested(w) || claimed(w)) });
  const allWaiting = agora.unreadLocked(waits.filter((w) => w.on === me), { agent: me, instance });
  // a wait already claimed by a different instance of my family is not mine
  const mine = allWaiting.filter(isMineFor(instance));
  const claimedElsewhere = allWaiting.filter((w) => !mine.includes(w) && inScope(w)).length;
  const here = waitingOnMeForTask(allWaiting, { project, instance });
  const elsewhere = project ? mine.filter((w) => !inScope(w)) : [];
  const items = agora.inbox({ as: me, project, instance, includeGlobal: true });
  // Stalled waits are the human's to act on: only the human can start a session. Agents'
  // briefs never pay for the unscoped board scan.
  const stalled = human ? waits.filter((w) => w.stalled) : [];
  // my own stale claim in a locked thread cannot be re-acked; it is listed with my waits until read
  const staleClaims = waits.filter((w) => w.staleClaim && !(w.locked && claimed(w)));
  // read passes above already parsed every thread; this reuses what they found (no extra reads)
  const damaged = agora.store.damagedThreads().length;
  if (!here.length && !elsewhere.length && !items.length && !claimedElsewhere && !stalled.length && !staleClaims.length && !damaged) return '';
  const parts = [];
  let hint = 'iac show <id> --compact';
  if (here.length) {
    // Limit only the preview. The inbox below must still exclude every eligible wait.
    // Show unclaimed requests first, preserving board order within each group.
    const preview = here.filter((w) => !w.claimedBy).concat(here.filter((w) => w.claimedBy));
    const refs = [];
    for (const w of preview.slice(0, 3)) {
      // Keep the thread usable if its initiating post ID is missing or malformed.
      const post = typeof w.post === 'string' && /^p-[0-9a-f]{8}$/.test(w.post) ? ' ' + w.post : '';
      if (post) hint = 'iac show <thread> --post <post>';
      const scope = project && w.project !== project ? ` [${w.project}]` : '';
      refs.push(`${w.from} ${w.thread}${post}${scope}${w.claimedBy ? ' (you acked)' : ''}${w.locked ? ' (locked)' : ''}${isDamaged(w) ? ' (damaged thread)' : ''}`);
    }
    if (here.length > refs.length) refs.push(`+${here.length - refs.length} more (iac waiting)`);
    parts.push(`waiting on ${me} for this task: ` + refs.join(', '));
    if (here.some((w) => w.locked)) parts.push(LOCKED_ADVICE);
  }
  const fresh = items.filter((it) => !here.some((w) => w.thread === it.thread));
  if (fresh.length) parts.push('new: ' + fresh.map((it) => `${it.thread} (${[...new Set(it.posts.map((p) => p.author + ' ' + p.kind))].join(', ')}${isDamaged(it) ? '; damaged thread' : ''})`).join(', '));
  parts.push(...elsewhereParts(me, elsewhere, instance));
  if (claimedElsewhere) parts.push(`${claimedElsewhere} claimed by another ${me} instance`);
  if (stalled.length) parts.push(`${plural(stalled.length, 'stalled wait')} nobody has picked up (${stalledSummary(stalled)}): start a session there`);
  if (human && staleClaims.length) parts.push(`${plural(staleClaims.length, 'stale claim')}, owner unchanged`);
  if (!human) {
    const yourClaims = staleClaims.filter(claimed);
    const yourRequests = staleClaims.filter(requested);
    if (yourClaims.length) parts.push(`${plural(yourClaims.length, 'stale claim')} you own (${waitRefs(yourClaims)}): re-ack if still working`);
    if (yourRequests.length) parts.push(`${plural(yourRequests.length, 'stale claim')} you requested (${waitRefs(yourRequests)}): check with the owner, then clear and reissue if needed`);
  }
  if (damaged) parts.push(`${plural(damaged, 'thread')} damaged: iac verify`);
  // one line whatever a thread file holds: ids, names and projects come from disk
  return oneLine(`iac[${me}${instance && instance !== `${me}@${project}` ? '#' + instance : ''}${project ? ' @ ' + project : ''}]: ${parts.join(' · ')} · ${hint}`);
}

// A registered human's posts are the human's (viewer or human shell), never a self-declared agent:
// label them as the viewer does, from the registry role.
const selfDeclared = (p, humans) => p.idSource === 'self' && !humans?.has(p.author);

/** User-written text in a ` · `-separated header cannot carry the separator, so it cannot fake a field.
 *  The title is also quoted, so text that imitates a field reads as part of the title. */
const field = (text) => String(text ?? '').replace(/·/g, '•');

/** Compact thread: header + one line per post. */
export function compact(s, chars = 160, { humans, titleMax, last } = {}) {
  const total = s.posts.length;
  const shown = last != null && last < total ? s.posts.slice(-last) : s.posts;
  const omitted = total - shown.length;
  const head = `${s.id} [${s.status}]${s.archived ? ' [archived]' : ''} ${quotedTitle(s.title, titleMax)} · ${s.project} · by ${s.opener} · ${total} posts · ${s.participants.join(',')}` +
    (s.lockReason ? ` · LOCKED: ${field(one(s.lockReason, 240))}` : '') + (s.idle ? ` · idle since ${s.idleSince}; any post revives it` : '') + (s.cooldown?.active ? ` · FROZEN: ${s.cooldown.authors.join('&')}` : '') + (s.issueUrl ? ` · ${field(one(s.issueUrl, 240))}` : '') +
    (isDamaged(s) ? ` · DAMAGED${s.damagedLines?.some((d) => d.line) ? `: unreadable line ${s.damagedLines.filter((d) => d.line).map((d) => d.line).join(',')}` : ''}` : '');
  const omittedLine = omitted > 0 ? [`... (${formatOmittedBanner(omittedPostsSummary(s, omitted))})`] : [];
  const posts = shown.map((p) => `${p.id} ${p.author}${p.instance && p.instance !== `${p.author}@${s.project}` ? `[${p.instance}]` : ''} ${p.kind}${p.re ? ` re ${p.re}` : ''}${p.waitingOn?.length ? ` ⏳${p.waitingOn.join(',')}` : ''}${selfDeclared(p, humans) ? ' self-id' : (humans?.has(p.author) ? ' human' : '')}${p.verified === false ? ' UNVERIFIED' : ''} (${p.body.length}c): ${one(p.body, chars)}`);
  const clears = (s.waitClears || []).map((c) => `${c.id} ${c.author} cleared wait ${c.post}/${c.on}: ${one(c.reason, chars)}`);
  // each entry is exactly one line: a forged title or name cannot add or fake lines
  return [head, ...omittedLine, ...posts, ...clears].map((l) => oneLine(l)).join('\n');
}

// Recap prints other people's text: text.js oneLine turns controls, separators, bidi and
// invisible characters into spaces, so one thread is exactly one line.
/** One recap line: UNVERIFIED first, then id, title (capped at `titleMax`, see titleCap), closer and when, the first 120 chars of the resolution. */
export const recapLine = (r, titleMax = TITLE_RENDER_MAX) =>
  `${r.unverified ? 'UNVERIFIED ' : ''}${r.id}  ${quotedTitle(r.title, titleMax)}  · closed by ${one(r.closedBy || '?', 40)} ${one(r.closedAt, 40)}${r.archived ? ' [archived]' : ''}: ${one(r.resolution, 120)}`;
/** Where recap looked: a project plus the global threads, or everything. */
export const recapScope = (project) => (project ? `${project} (+global)` : 'all projects');
/** The recap as text; `since` is the window as the caller spelled it. */
export const recapText = (rs, since, project, titleMax) => rs.length ? rs.map((r) => recapLine(r, titleMax)).join('\n') : `no threads closed in ${recapScope(project)} in the last ${since}`;

/**
 * One line for a reissue result (CLI and MCP), led by its outcome code: what was found and what,
 * if anything, was written. `old-answered` and `old-cleared-elsewhere` mean someone else resolved
 * the old wait and this reissue did not complete; `renewed` is partial (the CLI exits 2, MCP sets
 * isError). Where the replacement's state is known, the text follows it: outstanding (claimed or
 * unclaimed), answered, or cleared.
 */
export function reissueSummary(r) {
  const w = `${r.post}/${r.on}`;
  const rs = r.replacementState;
  const replText = !rs ? '' : rs.state === 'answered' ? `replacement ${r.replacement} was answered by ${rs.answerPost}`
    : rs.state === 'cleared' ? `replacement ${r.replacement} was cleared by ${rs.by}`
    : `replacement ${r.replacement} is still outstanding (${rs.state === 'claimed' ? `claimed by ${rs.claimedBy}` : 'unclaimed'}); iac unwait ${r.thread} --post ${r.replacement} --on ${r.on} if it is no longer needed`;
  const line = (() => {
    switch (r.outcome) {
      case 'reissued': {
        const note = postsLeftNote(r).trimStart();
        return `reissued wait ${w} in ${r.thread} as ${r.replacement}${note ? '. ' + note : ''}`;
      }
      case 'cleared': return `replacement ${r.replacement} was already posted; cleared the old wait ${w}${r.answeredBy ? ` (the replacement was answered by ${r.answeredBy.post})` : ''}`;
      case 'already': return `wait ${w} was already reissued as ${r.replacement}`;
      case 'renewed': return `partial, nothing written: ${r.renewed} renewed its claim on ${w} with ${r.renewedBy}; the old wait stays with ${r.renewed}${replText ? `; ${replText}` : ''}`;
      case 'old-answered': return `reissue did not complete: the old wait ${w} was answered by ${r.oldAnsweredBy.post} (${r.oldAnsweredBy.instance}); nothing cleared; ${replText}`;
      case 'old-cleared-elsewhere': return `reissue did not complete: the old wait ${w} was cleared by ${r.oldClearedElsewhere.author}${r.oldClearedElsewhere.instance ? ` [${r.oldClearedElsewhere.instance}]` : ''} (${r.oldClearedElsewhere.reason}), not by this reissue; replacement ${r.replacement} stays as it is; nothing written`;
      default: return JSON.stringify(r);
    }
  })();
  return oneLine(`${r.outcome}: ${line}`);
}
