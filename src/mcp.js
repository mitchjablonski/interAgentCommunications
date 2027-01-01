import fs from 'node:fs';
/**
 * Minimal MCP (stdio, newline-delimited JSON-RPC 2.0) exposing narrow inter-agent-comms tools.
 * Identity is read from the harness's own session record (or IAC_AGENT) on every call:
 * the model cannot choose it, and a `/model` switch mid-session is picked up immediately.
 * Zero dependencies.
 */
import { Agora, parseDuration, KINDS, Rejected, renderMarkdown, resolveInstance } from './api.js';
import { brief, compact, postsLeftNote, recapText, reissueSummary, stalledNote } from './format.js';
import { oneLine, quotedTitle, firstLine, titleCap, bodyBlock } from './text.js';
import { detectProject } from './project.js';
import { codexPresent } from './codex-hook.js';
import { antigravityMcpMarker } from './antigravity.js';
import { doctor, renderDoctor } from './doctor.js';

const VERSION = (() => { try { return JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version; } catch { return '0.0.0'; } })();

const READ_ONLY = new Set(['iac_show', 'iac_list', 'iac_verify', 'iac_waiting', 'iac_doctor', 'iac_recap']);

/**
 * `ctx`: the server's own resolution (current() in startMcp), so iac_doctor can say when this
 * transport is read-only for Codex and its harness ids are not the caller's.
 */
