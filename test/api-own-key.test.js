import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Agora, Rejected, resolveIdentity } from '../src/api.js';
import { signEvent, verifyEvent, generateKeypair } from '../src/crypto.js';
import { doctor } from '../src/doctor.js';
import { deriveState } from '../src/rules.js';

const bin = fileURLToPath(new URL('../bin/iac.js', import.meta.url));

const CLEAN = {
  IAC_AGENT: '', IAC_INSTANCE: '', AGORA_AGENT: '', AGORA_INSTANCE: '',
  CODEX_THREAD_ID: '', CODEX_SESSION_ID: '', CLAUDE_CODE_SESSION_ID: '', CLAUDE_SESSION_ID: '',
  IAC_CLAUDE_AGENT_ID: '', ANTIGRAVITY_CONVERSATION_ID: '', ANTIGRAVITY_APP_DATA_DIR: '',
  ANTIGRAVITY_AGENT: '', ANTIGRAVITY_LS_ADDRESS: '', IAC_HOOK_RECEIPT_DIR: '', PLUGIN_DATA: '',
  IAC_DOCTOR_WSL_USERS: '', IAC_DOCTOR_MANAGED_SETTINGS: '',
};

const PROTO_KEYS = ['toString', 'constructor', 'valueOf', 'hasOwnProperty', '__proto__'];

function setupStore(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-api-ownkey-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const a = new Agora(home, { env: { ...CLEAN, IAC_PROJECT: 'o/r' }, autoSweep: false });
  a.init({ agents: ['opus', 'sol'], human: 'ada' });
  return { home, a };
}

test('api.js own-key: resolveIdentity treats prototype-named families and explicit overrides as unregistered', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-id-proto-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const appDir = path.join(root, 'agy');
  const session = 'conv-proto-check';
  const logsDir = path.join(appDir, 'brain', session, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(
    path.join(logsDir, 'transcript.jsonl'),
    `${JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'proto-model-1' })}\n`,
  );

  for (const protoFamily of ['constructor']) {
    const res = resolveIdentity({
      env: { ...CLEAN, ANTIGRAVITY_APP_DATA_DIR: appDir, ANTIGRAVITY_CONVERSATION_ID: session },
      config: {
        families: { [protoFamily]: ['proto-model-*'] },
        familyHarness: { [protoFamily]: 'antigravity' },
      },
      registry: { opus: { role: 'agent' }, ada: { role: 'human' } },
    });
    assert.equal(res.agent, null, protoFamily);
    assert.equal(res.family, protoFamily);
    assert.equal(res.unregistered, true, protoFamily);
    assert.match(res.reason, /is not a registered agent/, protoFamily);
  }

  // explicit: 'toString' / 'constructor' while attested as opus must throw identity-override without human hint.
  for (const wantProto of ['toString', 'constructor']) {
    assert.throws(
      () => resolveIdentity({
        explicit: wantProto,
        env: { ...CLEAN, ANTIGRAVITY_APP_DATA_DIR: appDir, ANTIGRAVITY_CONVERSATION_ID: session },
        config: {
          families: { opus: ['proto-model-*'] },
          familyHarness: { opus: 'antigravity' },
        },
        registry: { opus: { role: 'agent' }, ada: { role: 'human' } },
      }),
      (e) => e instanceof Rejected && e.code === 'identity-override' && /Relaunch through iac-launch/.test(e.hint) && !/human/.test(e.hint),
      wantProto,
    );
  }
});

