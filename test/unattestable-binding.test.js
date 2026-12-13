// A recognised live harness whose record names a model that no family of that harness can attest
// (unmapped, or from another provider) is read-only: an inherited IAC_AGENT/AGORA_AGENT does not
// write for it, and neither does --as or a direct API write. A fresh session whose record names no
// model yet keeps the launcher binding (the documented startup window). Antigravity runtime
// detection is one classification shared by the CLI/API and MCP. Synthetic stores and homes only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Agora, Rejected, harnessTaskId } from '../src/api.js';
import { doctor } from '../src/doctor.js';
import * as agyModule from '../src/antigravity.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'iac.js');

const CLEAN = {
  IAC_AGENT: '', IAC_INSTANCE: '', AGORA_AGENT: '', AGORA_INSTANCE: '',
  IAC_PROJECT: '', AGORA_PROJECT: '', IAC_KEY: '', AGORA_KEY: '',
  CODEX_THREAD_ID: '', CODEX_SESSION_ID: '', CODEX_HOME: '',
  CLAUDE_CODE_SESSION_ID: '', CLAUDE_SESSION_ID: '', IAC_CLAUDE_AGENT_ID: '', CLAUDE_CONFIG_DIR: '',
  ANTIGRAVITY_CONVERSATION_ID: '', ANTIGRAVITY_APP_DATA_DIR: '', ANTIGRAVITY_AGENT: '', ANTIGRAVITY_LS_ADDRESS: '',
  IAC_HOOK_RECEIPT_DIR: '', PLUGIN_DATA: '',
  IAC_DOCTOR_WSL_USERS: '', IAC_DOCTOR_MANAGED_SETTINGS: '',
};

function tmp(t, prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

function freshStore(t) {
  const home = tmp(t, 'iac-unatt-store-');
  const a = new Agora(home, { env: { ...CLEAN, IAC_PROJECT: 'o/r' }, autoSweep: false, fsync: false });
  a.init({ agents: ['fable', 'opus', 'sol', 'gemini'], human: 'ada' });
  a.setFamilyModels('sol', ['gpt-6-sol']);
  a.setFamilyHarness('sol', 'codex');
  a.setFamilyModels('gemini', ['gemini-4-pro*']);
  a.setFamilyHarness('gemini', 'antigravity');
  return { a, home };
}

/** A Claude Code session record under a synthetic HOME; `models: []` is a fresh session. */
function claudeSession(t, { models = [], id = `sess-${Math.random().toString(16).slice(2)}`, write = true } = {}) {
  let file;
  const home = tmp(t, 'iac-unatt-claude-');
  const dir = path.join(home, '.claude', 'projects', '-tmp-project');
  fs.mkdirSync(dir, { recursive: true });
  if (write) {
    file = path.join(dir, `${id}.jsonl`);
    fs.writeFileSync(file, JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: 'hi' } }) + '\n');
    for (const model of models) {
      fs.appendFileSync(file, JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), sessionId: id, message: { role: 'assistant', model } }) + '\n');
    }
  }
  return { id, home, file, env: { ...CLEAN, HOME: home, USERPROFILE: home, CLAUDE_CODE_SESSION_ID: id } };
}