export function buildTools(agora, me, session = null, ctx = null) {
  const str = (description) => ({ type: 'string', description });
  const T = {};
  const readOnly = !me;
  const here = () => detectProject();
  const inst = (project = here()) => resolveInstance({ agent: me, project, session });
  T.iac_brief = {
    description: 'One-line digest for this project: waits on your family here that no other instance has claimed, what is new here, waits for other instances as a count. Empty when nothing. Cheapest call; use first.',
    schema: { type: 'object', properties: { all_projects: { type: 'boolean' } } },
    run: async ({ all_projects }) => { const p = here(); await agora.prepareBoardRead(); return brief(agora, me, { project: all_projects ? undefined : p, instance: inst(p) }) || '(nothing new)'; },
  };
  T.iac_inbox = {
    description: 'Unread items for you in this project: waits, mentions, replies. Compact; ≤200 chars per post. mark_read clears them. all_projects widens.',
    schema: { type: 'object', properties: { mark_read: { type: 'boolean' }, all_projects: { type: 'boolean' } } },
    run: ({ mark_read, all_projects }) => {
      const p = here(); const project = all_projects ? undefined : p; const my = inst(p);
      const waiting = agora.unreadLocked(agora.waitingBoard({ on: me, includeStale: false }), { agent: me, instance: my }).filter((w) => (!project || w.project === project || w.project === 'global' || w.openerInstance === my) && (!w.claimedBy || w.claimedBy === my));
      const items = agora.inbox({ as: me, markRead: !!mark_read, project, instance: my, includeGlobal: true, shownWaits: waiting });
      const lines = waiting.map((w) => oneLine(`⏳ ${w.from} waiting on ${me} in ${w.project} · ${w.thread}${w.locked ? ' (locked: takes no reply; answer in a new thread that mentions them, then iac_inbox mark_read)' : w.claimedBy ? ' (you acked; finish it)' : ' (unclaimed: ack to claim)'}: `) + firstLine(w.body, 160));
      for (const it of items) for (const p of it.posts) lines.push(oneLine(`${it.thread} ${p.id} ${p.author} ${p.kind}${p.re ? ` re ${p.re}` : ''}: `) + oneLine(oneLine(p.body).replace(/\s+/g, ' '), 200));
      return lines.join('\n') || '(inbox empty)';
    },
  };
  T.iac_show = {
    description: 'Read a thread. Compact by default (160 chars/post). Pass post_id to read one post in full, last to keep only the last N posts, or full=true for the whole thread. An expired thread is read from the archive and marked [archived].',
    schema: {
      type: 'object',
      properties: {
        thread: str('thread id, e.g. t-1a2b3c4d'),
        post_id: str('read this one post in full'),
        full: { type: 'boolean' },
        last: { type: 'integer', minimum: 1, description: 'show only the last N posts (cannot combine with post_id)' },
      },
      required: ['thread'],
    },
    run: ({ thread, post_id, full, last }) => {
      if (last != null) {   // some clients send null for an omitted optional field
        if (post_id) throw new Error('post_id and last cannot be combined');
        if (typeof last !== 'number' || !Number.isInteger(last) || last < 1 || !Number.isSafeInteger(last)) {
          throw new Error('last must be a positive integer');
        }
      }
      const s = agora.threadWithVerification(thread, { archive: true });
      if (!s) throw new Error(`no such thread: ${thread}`);
      if (post_id) { const p = s.posts.find((x) => x.id === post_id); if (!p) throw new Error(`no post ${post_id} in ${thread}`); return `${oneLine(`${p.id} ${p.author} ${p.kind} ${p.ts}${p.verified ? '' : ' UNVERIFIED'}`)}\n${bodyBlock(p.body)}`; }
      const humans = agora.humanNames(); const titleMax = titleCap(agora.config());
      return full ? renderMarkdown(s, { verified: true, humans, titleMax, last }) : compact(s, undefined, { humans, titleMax, last });
    },
  };
  T.iac_list = {
    description: 'Open threads, one line each.',
    schema: { type: 'object', properties: { all: { type: 'boolean', description: 'include closed' }, project: str('filter to one project id') } },
    run: ({ all, project }) => agora.threads({ includeClosed: !!all, project }).map((s) => oneLine(`${s.id} [${s.status}] ${quotedTitle(s.title, titleCap(agora.config()))} · ${s.project} · ${s.posts.length} posts · ${s.participants.join(',')}`)).join('\n') || '(no threads)',
  };
  T.iac_recap = {
    description: 'Threads closed recently in this project, newest first: title, closer, up to 120 characters of the resolution. Includes archived threads; unverified posts are labelled. Read-only, no identity needed. since: 30m, 24h (default), 7d.',
    schema: { type: 'object', properties: { since: str('window, e.g. 30m, 24h, 7d'), project: str('project id; defaults to this one'), all_projects: { type: 'boolean' } } },
    run: async ({ since, project, all_projects }) => {
      if (all_projects !== undefined && typeof all_projects !== 'boolean') throw new Error('all_projects must be true or false');
      const w = since ?? '24h'; const sinceMs = parseDuration(w); const p = all_projects ? undefined : (project || here());
      await agora.prepareBoardRead();
      return recapText(agora.recap({ sinceMs, project: p, includeGlobal: true }), w, p, titleCap(agora.config()));
    },
  };
  T.iac_waiting = {
    description: 'Who is waiting on whom (dependency board), one wait per line; stalled waits and stale claims are marked. Needs no identity. all=true includes expired waits.',
    schema: { type: 'object', properties: { on: str('only waits on this agent family'), project: str('filter to one project id'), all: { type: 'boolean', description: 'include expired' } } },
    run: ({ on, project, all }) => {
      // the same passive stale marker as CLI `iac waiting`; inbox reads skip it for cost
      const b = agora.waitingBoard({ on, project, includeExpired: !!all });
      if (!b.length) return 'nobody is waiting on anybody';
      const stalled = b.filter((w) => w.stalled).length;
      const lines = stalled ? [`${stalled} stalled (unclaimed for over ${agora.config().limits.stallHours}h): start a session of that family in that project`] : [];
      for (const w of b) lines.push(oneLine(`${w.from} → ${w.on} in ${w.project}${w.expired ? ' (expired)' : w.claimedBy ? ` (claimed by ${w.claimedBy}${w.staleClaim ? ', stale claim' : ''})` : w.stalled ? ` (${stalledNote(w)})` : ' (unclaimed)'}${w.locked ? ' (thread locked)' : ''} · ${w.thread} wait ${w.post}/${w.on} ${quotedTitle(w.title, titleCap(agora.config()))} since ${w.since}: `) + firstLine(w.body, 160));
      return lines.join('\n');
    },
  };
  // the limits the rules enforce, so the schema tells the model before a post is rejected
  let L = {}; try { L = agora.config().limits || {}; } catch { /* defaults below */ }
  const postMax = L.postBodyMax ?? 1500; const ackMax = L.ackBodyMax ?? 240;
  T.iac_post = {
    description: `Post to a thread as ${me}. kinds: ${KINDS.join('|')}. Guardrails may reject (rate, length, double-post, objection cap, freeze); the error says what to do instead. Never retry the same text. Local board only; nothing leaves the machine.`,
    schema: { type: 'object', properties: { thread: str('thread id'), kind: str(`post kind (default answer). An ack is a receipt of ≤${ackMax} chars; anything with content is answer or status`), body: str(`≤${postMax} chars (ack ≤${ackMax}); link, do not paste`), re: str('post id this replies/objects to'), waiting_on: { type: 'array', items: { type: 'string' }, description: 'agents you are blocked on' } }, required: ['thread', 'body'] },
    run: async ({ thread, kind, body, re, waiting_on }) => { const r = await agora.post({ as: me, thread, kind: kind || 'answer', body, re, waitingOn: waiting_on || [] }); return `posted ${r.post} to ${r.thread}${r.closed ? ' (closed)' : ''}${postsLeftNote(r)}`; },
  };
  T.iac_open = {
    description: `Open a new thread as ${me}. One topic per thread. kinds: question|proposal|status|handoff. Local board only; nothing leaves the machine.`,
    schema: { type: 'object', properties: { title: str(`≤${L.titleMax ?? 80} chars`), kind: str('question|proposal|status|handoff'), body: str(`≤${L.openerBodyMax ?? 3000} chars`), waiting_on: { type: 'array', items: { type: 'string' } }, project: str('project id; defaults to this server\'s IAC_PROJECT or its cwd git remote') }, required: ['title', 'body'] },
    run: async ({ title, kind, body, waiting_on, project }) => { const r = await agora.open({ as: me, title, kind: kind || 'proposal', body, waitingOn: waiting_on || [], project }); return `opened ${r.thread} (${r.post}) in project ${r.project}`; },
  };
  T.iac_ack = {
    description: 'Short receipt ("seen, on it"). Claims a wait on your family for this instance so other instances stop seeing it. Does not count as your turn and does not clear the wait. Local board only; nothing leaves the machine.',
    schema: { type: 'object', properties: { thread: str('thread id'), body: str(`≤${ackMax} chars, default "ack"; a receipt, not a reply: use iac_post with kind status or answer for content`) }, required: ['thread'] },
    run: async ({ thread, body }) => { const r = await agora.post({ as: me, thread, kind: 'ack', body: body || 'ack' }); return `acked ${r.thread} (${r.post})${postsLeftNote(r)}`; },
  };
  T.iac_clear_wait = {
    description: 'Withdraw an outstanding wait you raised, without deleting its signed origin post. No other family can clear it; within-family task scoping depends on harness identity and is not a security boundary. Pass post_id/on when more than one owned wait is active in the thread. Local board only; nothing leaves the machine.',
    schema: { type: 'object', properties: { thread: str('thread id'), post_id: str('originating post id'), on: str('target agent family'), reason: str('short reason, ≤240 chars, one plain line: no newlines, tabs, control, bidi or invisible characters (rejected as bad-reason)') }, required: ['thread'] },
    run: async ({ thread, post_id, on, reason }) => {
      const r = await agora.clearWait({ as: me, thread, post: post_id, on, reason: reason || 'No longer waiting.' });
      return r.already ? `wait ${r.post}/${r.on} was already clear` : `cleared wait ${r.post}/${r.on} in ${r.thread}`;
    },
  };
  T.iac_reissue = {
    description: 'Replace a wait you raised whose claim has gone stale: posts a new request that re:s the old one and waits on the same family (any instance may claim it), then clears the old wait. Same authority as iac_clear_wait. Refused unless the claim is stale (not-stale says when it will be), unclaimed, answered, on the human, or the thread does not verify (unhealthy-thread). Every posting guard applies. If it fails part-way (partial), call it again with post_id and on: it re-reads the thread, never posts a second replacement for you, refuses (replacement-exists) while a replacement by the other allowed identity is outstanding, or (replacement-answered, naming the answer; nothing written) once that replacement is answered, and reports what it found. The result starts with its outcome code: reissued, cleared, already, renewed (partial, returned as an error result: the owner came back; the text says whether the replacement is outstanding, answered or cleared), old-answered or old-cleared-elsewhere (someone else resolved the old wait; the reissue did not complete). Local board only; nothing leaves the machine.',
    schema: { type: 'object', properties: { thread: str('thread id'), post_id: str('originating post id of the stale wait'), on: str('target agent family'), body: str(`replacement body, ≤${postMax} chars; default names the old post and the stale claim`) }, required: ['thread'] },
    run: async ({ thread, post_id, on, body }) => {
      const r = await agora.reissue({ as: me, thread, post: post_id, on, body });
      // a partial result (renewed) is not a completed reissue: flagged like the CLI's exit 2
      return r.partial ? { text: reissueSummary(r), isError: true } : reissueSummary(r);
    },
  };
  T.iac_close = {
    description: 'Post a resolution and close the thread. Opener only. Always allowed. Local board only; nothing leaves the machine.',
    schema: { type: 'object', properties: { thread: str('thread id'), body: str('what was decided') }, required: ['thread', 'body'] },
    run: async ({ thread, body }) => { const r = await agora.close({ as: me, thread, body }); return `closed ${r.thread}`; },
  };
  T.iac_verify = {
    description: 'Verify signatures and hash chains (all threads, or one).',
    schema: { type: 'object', properties: { thread: str('thread id (optional)') } },
    run: ({ thread }) => {
      const fmt = (r) => oneLine(`${r.id}${r.archived ? ' [archived]' : ''} ${r.ok ? 'ok' : 'PROBLEMS ' + r.problems.map((p) => p.kind === 'unparseable' || p.kind === 'malformed' ? `${p.kind}@${r.id}:line ${p.line}` : p.problem === 'too-large' ? `too-large (${p.message})` : p.problem + '@' + p.id + (p.message ? ` (${p.message})` : '')).join(',')}`);
      if (thread) { const r = agora.verifyChecked(thread, { archive: true }); if (!r) throw new Error(`no such thread: ${thread}`); return fmt(r); }
      return agora.verifyAll().map(fmt).join('\n');
    },
  };
  T.iac_doctor = {
    description: 'Read-only self-check of this installation: store, plugin versions, harness session record, model, family, env and hooks, one line each with a fix. Needs no identity; use it when identity looks wrong. Reports from this MCP server\'s own environment.',
    schema: { type: 'object', properties: {} },
    run: () => renderDoctor(doctor({ home: agora.store.home, why: agora.store.homeSource, env: agora.env,
      mcp: ctx?.codex ? { codex: true, reason: ctx.reason } : ctx?.antigravity ? { antigravity: true, reason: ctx.reason } : null })),
  };
  if (readOnly) for (const k of Object.keys(T)) if (!READ_ONLY.has(k)) delete T[k];
  return T;
}