test('api.js own-key: write/control paths reject prototype-key authors with unknown-author without mutating state', async (t) => {
  const { home, a } = setupStore(t);
  const { thread, post } = await a.open({
    as: 'opus',
    title: 'Prototype author checks',
    kind: 'question',
    body: 'waiting on sol',
    waitingOn: ['sol'],
    project: 'unscoped',
  });
  await a.post({ as: 'sol', thread, kind: 'ack', body: 'claimed' });

  const threadPath = a.store.threadPath(thread);
  const beforeThread = fs.readFileSync(threadPath, 'utf8');
  const damagedLine = '{"corrupt":\n';
  fs.appendFileSync(threadPath, damagedLine);
  const withDamaged = fs.readFileSync(threadPath, 'utf8');
  a.store.invalidate();

  for (const key of PROTO_KEYS) {
    const postCode = key === '__proto__' ? 'bad-instance' : 'unknown-author';
    await assert.rejects(
      a.open({ as: key, title: 'bad open', body: 'x' }),
      (e) => e instanceof Rejected && e.code === postCode,
      `open:${key}`,
    );
    await assert.rejects(
      a.post({ as: key, thread, body: 'x' }),
      (e) => e instanceof Rejected && e.code === postCode,
      `post:${key}`,
    );
    await assert.rejects(
      a.close({ as: key, thread, body: 'x' }),
      (e) => e instanceof Rejected && e.code === postCode,
      `close:${key}`,
    );
    await assert.rejects(
      a.clearWait({ as: key, thread, post, on: 'sol' }),
      (e) => e instanceof Rejected && e.code === 'unknown-author',
      `clearWait:${key}`,
    );
    await assert.rejects(
      a.reissue({ as: key, thread, post, on: 'sol' }),
      (e) => e instanceof Rejected && e.code === 'unknown-author',
      `reissue:${key}`,
    );
    await assert.rejects(
      a.setProject({ as: key, thread, project: 'o/r' }),
      (e) => e instanceof Rejected && e.code === 'unknown-author',
      `setProject:${key}`,
    );
    await assert.rejects(
      a.repair({ as: key, thread }),
      (e) => e instanceof Rejected && e.code === 'unknown-author',
      `repair:${key}`,
    );
    await assert.rejects(
      a.lock({ as: key, thread, reason: 'hold' }),
      (e) => e instanceof Rejected && e.code === 'unknown-author',
      `lock:${key}`,
    );
    await assert.rejects(
      a.unlock({ as: key, thread, reason: 'release' }),
      (e) => e instanceof Rejected && e.code === 'unknown-author',
      `unlock:${key}`,
    );
  }

  assert.equal(fs.readFileSync(threadPath, 'utf8'), withDamaged);
  // Restore clean thread file by removing appended damaged line to double-check verification untouched.
  fs.writeFileSync(threadPath, beforeThread);
  a.store.invalidate();
  assert.equal(a.verify(thread).ok, true);
  void home;
});

test('api.js own-key: _verifySignature, waitingBoard, awaitView, and rate-window fail closed on prototype-named keys', (t) => {
  const { a } = setupStore(t);
  const reg = a.registry();
  const { publicPem, privatePem } = generateKeypair();
  const unsigned = {
    type: 'open',
    id: 'p-proto1',
    thread: 't-proto1',
    author: 'toString',
    ts: new Date().toISOString(),
    title: 'T',
    kind: 'status',
    body: 'b',
    prev: null,
  };
  const fakeEvent = { ...unsigned, sig: signEvent(unsigned, privatePem) };
  assert.equal(verifyEvent(fakeEvent, publicPem), true);
  assert.equal(a._verifySignature(fakeEvent, reg), false);
  // Even if an attacker-polluted prototype defines a publicKey for `toString`, own-key check still rejects.
  const protoReg = Object.assign(Object.create({ toString: { role: 'agent', publicKey: publicPem } }), reg);
  assert.equal(a._verifySignature(fakeEvent, protoReg), false);

  const syntheticState = {
    id: 't-proto2',
    status: 'open',
    project: 'o/r',
    title: 'Proto wait',
    closed: false,
    posts: [
      {
        id: 'p-11111111',
        author: 'toString',
        kind: 'question',
        ts: new Date(Date.now() - 3600_000 * 48).toISOString(),
        waitingOn: ['constructor'],
      },
      {
        id: 'p-22222222',
        author: 'constructor',
        instance: 'constructor@o/r',
        kind: 'ack',
        ts: new Date(Date.now() - 3600_000 * 24).toISOString(),
      },
    ],
    waitClears: [],
  };
  assert.doesNotThrow(() => a._waitBoard([syntheticState]));
  assert.doesNotThrow(() => a._waitHistory(syntheticState));
  assert.equal(
    a._countsTowardRate({
      posts: [{ id: 'p-33333333', author: 'toString', kind: 'status', ts: new Date(Date.now() - 1000).toISOString() }],
    }, Date.now()),
    true,
  );
});