/** A Codex task rollout under a synthetic CODEX_HOME; `model: null` writes session_meta only. */
function codexSession(t, { model = 'gpt-6-sol', id = `019a0000-0000-7000-8000-${Math.random().toString(16).slice(2, 14).padEnd(12, '0')}` } = {}) {
  const home = tmp(t, 'iac-unatt-codex-');
  const codex = path.join(home, '.codex');
  const dir = path.join(codex, 'sessions', '2026', '12', '04');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rollout-2026-12-04T12-00-00-${id}.jsonl`);
  fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id, session_id: id, cwd: process.cwd() } }) + '\n');
  if (model) fs.appendFileSync(file, JSON.stringify({ type: 'turn_context', payload: { model, cwd: process.cwd() } }) + '\n');
  return { env: { ...CLEAN, HOME: home, USERPROFILE: home, CODEX_HOME: codex, CODEX_THREAD_ID: id } };
}

/** An Antigravity conversation transcript under a synthetic app-data dir; `models: []` is a fresh conversation. */
function agySession(t, { models = [], id = `conv-${Math.random().toString(16).slice(2)}`, write = true } = {}) {
  const home = tmp(t, 'iac-unatt-agy-');
  const appDir = path.join(home, '.gemini', 'antigravity');
  if (write) {
    const logs = path.join(appDir, 'brain', id, '.system_generated', 'logs');
    fs.mkdirSync(logs, { recursive: true });
    const file = path.join(logs, 'transcript.jsonl');
    let step = 0;
    fs.writeFileSync(file, JSON.stringify({ step_index: step++, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nhi\n</USER_REQUEST>' }) + '\n');
    for (const model of models) {
      fs.appendFileSync(file, JSON.stringify({ step_index: step++, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model, content: 'done' }) + '\n');
    }
  } else {
    fs.mkdirSync(appDir, { recursive: true });
  }
  return { env: { ...CLEAN, HOME: home, USERPROFILE: home, ANTIGRAVITY_APP_DATA_DIR: appDir, ANTIGRAVITY_CONVERSATION_ID: id } };
}

const isRejected = (code) => (e) => e instanceof Rejected && e.code === code;

function whoami(home, env) {
  const r = spawnSync(process.execPath, [BIN, '--home', home, 'whoami'], {
    env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, ...env }, encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

test('an unmapped model refuses an inherited launcher binding in every recognised harness', async (t) => {
  const { a, home } = freshStore(t);
  const cases = [
    { name: 'Claude Code', env: claudeSession(t, { models: ['claude-unknown-9'] }).env, bound: 'opus', model: 'claude-unknown-9' },
    { name: 'Codex', env: codexSession(t, { model: 'gpt-9-unknown' }).env, bound: 'sol', model: 'gpt-9-unknown' },
    { name: 'Antigravity', env: agySession(t, { models: ['gemini-9-x'] }).env, bound: 'gemini', model: 'gemini-9-x' },
  ];
  for (const c of cases) {
    for (const v of ['IAC_AGENT', 'AGORA_AGENT']) {
      const env = { ...c.env, [v]: c.bound, IAC_PROJECT: 'o/r' };
      const s = new Agora(home, { env, autoSweep: false });
      const id = s.identity();
      const label = `${c.name} ${v}`;
      assert.equal(id.agent, null, label);
      assert.equal(id.source, null, label);
      assert.equal(id.unmapped, true, label);
      assert.match(id.reason, new RegExp(`model '${c.model}' matches no family in config\\.json \\(families\\)`), label);
      assert.match(id.reason, new RegExp(`${v}=${c.bound} ignored`), label);
      // the existing family-mapping remediation, not a relaunch hint
      assert.match(id.todo, /^ask the operator to map this model to an agent: iac set-models <agent> --models '/, label);
      assert.doesNotMatch(id.todo, /iac-launch/, label);
      assert.throws(() => s.identity({ explicit: c.bound }), isRejected('identity-override'), label);
      await assert.rejects(s.open({ as: c.bound, project: 'o/r', title: 'unmapped bound', body: 'x' }), isRejected('unattested-identity'), label);
    }
  }
  assert.match(whoami(home, { ...cases[0].env, IAC_AGENT: 'opus' }), /why: .*matches no family.*IAC_AGENT=opus ignored/);
  assert.equal(a.threads().length, 0, 'nothing was written');
});

test('a Claude Code session naming an unmapped model refuses --as and direct API writes', async (t) => {
  const { a, home } = freshStore(t);
  const env = { ...claudeSession(t, { models: ['claude-unknown-9'] }).env, IAC_PROJECT: 'o/r' };
  const s = new Agora(home, { env, autoSweep: false });
  for (const want of ['opus', 'ada']) {
    await assert.rejects(s.open({ as: want, project: 'o/r', title: 'unmapped self', body: 'x' }), isRejected('unattested-identity'), want);
    assert.throws(() => s.identity({ explicit: want }), (e) => isRejected('identity-override')(e) && /iac set-models/.test(e.hint), want);
  }
  assert.equal(s.identity().agent, null);
  assert.equal(s.identity().unmapped, true);
  assert.equal(a.threads().length, 0, 'nothing was written');
});

test('a valid family mapping and a fresh launch keep working under a launcher binding', async (t) => {
  const { a, home } = freshStore(t);
  const open = async (env, as) => {
    const s = new Agora(home, { env: { ...env, IAC_PROJECT: 'o/r' }, autoSweep: false });
    const { thread } = await s.open({ as, project: 'o/r', title: `ok ${as}`, body: 'x' });
    return a.thread(thread).posts[0].idSource;
  };
  // valid mapping: the binding agrees with the attested family, or the harness alone names it
  assert.equal(await open({ ...claudeSession(t, { models: ['claude-opus-5'] }).env, IAC_AGENT: 'opus' }, 'opus'), 'launcher');
  assert.equal(await open(claudeSession(t, { models: ['claude-opus-5'] }).env, 'opus'), 'harness');
  assert.equal(await open({ ...codexSession(t, { model: 'gpt-6-sol' }).env, IAC_AGENT: 'sol' }, 'sol'), 'launcher');
  assert.equal(await open({ ...agySession(t, { models: ['gemini-4-pro'] }).env, IAC_AGENT: 'gemini' }, 'gemini'), 'launcher');
  // fresh launch: the record exists but names no model yet, or is not written yet
  assert.equal(await open({ ...claudeSession(t, { models: [] }).env, IAC_AGENT: 'opus' }, 'opus'), 'launcher');
  assert.equal(await open({ ...claudeSession(t, { write: false }).env, IAC_AGENT: 'opus' }, 'opus'), 'launcher');
  assert.equal(await open({ ...codexSession(t, { model: null }).env, IAC_AGENT: 'sol' }, 'sol'), 'launcher');
  assert.equal(await open({ ...agySession(t, { models: [] }).env, IAC_AGENT: 'gemini' }, 'gemini'), 'launcher');
  assert.equal(await open({ ...agySession(t, { write: false }).env, AGORA_AGENT: 'gemini' }, 'gemini'), 'launcher');
  // a fresh Claude Code session with no binding keeps the self-declared fallback
  assert.equal(await open(claudeSession(t, { models: [] }).env, 'fable'), 'self');
  // a binding that contradicts an attested family is still stale, not ignored
  const stale = new Agora(home, { env: { ...claudeSession(t, { models: ['claude-fable-5'] }).env, IAC_AGENT: 'opus' }, autoSweep: false });
  assert.throws(() => stale.identity(), isRejected('stale-binding'));
});

test('Antigravity runtime classification is shared by the CLI/API and MCP', async (t) => {
  const { a, home } = freshStore(t);
  const plain = tmp(t, 'iac-unatt-plain-');
  const base = { ...CLEAN, HOME: plain, USERPROFILE: plain, IAC_PROJECT: 'o/r' };
  for (const [k, v] of [['ANTIGRAVITY_AGENT', '1'], ['ANTIGRAVITY_LS_ADDRESS', 'localhost:49721']]) {
    // auxiliary markers alone: ambiguous, read-only, --as refused
    const s = new Agora(home, { env: { ...base, [k]: v }, autoSweep: false });
    const id = s.identity();
    assert.equal(id.harness, 'ambiguous', k);
    assert.equal(id.agent, null, k);
    assert.match(id.reason, new RegExp(`${k} is present without ANTIGRAVITY_CONVERSATION_ID`), k);
    assert.match(id.todo, /ANTIGRAVITY_CONVERSATION_ID/, k);
    assert.throws(() => s.identity({ explicit: 'gemini' }), isRejected('identity-override'), k);
    await assert.rejects(s.open({ as: 'gemini', project: 'o/r', title: 'aux', body: 'x' }), isRejected('identity-conflict'), k);
    // an auxiliary-only marker stays read-only even with a launcher binding, which it cannot tell
    // from one inherited from the parent shell
    for (const bind of [{ IAC_AGENT: 'gemini' }, { AGORA_AGENT: 'gemini' }]) {
      const bound = new Agora(home, { env: { ...base, [k]: v, ...bind }, autoSweep: false });
      const bid = bound.identity();
      assert.deepEqual([bid.harness, bid.agent, bid.source], ['ambiguous', null, null], `${k} + ${Object.keys(bind)[0]}`);
      assert.match(bid.reason, /ignored: launcher binding cannot override an Antigravity runtime marker without a conversation id/, k);
      assert.doesNotMatch(bid.todo, /bind it explicitly/, k);
      await assert.rejects(bound.open({ project: 'o/r', title: 'aux bound', body: 'x' }), isRejected('identity-conflict'), `${k} bound open`);
      await assert.rejects(bound.open({ as: 'gemini', project: 'o/r', title: 'aux bound as', body: 'x' }), isRejected('identity-conflict'), `${k} bound --as`);
    }
  }
  // compatibility: several harness ids (the nested-harness case) keep the explicit iac-launch binding
  const nested = new Agora(home, { env: { ...base, CLAUDE_CODE_SESSION_ID: 'c-1', CODEX_THREAD_ID: 't-1', IAC_AGENT: 'gemini' }, autoSweep: false });
  assert.deepEqual([nested.identity().harness, nested.identity().agent, nested.identity().source], ['ambiguous', 'gemini', 'launcher']);
  // a conversation id plus auxiliary markers is Antigravity, attested from its transcript
  const conv = new Agora(home, { env: { ...agySession(t, { models: ['gemini-4-pro'] }).env, ANTIGRAVITY_AGENT: '1', ANTIGRAVITY_LS_ADDRESS: 'localhost:1', IAC_PROJECT: 'o/r' }, autoSweep: false });
  assert.deepEqual([conv.identity().harness, conv.identity().agent, conv.identity().source], ['antigravity', 'gemini', 'harness']);
  // configuration-only ANTIGRAVITY_APP_DATA_DIR is not a runtime: a plain shell with --as
  const cfgOnly = new Agora(home, { env: { ...base, ANTIGRAVITY_APP_DATA_DIR: path.join(plain, '.gemini', 'antigravity') }, autoSweep: false });
  assert.equal(cfgOnly.identity().harness, null);
  assert.equal(cfgOnly.identity({ explicit: 'ada' }).source, 'self');
  assert.match(whoami(home, { ...base, ANTIGRAVITY_AGENT: '1' }), /ANTIGRAVITY_AGENT is present without ANTIGRAVITY_CONVERSATION_ID/);
  const { antigravityRuntime, antigravityMcpMarker } = agyModule;
  assert.equal(typeof antigravityRuntime, 'function', 'one shared Antigravity runtime classifier is exported');

  // the conversation id identifies the runtime; auxiliary markers alone are ambiguous;
  // the configuration-only ANTIGRAVITY_APP_DATA_DIR is not runtime detection
  assert.deepEqual(antigravityRuntime({ ANTIGRAVITY_CONVERSATION_ID: 'c1', ANTIGRAVITY_AGENT: '1' }), { kind: 'conversation', marker: 'ANTIGRAVITY_CONVERSATION_ID' });
  assert.deepEqual(antigravityRuntime({ ANTIGRAVITY_AGENT: '1' }), { kind: 'auxiliary', marker: 'ANTIGRAVITY_AGENT' });
  assert.deepEqual(antigravityRuntime({ ANTIGRAVITY_LS_ADDRESS: 'localhost:1' }), { kind: 'auxiliary', marker: 'ANTIGRAVITY_LS_ADDRESS' });
  assert.equal(antigravityRuntime({ ANTIGRAVITY_APP_DATA_DIR: '/x' }), null);
  assert.equal(antigravityRuntime({}), null);
  for (const env of [{ ANTIGRAVITY_CONVERSATION_ID: 'c1' }, { ANTIGRAVITY_AGENT: '1' }, { ANTIGRAVITY_LS_ADDRESS: 'h:1' }, { ANTIGRAVITY_APP_DATA_DIR: '/x' }, {}]) {
    assert.equal(antigravityMcpMarker(env), antigravityRuntime(env)?.marker ?? null, JSON.stringify(env));
  }

  assert.equal(a.threads().length, 0, 'nothing was written');
});

const sysEnv = () => ({ PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT });
function hookBrief(home, env, payload) {
  return spawnSync(process.execPath, [BIN, '--home', home, 'brief', '--hook'], {
    env: { ...sysEnv(), ...env }, input: JSON.stringify(payload), encoding: 'utf8', timeout: 20_000,
  });
}

test('an auxiliary Antigravity marker beside a Claude or Codex id leaves that harness record to decide', async (t) => {
  const { a, home } = freshStore(t);
  for (const [k, v] of [['ANTIGRAVITY_AGENT', '1'], ['ANTIGRAVITY_LS_ADDRESS', 'localhost:49721']]) {
    // a binding that disagrees with the attested family is stale, in Claude Code and in Codex
    const fable = new Agora(home, { env: { ...claudeSession(t, { models: ['claude-fable-5'] }).env, [k]: v, IAC_AGENT: 'opus', IAC_PROJECT: 'o/r' }, autoSweep: false });
    assert.throws(() => fable.identity(), isRejected('stale-binding'), `${k} Claude`);
    await assert.rejects(fable.open({ as: 'opus', project: 'o/r', title: 'stale', body: 'x' }), isRejected('stale-binding'), `${k} Claude`);
    const codex = new Agora(home, { env: { ...codexSession(t, { model: 'gpt-6-sol' }).env, [k]: v, IAC_AGENT: 'gemini', IAC_PROJECT: 'o/r' }, autoSweep: false });
    assert.throws(() => codex.identity(), isRejected('stale-binding'), `${k} Codex`);
    // an unmapped model with a binding is refused
    const unk = new Agora(home, { env: { ...claudeSession(t, { models: ['claude-unknown-9'] }).env, [k]: v, IAC_AGENT: 'opus', IAC_PROJECT: 'o/r' }, autoSweep: false });
    assert.deepEqual([unk.identity().harness, unk.identity().agent, unk.identity().unmapped], ['claude-code', null, true], k);
    await assert.rejects(unk.open({ as: 'opus', project: 'o/r', title: 'unmapped', body: 'x' }), isRejected('unattested-identity'), k);
    // an attested session with no binding still writes
    const opus = claudeSession(t, { models: ['claude-opus-5'] });
    const s = new Agora(home, { env: { ...opus.env, [k]: v, IAC_PROJECT: 'o/r' }, autoSweep: false });
    assert.deepEqual([s.identity().harness, s.identity().agent, s.identity().source], ['claude-code', 'opus', 'harness'], k);
    const { thread } = await s.open({ as: 'opus', project: 'o/r', title: `attested ${k}`, body: 'x' });
    assert.equal(a.thread(thread).posts[0].idSource, 'harness');
  }
  // the Claude id is the task id beside an auxiliary marker; a conversation id still competes
  assert.equal(harnessTaskId({ CLAUDE_CODE_SESSION_ID: 's1', ANTIGRAVITY_AGENT: '1' }), 's1');
  assert.equal(harnessTaskId({ CODEX_THREAD_ID: 'c1', ANTIGRAVITY_LS_ADDRESS: 'h:1' }), 'c1');
  assert.equal(harnessTaskId({ ANTIGRAVITY_AGENT: '1' }), null);
  assert.equal(harnessTaskId({ CLAUDE_CODE_SESSION_ID: 's1', ANTIGRAVITY_CONVERSATION_ID: 'conv' }), null);
});

test('brief --hook with an auxiliary Antigravity marker briefs the Claude session its payload names', async (t) => {
  const { home } = freshStore(t);
  const live = new Agora(home, { env: { ...CLEAN }, autoSweep: false });
  const { thread } = await live.open({ as: 'ada', title: 'need opus', kind: 'question', body: 'over to @opus', waitingOn: ['opus'], project: 'o/r' });
  const opus = claudeSession(t, { models: ['claude-opus-5'] });
  const env = { ...CLEAN, HOME: opus.home, USERPROFILE: opus.home, CLAUDE_CODE_SESSION_ID: '', IAC_PROJECT: 'o/r', ANTIGRAVITY_AGENT: '1' };
  // a verifiable payload, and a payload whose session is found under HOME without a transcript path
  for (const payload of [{ session_id: opus.id, transcript_path: opus.file }, { session_id: opus.id, hook_event_name: 'UserPromptSubmit' }]) {
    const r = hookBrief(home, env, payload);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`^iac\\[opus.*${thread}`), JSON.stringify(payload));
  }
  // a conversation id still gates a payload that is not verifiably Claude's
  assert.equal(hookBrief(home, { ...env, ANTIGRAVITY_CONVERSATION_ID: 'conv-x' }, { session_id: opus.id }).stdout, '');
});

test('doctor names the conversation-id remedy for an auxiliary-only Antigravity marker', (t) => {
  const { home } = freshStore(t);
  const plain = tmp(t, 'iac-unatt-doc-');
  const r = doctor({ home, env: { ...CLEAN, HOME: plain, USERPROFILE: plain, ANTIGRAVITY_LS_ADDRESS: 'localhost:1' }, resolve: { homedir: plain, wslUsers: null }, cwd: plain, managedSettings: null });
  const h = r.checks.find((c) => c.id === 'harness');
  assert.equal(h.status, 'fail');
  assert.match(h.message, /ANTIGRAVITY_LS_ADDRESS is present without ANTIGRAVITY_CONVERSATION_ID/);
  assert.match(h.fix, /run_command shell, which exports ANTIGRAVITY_CONVERSATION_ID/);
  assert.doesNotMatch(h.fix, /bind it explicitly/);
  assert.match(h.fix, /read-only, even with iac-launch/);
});

test('a model mapped to a family that is not a registered agent attests nobody', async (t) => {
  const { a, home } = freshStore(t);   // sonnet is seeded in families but not registered
  // a hand-edited mapping for an unregistered Codex family (set-models only accepts registered agents)
  const cfgFile = path.join(home, 'config.json');
  const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  cfg.families = { ...cfg.families, nova: ['gpt-6-nova'] }; cfg.familyHarness = { ...cfg.familyHarness, nova: 'codex' };
  fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2));
  const cases = [
    { name: 'Claude Code', env: claudeSession(t, { models: ['claude-sonnet-5'] }).env, bound: 'opus', family: 'sonnet' },
    { name: 'Codex', env: codexSession(t, { model: 'gpt-6-nova' }).env, bound: 'sol', family: 'nova' },
  ];
  for (const c of cases) {
    const bound = new Agora(home, { env: { ...c.env, IAC_AGENT: c.bound, IAC_PROJECT: 'o/r' }, autoSweep: false });
    const id = bound.identity();
    assert.deepEqual([id.agent, id.source, id.unregistered], [null, null, true], c.name);
    assert.match(id.reason, new RegExp(`maps to family '${c.family}', which is not a registered agent \\(IAC_AGENT=${c.bound} ignored: launcher binding cannot override a session whose model's family '${c.family}' is not a registered agent\\)$`), c.name);
    assert.doesNotMatch(id.reason, /cannot be (verified|attested)/, c.name);
    assert.match(id.todo, new RegExp(`^ask the operator to register this family as an agent: iac add-agent ${c.family} \\(or extend an existing agent's mapping with iac set-models <agent> --models '`), c.name);
    assert.throws(() => bound.identity({ explicit: c.bound }), isRejected('identity-override'), c.name);
    await assert.rejects(bound.open({ as: c.bound, project: 'o/r', title: 'unregistered bound', body: 'x' }), isRejected('unattested-identity'), c.name);
    // no binding: --as is refused, the human included, and so are direct API writes
    const plain = new Agora(home, { env: { ...c.env, IAC_PROJECT: 'o/r' }, autoSweep: false });
    for (const want of ['ada', c.bound]) {
      await assert.rejects(plain.open({ as: want, project: 'o/r', title: 'unregistered self', body: 'x' }), isRejected('unattested-identity'), `${c.name} ${want}`);
      assert.throws(() => plain.identity({ explicit: want }), (e) => isRejected('identity-override')(e) && /iac add-agent/.test(e.hint), `${c.name} ${want}`);
    }
  }
  assert.equal(a.threads().length, 0, 'nothing was written');
});

