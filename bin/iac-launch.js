#!/usr/bin/env node
/**
 * Bind an inter-agent-comms identity to a harness process (cross-platform).
 * usage: iac-launch <agent> [-- command [args...]]
 *   iac-launch <registered-agent> -> configured harness command
 * Hooks and MCP servers spawned by the harness inherit IAC_AGENT, IAC_HOME and IAC_INSTANCE.
 * For one release it also sets the legacy AGORA_* names, so an older copy of the tool in the
 * child (a not-yet-upgraded plugin) still binds to the same identity and store.
 *
 * Optional. iac normally reads identity from the harness's own session record; this is
 * the override for harnesses that attest nothing (or a fresh session before its record is written).
 * A binding that contradicts the live model is refused as 'stale-binding', and a binding is ignored
 * when a detected harness session is switching models, names an incompatible/cross-harness model or one
 * no family of that harness maps (or that maps to an unregistered family), or
 * has a relative home/app-data dir or an ambiguous, unreadable, over-cap, or invalid session record,
 * and in a shell that carries only an auxiliary Antigravity marker (ANTIGRAVITY_AGENT or
 * ANTIGRAVITY_LS_ADDRESS without a conversation, Claude or Codex id).
 */
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { Store, resolveHome, INSTANCE_RE } from '../src/store.js';
import { winCommandLine, winShell, WinArgError } from '../src/winargs.js';
import { envVar } from '../src/env.js';

const argv = process.argv.slice(2);
const agent = (argv.shift() || '').toLowerCase();
const usage = () => { console.error('usage: iac-launch <agent> [-- command...]'); process.exit(64); };
if (!agent) usage();
const home = resolveHome();
const store = new Store(home);
const registry = store.exists() ? store.registry() : null;
if (registry && !Object.hasOwn(registry, agent)) {
  console.error(`iac-launch: '${agent}' is not registered in ${home} (iac add-agent ${agent})`);
  process.exit(65);
}

let cmd;
if (argv[0] === '--') cmd = argv.slice(1);
else {
  // Launch commands live in config.json; the agent roster lives in agents.json.
  const launch = store.exists() ? (store.config().launch || {}) : {};
  const configured = Object.hasOwn(launch, agent) ? launch[agent] : null;
  if (configured === null || configured === undefined) {
    console.error(`iac-launch: no launch command for '${agent}'.\n  set one:  iac set-launch ${agent} -- <command...>\n  or pass:  iac-launch ${agent} -- <command...>`);
    process.exit(64);
  }
  if (!Array.isArray(configured) || !configured.length || !configured.every((x) => typeof x === 'string') || configured[0] === '') {
    console.error(`iac-launch: invalid launch command for '${agent}' in ${home} (expected a non-empty list of strings)`);
    process.exit(64);
  }
  cmd = [...configured, ...argv];
}
if (!cmd.length) usage();
// Fallback label per launch. A resume-stable harness task/session id takes
// precedence inside iac when the child exposes one.
const inherited = envVar(process.env, 'INSTANCE');
const inheritedAgent = (envVar(process.env, 'AGENT') || '').toLowerCase();
const fromOtherAgent = !!inheritedAgent && inheritedAgent !== agent;
const claimedByLonger = !!(inherited && registry && Object.keys(registry).some(
  (n) => n !== agent && n.startsWith(`${agent}-`) && inherited.startsWith(`${n}-`),
));
const validInherited = inherited && !fromOtherAgent && !claimedByLonger
  && INSTANCE_RE.test(inherited) && inherited.startsWith(`${agent}-`) && inherited.length > agent.length + 1;
const instance = validInherited ? inherited : `${agent}-${randomBytes(2).toString('hex')}`;
const env = { ...process.env, IAC_AGENT: agent, IAC_HOME: home, IAC_INSTANCE: instance,
  AGORA_AGENT: agent, AGORA_HOME: home, AGORA_INSTANCE: instance };
console.error(`iac-launch: ${agent} (fallback instance ${instance})`);
// Windows shims (codex.cmd, claude.cmd) need cmd.exe; Node would join args unquoted,
// so hand it one pre-quoted line instead.
let line;
if (process.platform === 'win32') {
  try { line = winCommandLine(cmd, { env }); } catch (e) {
    if (!(e instanceof WinArgError)) throw e;
    console.error(`iac-launch: ${e.message}`); process.exit(64);
  }
}
// winShell = Node's shell: true wrapper (cmd.exe /d /s /c) plus /e:on /v:off, so the
// registry cannot change how the pre-quoted line parses.
const r = line !== undefined
  ? spawnSync(...winShell(line), { stdio: 'inherit', env, windowsVerbatimArguments: true })
  : spawnSync(cmd[0], cmd.slice(1), { stdio: 'inherit', env });
if (r.error) { console.error(`iac-launch: ${r.error.message}`); process.exit(127); }
process.exit(r.status ?? 1);