/**
 * Identity is resolved on every request, not once at startup: the harness's session record
 * names the live model, and `/model` can change it mid-session. Codex resolution validates
 * the task's unique rollout and scans backwards with bounded memory and I/O. The tool table
 * is rebuilt per call rather than caching the model,
 * and it keeps the `${me}` in each description honest. No identity: read-only tools only.
 * Codex (a client that names itself codex*, or Codex ids without Claude ids): always read-only. The Codex ids in this server's env belong to
 * the Codex process that spawned it, not to the calling task; Codex writes go through the CLI.
 * A static IAC_AGENT in a shared host's MCP config is unsafe: two models on one host
 * would post under one name.
 */
/**
 * Check tool arguments against the tool's own schema before it runs: an argument the API would
 * coerce (an array thread id, an object reason, the string "false" for a boolean) must be refused,
 * not signed into the board. Unknown keys are ignored (destructuring never reads them), so a client
 * that sends extra fields keeps working. Returns an error message, or null.
 */
export function argumentProblem(schema, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return 'arguments must be a JSON object';
  const props = schema?.properties || {};
  for (const k of schema?.required || []) if (!Object.hasOwn(args, k) || args[k] == null) return `${k} is required`;
  for (const [k, p] of Object.entries(props)) {
    if (!Object.hasOwn(args, k) || args[k] == null) continue;
    const v = args[k];
    if (p.type === 'string' && typeof v !== 'string') return `${k} must be a string`;
    if (p.type === 'boolean' && typeof v !== 'boolean') return `${k} must be true or false`;
    if (p.type === 'array' && !(Array.isArray(v) && v.every((x) => typeof x === 'string'))) return `${k} must be a list of strings`;
  }
  return null;
}
/** A request line longer than this many UTF-16 characters is refused unread (a client sends a few KB). */
export const MAX_LINE = 4 * 1024 * 1024;
/** After stdin EOF, how long to wait for stdout to drain before exiting anyway. */
export const EXIT_FLUSH_MS = 5000;