test('api.js own-key: roleOf and polluted-prototype registries fail closed across role reads and write paths', async (t) => {
  const { a } = setupStore(t);
  for (const key of PROTO_KEYS) assert.equal(a.roleOf(key), null, `roleOf(${key})`);
  assert.equal(a.roleOf('opus'), 'agent');
  assert.equal(a.roleOf('ada'), 'human');

  const realReg = a.registry();
  const { publicPem } = generateKeypair();
  // Prototype-polluted registry (no global Object.prototype mutation): tests own-key enforcement on role/entry reads.
  const proto = {
    protoHuman: { role: 'human', publicKey: publicPem },
    protohuman: { role: 'human', publicKey: publicPem },
    protoAgent: { role: 'agent', publicKey: publicPem },
  };
  const pollutedReg = Object.assign(Object.create(proto), realReg, { noRoleAgent: { publicKey: publicPem } });
  const origRegistry = a.store.registry.bind(a.store);
  a.store.registry = () => pollutedReg;
  try {
    assert.equal(a.roleOf('noRoleAgent'), 'agent');
    assert.equal(a.roleOf('protoHuman'), null);
    assert.equal(a.roleOf('protoAgent'), null);
    assert.equal(
      a._countsTowardRate({
        posts: [{ id: 'p-44444444', author: 'protoHuman', kind: 'status', ts: new Date(Date.now() - 1000).toISOString() }],
      }, Date.now()),
      true,
    );
    const { thread } = await a.open({
      as: 'opus',
      title: 'Polluted prototype test',
      kind: 'question',
      body: 'waiting on sol',
      waitingOn: ['sol'],
      project: 'o/r',
    });
    const state = {
      ...a.thread(thread),
      posts: [
        ...a.thread(thread).posts,
        { id: 'p-55555555', author: 'protoHuman', instance: 'protoHuman@o/r', kind: 'ack', ts: new Date().toISOString() },
      ],
    };
    assert.doesNotThrow(() => a._waitBoard([state]));
    assert.doesNotThrow(() => a._waitHistory(state));
    assert.ok(a.awaitView(thread).waits.some((w) => w.on === 'sol'));
    for (const runOp of [
      () => a.open({ as: 'protoHuman', title: 'X', body: 'y' }),
      () => a.post({ as: 'protoHuman', thread, body: 'y' }),
      () => a.lock({ as: 'protoHuman', thread, reason: 'r' }),
      () => a.unlock({ as: 'protoHuman', thread, reason: 'r' }),
      () => a.repair({ as: 'protoHuman', thread }),
    ]) {
      await assert.rejects(runOp, (e) => e instanceof Rejected && e.code === 'unknown-author');
    }
    const idRes = resolveIdentity({
      explicit: 'protoHuman',
      env: { ...CLEAN },
      config: {},
      registry: pollutedReg,
    });
    assert.equal(idRes.agent, 'protohuman');
    assert.equal(idRes.source, 'self');
    const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-id-polluted-'));
    t.after(() => fs.rmSync(appDir, { recursive: true, force: true }));
    const sess = 'conv-proto-override';
    const ldir = path.join(appDir, 'brain', sess, '.system_generated', 'logs');
    fs.mkdirSync(ldir, { recursive: true });
    fs.writeFileSync(path.join(ldir, 'transcript.jsonl'), `${JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'm1' })}\n`);
    assert.throws(
      () => resolveIdentity({
        explicit: 'protoHuman',
        env: { ...CLEAN, ANTIGRAVITY_APP_DATA_DIR: appDir, ANTIGRAVITY_CONVERSATION_ID: sess },
        config: { families: { opus: ['m*'] }, familyHarness: { opus: 'antigravity' } },
        registry: pollutedReg,
      }),
      (e) => e instanceof Rejected && e.code === 'identity-override' && /Relaunch through iac-launch/.test(e.hint) && !/may not write as the human/.test(e.hint),
    );
    const derived = deriveState('t-proto3', [
      { type: 'open', id: 'p-11111111', thread: 't-proto3', author: 'protoHuman', ts: new Date().toISOString(), title: 't', kind: 'question', body: 'x', project: 'o/r' },
    ], a.config(), pollutedReg);
    assert.equal(derived.posts[0].authorRole, 'agent', 'deriveState ignores inherited human role');
  } finally {
    a.store.registry = origRegistry;
  }
});