test('a <synthetic> model entry is not model evidence; the previous model still attests', async (t) => {
  const { a, home } = freshStore(t);
  const s = claudeSession(t, { models: ['claude-opus-5', '<synthetic>'] });
  const harness = new Agora(home, { env: { ...s.env, IAC_PROJECT: 'o/r' }, autoSweep: false });
  assert.deepEqual([harness.identity().agent, harness.identity().model, harness.identity().source], ['opus', 'claude-opus-5', 'harness']);
  const launched = new Agora(home, { env: { ...s.env, IAC_AGENT: 'opus', IAC_PROJECT: 'o/r' }, autoSweep: false });
  const { thread } = await launched.open({ as: 'opus', project: 'o/r', title: 'after api error', body: 'x' });
  assert.equal(a.thread(thread).posts[0].idSource, 'launcher');
});

test('the unmapped-model hint never suggests a bare * glob', (t) => {
  const { home } = freshStore(t);
  const bare = new Agora(home, { env: { ...codexSession(t, { model: 'gptx' }).env, IAC_PROJECT: 'o/r' }, autoSweep: false }).identity();
  assert.equal(bare.todo, "ask the operator to map this model to an agent: iac set-models <agent> --models 'gptx'");
  const dashed = new Agora(home, { env: { ...claudeSession(t, { models: ['claude-unknown-9'] }).env, IAC_PROJECT: 'o/r' }, autoSweep: false }).identity();
  assert.equal(dashed.todo, "ask the operator to map this model to an agent: iac set-models <agent> --models 'claude-unknown-*'");
});