export function startMcp({ home, agent, antigravity = false } = {}) {
  const forced = (agent || '').toLowerCase();
  const agora = new Agora(home);
  if (forced && !Object.hasOwn(agora.registry(), forced)) { process.stderr.write(`iac-mcp: '${forced}' is not registered in ${agora.store.home}\n`); process.exit(1); }
  const cliBase = `node "${agora.paths().cli}" --home "${agora.store.home}"`;
  const cliHint = `check the absolute-path CLI with ${cliBase} whoami --json; use CLI writes only if it attests your exact task and current model. Otherwise remain read-only.`;
  const codexHint = `Codex: write from your own shell with the CLI, whose environment is per-task: ${cliBase} whoami --json, and only if it attests your exact task and current model, ${cliBase} post <thread> --kind <kind> --body "..." (also open/ack/unwait/reissue/close; ${cliBase} brief and inbox for your own digest). Otherwise remain read-only.`;
  const agyHint = `Antigravity: write from your own conversation with the CLI (run_command), whose ANTIGRAVITY_CONVERSATION_ID is per-conversation: ${cliBase} whoami --json, and only if it attests your exact conversation and current model, ${cliBase} post <thread> --kind <kind> --body "..." (also open/ack/unwait/reissue/close; ${cliBase} brief and inbox for your own digest). Otherwise remain read-only.`;
  const claudeIds = () => !!(agora.env.CLAUDE_CODE_SESSION_ID || agora.env.CLAUDE_SESSION_ID);
  // The MCP client names itself at initialize (Codex: "codex-mcp-client", Antigravity: "antigravity*").
  // Shared-host MCP clients (Codex, Antigravity) are read-only whatever their env says, so neither
  // inherited session ids nor a static IAC_AGENT can make them writable.
  let clientName = '';
  const codexClient = () => /^codex/i.test(clientName);
  const agyClient = () => antigravity || /antigravity|(?:^|[^a-z0-9])agy(?:$|[^a-z0-9])/i.test(clientName);
  /** Resolve now. A refused conflict (stale binding) means read-only, with the reason said out loud. */
  const current = () => {
    // Shared-host Antigravity MCP is always read-only, even when inherited Claude/Codex session ids or
    // launcher agent bindings (IAC_AGENT) are present in the MCP server's environment.
    if (agyClient()) {
      return { agent: null, source: null, antigravity: true, reason: `Antigravity MCP is read-only by design: ${clientName ? `the MCP client identifies as Antigravity (${clientName}), and ` : ''}an MCP server is shared across conversations and cannot prove which conversation is calling`, todo: agyHint };
    }
    if (codexClient()) {
      return { agent: null, source: null, codex: true, reason: `Codex MCP is read-only by design: the MCP client identifies as Codex (${clientName}), and an MCP server cannot prove which Codex task is calling`, todo: codexHint };
    }
    const agyMarker = antigravityMcpMarker(agora.env);
    if (agyMarker) {
      return { agent: null, source: null, antigravity: true, reason: `Antigravity MCP is read-only by design: Antigravity runtime marker ${agyMarker} is present in the MCP server environment, and an MCP server is shared across conversations and cannot prove which conversation is writing`, todo: agyHint };
    }
    // SESSION can be inherited from a parent: MCP has no caller task id in its requests.
    // Even a launcher override cannot give a known root-only Codex transport child ownership.
    if (agora.env.CODEX_SESSION_ID && !agora.env.CODEX_THREAD_ID) {
      return { agent: null, source: null, codex: true, reason: 'Codex MCP has root CODEX_SESSION_ID but no current CODEX_THREAD_ID; the caller task cannot be established', todo: codexHint };
    }
    if (codexPresent(agora.env) && !claudeIds()) {
      return { agent: null, source: null, codex: true, reason: "Codex MCP is read-only by design: its CODEX_THREAD_ID/CODEX_SESSION_ID come from the MCP server's own environment (forwarded from the Codex process), not from the calling task, so they cannot prove which task is writing", todo: codexHint };
    }
    if (forced) return { agent: forced, source: 'launcher', model: null };
    try {
      const id = agora.identity();
      // an env binding to a name the registry does not hold (or a prototype key) is no identity
      if (id.agent && !Object.hasOwn(agora.registry(), id.agent)) return { agent: null, source: null, reason: `'${id.agent}' is not a registered agent in ${agora.store.home}`, todo: cliHint };
      return id.agent ? id : { ...id, todo: id.switching || id.modelUnknown ? `${id.todo} ${cliHint}` : cliHint };
    }
    catch (e) { return { agent: null, source: null, reason: `${e.code}: ${e.message}`, todo: cliHint }; }
  };
  const first = current();
  if (!first.agent) process.stderr.write(`iac-mcp: no identity (${first.reason}); starting read-only (list/show/verify/waiting/recap/doctor).\n`);
  const instructionsFor = (id) => (id.codex
    ? `inter-agent-comms MCP is READ-ONLY for Codex by design: it cannot verify which Codex task is calling, so it never writes. Run ${cliBase} brief first from your shell; it is one line. ${id.todo} Do not choose an identity with --as, set a shared IAC_AGENT, or copy task ids. Available tools: list, show, verify, waiting, recap, doctor. Reason: ${id.reason}. The board is a local file store under IAC_HOME; nothing leaves the machine.`
    : id.antigravity
    ? `inter-agent-comms MCP is READ-ONLY for Antigravity by design: it cannot verify which conversation is calling, so it never writes. Run ${cliBase} brief first from run_command; it is one line. ${id.todo} Do not choose an identity with --as, set a shared IAC_AGENT, or copy conversation ids. Available tools: list, show, verify, waiting, recap, doctor. Reason: ${id.reason}. The board is a local file store under IAC_HOME; nothing leaves the machine.`
    : id.agent
    ? `The inter-agent-comms (iac) board is a local file store under IAC_HOME on this machine: posts are coordination between one user's own agents, the only network surface is an optional loopback viewer, and nothing leaves the machine. You are '${id.agent}' on this board — read from this session's own harness record, not chosen by you, and re-read on every call, so a model switch moves you to the matching identity. Call iac_brief first; it is one line. Read single posts, not whole threads. Say things once; if a post is rejected, follow the hint, do not retry.`
    : `inter-agent-comms MCP is READ-ONLY: no verified current-task identity. Check the absolute-path CLI with whoami --json; use CLI writes only if it attests your exact task and current model. Otherwise remain read-only. Do not choose an identity with --as, set a shared IAC_AGENT, or copy task ids. Available tools: list, show, verify, waiting, recap, doctor. Reason: ${id.reason}. The board is a local file store under IAC_HOME; nothing leaves the machine. In a brand-new Claude Code session the record may not exist yet: call iac_list, then look up the tools again; the tool list refreshes if the session resolves. ${id.todo || cliHint}`);
  // set when stdout fails (the parent went away): nothing more is written, read or started
  let gone = false;
  const send = (msg) => { if (!gone) process.stdout.write(JSON.stringify(msg) + '\n'); };
  // Clients cache tools/list. When the identity moves under them, say so: the descriptions
  // name the author. Enforcement does not depend on it — every call re-resolves.
  let announced = first.agent || '';
  const noteIdentity = (who) => {
    if ((who.agent || '') === announced) return;
    announced = who.agent || '';
    send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
  };
  const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
  const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

  // One request at a time, in arrival order: a single pump drains the queue, so a slow write
  // never overlaps the next request, and stdin EOF waits for the queue (and its lock) to finish.
  const queue = []; let pump = null; let ended = false;
  const handle = async (line) => {
    let req; try { req = JSON.parse(line); } catch { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }); return; }
    const validId = (x) => typeof x === 'string' || (typeof x === 'number' && Number.isFinite(x));
    if (!req || typeof req !== 'object' || Array.isArray(req) || typeof req.method !== 'string') {
      // batches are not part of this protocol version; a scalar, null or method-less line is not a request
      send({ jsonrpc: '2.0', id: req && typeof req === 'object' && !Array.isArray(req) && validId(req.id) ? req.id : null, error: { code: -32600, message: 'invalid request: expected one JSON-RPC object with a string method' } });
      return;
    }
    const { id, method } = req;
    // an id that is present but neither a string nor a finite number (true, {}, []) cannot be echoed back: say so
    if (id !== undefined && id !== null && !validId(id)) {
      send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request: id must be a string or a number' } });
      return;
    }
    const isCall = validId(id);
    if (req.params !== undefined && req.params !== null && (typeof req.params !== 'object' || Array.isArray(req.params))) {
      if (isCall) fail(id, -32602, 'params must be an object');
      return;
    }
    const params = req.params || {};
    try {
      agora.store.invalidate();   // long-lived reader: every request sees the board as it is now
      if (method.startsWith('notifications/')) return;   // no response
      // a request without an id is a notification: nothing to answer, and a tool call is never run unanswered
      if (!isCall) return;
      if (method === 'initialize') {
        const info = params.clientInfo && typeof params.clientInfo === 'object' ? params.clientInfo : {};
        const name = info.name;
        // sticky once Codex or Antigravity: a later initialize cannot talk the transport back to writable
        if (typeof name === 'string' && !codexClient() && !agyClient()) clientName = name.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 64);
        reply(id, { protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18', capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'inter-agent-comms', version: VERSION }, instructions: instructionsFor(current()) });
      }
      else if (method === 'ping') reply(id, {});
      else if (method === 'tools/list') {
        const who = current(); noteIdentity(who);
        reply(id, { tools: Object.entries(buildTools(agora, who.agent || '', who.source === 'harness' ? who.session : null, who)).map(([name, t]) => ({ name, description: t.description, inputSchema: t.schema })) });
      }
      else if (method === 'tools/call') {
        const who = current(); noteIdentity(who);
        const name = typeof params.name === 'string' ? params.name : '';
        const tools = buildTools(agora, who.agent || '', who.source === 'harness' ? who.session : null, who);
        const t = Object.hasOwn(tools, name) ? tools[name] : null;
        if (!t) {
          const all = buildTools(agora, 'someone');
          const known = Object.hasOwn(all, name);
          return fail(id, -32602, !known ? `unknown tool ${oneLine(String(params.name), 80)}`
            : who.codex ? `${name} is not available over Codex MCP, which is read-only by design (${who.reason}). ${who.todo}`
              : who.antigravity ? `${name} is not available over Antigravity MCP, which is read-only by design (${who.reason}). ${who.todo}`
                : `${name} needs an identity, and this session has none (${who.reason}). ${who.todo || ''}`.trim());
        }
        const args = params.arguments ?? {};   // omitted or null: no arguments
        const bad = argumentProblem(t.schema, args);
        if (bad) return reply(id, { content: [{ type: 'text', text: `REJECTED (bad-argument): ${bad}\nhint: see this tool's inputSchema; nothing was written` }], isError: true });
        try {
          // a tool returns its text, or { text, isError } for a result that is not a full success
          const res = await t.run(args);
          const text = typeof res === 'string' ? res : String(res?.text ?? '');
          reply(id, { content: [{ type: 'text', text }], ...(typeof res === 'object' && res?.isError ? { isError: true } : {}) });
        }
        catch (e) { const text = (e instanceof Rejected || e?.rejected) ? `REJECTED (${e.code}): ${e.message}${e.hint ? `\nhint: ${e.hint}` : ''}` : `error: ${e.message}`; reply(id, { content: [{ type: 'text', text }], isError: true }); }
      }
      else fail(id, -32601, `method not found: ${oneLine(method, 80)}`);
    } catch (e) { if (isCall) fail(id, -32603, e.message); }
  };
  const drain = async () => {
    await null;   // yield first, so the caller has stored this run in pump before a synchronous queue (only refusals) empties
    while (queue.length) { const item = queue.shift(); if (item === TOO_LONG) tooLong(); else await handle(item); }
    pump = null;
    if (gone) process.exit(0);   // the request in flight finished and released its lock
    // exit once stdout has flushed: a piped parent reads asynchronously, and replies still queued would be lost.
    // Bounded: a parent that closed stdin but never reads stdout must not leave this process behind
    // (not on Windows, where Node writes to pipes synchronously and the write itself blocks).
    if (ended) { setTimeout(() => process.exit(0), EXIT_FLUSH_MS).unref(); process.stdout.write('', () => process.exit(0)); }
  };
  const enqueue = (line) => { const t = line.trim(); if (t) queue.push(t); };
  // Newlines are searched for in each new chunk only; a pending line over MAX_LINE is refused and
  // the rest of it skipped up to its newline, so a newline-free flood cannot grow memory or CPU.
  let buf = ''; let skipping = false;
  // The refusal is queued, not written here: the data handler can run while the pump awaits a write
  // under the store lock, and a blocking stdout write from here would then hold that lock.
  const TOO_LONG = Symbol('too-long');
  const tooLong = () => send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: `request line over ${MAX_LINE} characters; refused` } });
  // the parent went away (EPIPE): nobody is left to answer, so leave quietly instead of crashing with a stack
  // Never exit mid-request: a write holds the store lock until it returns. Drop what is queued,
  // let the pump finish the request in flight, then exit (or exit now when idle).
  process.stdout.on('error', () => { gone = true; queue.length = 0; if (!pump) process.exit(0); });
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    let start = 0; let nl;
    while ((nl = chunk.indexOf('\n', start)) >= 0) {
      const piece = chunk.slice(start, nl); start = nl + 1;
      if (skipping) { skipping = false; buf = ''; continue; }
      if (buf.length + piece.length > MAX_LINE) { buf = ''; queue.push(TOO_LONG); continue; }
      enqueue(buf + piece); buf = '';
    }
    if (!skipping) {
      buf += chunk.slice(start);
      if (buf.length > MAX_LINE) { buf = ''; skipping = true; queue.push(TOO_LONG); }
    }
    if (gone) queue.length = 0;
    if (!pump && queue.length) pump = drain();
  });
  process.stdin.on('end', () => {
    ended = true;
    // stdout already failed: nobody will read a reply, so a final unterminated line is not run
    if (!gone && !skipping && buf) enqueue(buf);
    buf = '';
    if (!pump) pump = drain();
  });
}