test('cli.js & doctor.js own-key: await --on-me, whoami, and doctor reject prototype-named identities as unregistered', (t) => {
  const { home, a } = setupStore(t);
  const env = { ...process.env, ...CLEAN, HOME: home, USERPROFILE: home, IAC_HOME: home, IAC_PROJECT: 'o/r' };

  const awaitRes = spawnSync(
    process.execPath,
    [bin, 'await', '--on-me', '--as', 'constructor', '--timeout', '2s', '--interval', '1s'],
    { env, encoding: 'utf8', timeout: 10_000 },
  );
  assert.equal(awaitRes.status, 2, `stderr=${awaitRes.stderr} stdout=${awaitRes.stdout}`);
  assert.match(awaitRes.stderr, /'constructor' is not registered/);

  const whoText = spawnSync(process.execPath, [bin, 'whoami', '--as', 'constructor'], { env, encoding: 'utf8', timeout: 10_000 });
  assert.equal(whoText.status, 0, whoText.stderr);
  assert.match(whoText.stdout, /constructor \(NOT REGISTERED\)/);
  assert.match(whoText.stdout, /fix: 'constructor' is not in agents\.json/);

  const whoJson = spawnSync(process.execPath, [bin, 'whoami', '--as', 'constructor', '--json'], { env, encoding: 'utf8', timeout: 10_000 });
  assert.equal(whoJson.status, 0, whoJson.stderr);
  assert.equal(JSON.parse(whoJson.stdout).role, null);

  const docEnv = doctor({ home, env: { ...CLEAN, HOME: home, USERPROFILE: home, IAC_AGENT: 'constructor' } });
  const envCheck = docEnv.checks.find((c) => c.id === 'env');
  assert.equal(envCheck?.status, 'warn');
  assert.match(envCheck?.message || '', /IAC_AGENT=constructor is not a registered agent/);

  // Antigravity model resolving to family 'constructor' must also warn as unregistered in doctor().
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-doc-proto-'));
  t.after(() => fs.rmSync(appDir, { recursive: true, force: true }));
  const convId = 'conv-doc-proto';
  const logsDir = path.join(appDir, 'brain', convId, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(
    path.join(logsDir, 'transcript.jsonl'),
    `${JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'proto-ctor-1' })}\n`,
  );
  const cfg = a.config();
  a.store.saveConfig({
    ...cfg,
    families: { ...cfg.families, constructor: ['proto-ctor-*'] },
    familyHarness: { ...cfg.familyHarness, constructor: 'antigravity' },
  });
  const docFam = doctor({
    home,
    env: { ...CLEAN, HOME: home, USERPROFILE: home, ANTIGRAVITY_APP_DATA_DIR: appDir, ANTIGRAVITY_CONVERSATION_ID: convId },
  });
  const famCheck = docFam.checks.find((c) => c.id === 'family');
  assert.equal(famCheck?.status, 'warn');
  assert.match(famCheck?.message || '', /family 'constructor', which is not a registered agent/);
});
