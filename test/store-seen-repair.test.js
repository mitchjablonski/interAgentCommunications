import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Agora } from '../src/api.js';
import { Store } from '../src/store.js';

function freshBoard(t, { startMs } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-store-sr-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  let clock = startMs ?? Date.now();
  const a = new Agora(home, {
    now: () => clock,
    env: { IAC_PROJECT: 'o/r' },
    autoSweep: false,
  });
  a.init({ human: 'ada', agents: ['opus', 'sol'] });
  const advance = (ms) => { clock += ms; };
  return { home, a, advance, getClock: () => clock };
}

function shaSeenFilename(subject) {
  return `instance-${crypto.createHash('sha256').update(subject).digest('hex')}.json`;
}

function legacySeenFilename(subject) {
  return `instance-${Buffer.from(subject).toString('base64url')}.json`;
}

test('seen A5: case-variant subjects map to distinct sha256 filenames and long subjects never hit ENAMETOOLONG', (t) => {
  const { home, a } = freshBoard(t);
  const s1 = 'opus@repG';
  const s2 = 'opus@repa';

  a.store.saveSeen(s1, { 't-111111': '2026-01-01T00:00:00.000Z' });
  a.store.saveSeen(s2, { 't-222222': '2026-01-02T00:00:00.000Z' });

  const files = fs.readdirSync(a.store.seenDir).sort();
  assert.equal(files.length, 2);
  assert.equal(new Set(files.map((f) => f.toLowerCase())).size, 2, 'filenames differ even case-insensitively');
  for (const f of files) assert.match(f, /^instance-[0-9a-f]{64}\.json$/);
  assert.ok(files.includes(shaSeenFilename(s1)));
  assert.ok(files.includes(shaSeenFilename(s2)));

  // Separate Store reads the distinct hashed files back accurately
  const freshStore = new Store(home);
  assert.deepEqual(freshStore.seen(s1), { 't-111111': '2026-01-01T00:00:00.000Z' });
  assert.deepEqual(freshStore.seen(s2), { 't-222222': '2026-01-02T00:00:00.000Z' });
  assert.deepEqual(freshStore.seenStrict(s1), { 't-111111': '2026-01-01T00:00:00.000Z' });

  // Plain lowercase agent uses <agent>.json; reserved Windows device name still hashes
  a.store.saveSeen('opus', { 't-aaaaaa': '2026-01-03T00:00:00.000Z' });
  assert.ok(fs.existsSync(path.join(a.store.seenDir, 'opus.json')));
  a.store.saveSeen('con', { 't-bbbbbb': '2026-01-04T00:00:00.000Z' });
  assert.equal(fs.existsSync(path.join(a.store.seenDir, 'con.json')), false);
  assert.ok(fs.existsSync(path.join(a.store.seenDir, shaSeenFilename('con'))));
  assert.deepEqual(new Store(home).seen('con'), { 't-bbbbbb': '2026-01-04T00:00:00.000Z' });

  // Very long subject (200 and 300 chars) works cleanly without ENAMETOOLONG
  for (const len of [200, 300]) {
    const longSubj = `opus@${'x'.repeat(len)}`;
    const mark = { [`t-${len.toString(16).padStart(6, '0')}`]: '2026-01-05T00:00:00.000Z' };
    a.store.saveSeen(longSubj, mark);
    const fname = shaSeenFilename(longSubj);
    assert.equal(fname.length, 78);
    assert.ok(fs.existsSync(path.join(a.store.seenDir, fname)));
    assert.deepEqual(new Store(home).seen(longSubj), mark);
    assert.deepEqual(new Store(home).seenStrict(longSubj), mark);
  }
});

test('seen A5: migration read honors legacy base64url files, migrates on save, and never regresses on corrupt primary', async (t) => {
  const { home, a, advance } = freshBoard(t, { startMs: 1_770_000_000_000 });
  const subj = 'opus@repG';

  const { thread: t1 } = await a.open({ as: 'sol', title: 'first', kind: 'question', body: 'ping @opus' });
  advance(1000);
  const { thread: t2 } = await a.open({ as: 'sol', title: 'second', kind: 'question', body: 'ping @opus' });
  advance(1000);

  // Simulate an existing store holding a legacy base64url seen file from before the hash switch
  const legPath = path.join(a.store.seenDir, legacySeenFilename(subj));
  const t1Mark = new Date(1_770_000_000_500).toISOString();
  fs.writeFileSync(legPath, JSON.stringify({ [t1]: t1Mark }, null, 2) + '\n');

  const reader = new Store(home);
  assert.deepEqual(reader.seen(subj), { [t1]: t1Mark });
  assert.deepEqual(reader.seenStrict(subj), { [t1]: t1Mark });

  // Returning a copy must isolate cache entries from caller mutations
  const got = reader.seen(subj);
  got['t-tamper'] = 'bad';
  assert.deepEqual(reader.seen(subj), { [t1]: t1Mark });

  // inbox --mark-read preserves legacy t1 mark while writing t2 into the new sha256 file
  const items = a.inbox({ as: 'opus', instance: subj, markRead: true });
  assert.deepEqual(items.map((i) => i.thread), [t2]);
  const primaryPath = path.join(a.store.seenDir, shaSeenFilename(subj));
  assert.ok(fs.existsSync(primaryPath), 'new hashed seen file created on save');
  const saved = JSON.parse(fs.readFileSync(primaryPath, 'utf8'));
  assert.equal(saved[t1], t1Mark, 'legacy mark carried forward');
  assert.ok(saved[t2], 'newly marked thread added');

  // Cache coherence on the same Store after seen() followed by saveSeen()
  assert.equal(a.store.seen(subj)[t1], t1Mark);
  assert.ok(a.store.seen(subj)[t2]);
  a.store.saveSeen(subj, { ...a.store.seen(subj), 't-deadbeef': '2026-02-02T03:00:00.000Z' });
  assert.equal(a.store.seen(subj)['t-deadbeef'], '2026-02-02T03:00:00.000Z');

  // Once primary exists on disk, a corrupt primary must NOT fall back to legacy in seen() and must throw in seenStrict()
  fs.writeFileSync(primaryPath, '{corrupt');
  const freshReader = new Store(home);
  freshReader.invalidate();
  assert.deepEqual(freshReader.seen(subj), {});
  assert.throws(() => freshReader.seenStrict(subj), /not valid JSON/);

  // EACCES on existing primary must NOT fall back to legacy in seen() and must throw in seenStrict()
  const origReadPrimary = fs.readFileSync;
  fs.readFileSync = (p, ...rest) => {
    if (String(p) === primaryPath) {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    }
    return origReadPrimary.call(fs, p, ...rest);
  };
  try {
    freshReader.invalidate();
    assert.deepEqual(freshReader.seen(subj), {});
    assert.throws(() => freshReader.seenStrict(subj), /permission denied/);
  } finally {
    fs.readFileSync = origReadPrimary;
  }

  // Non-object primary JSON is treated as an error by _readSeenLenient (neither returned nor falling back to legacy)
  for (const badPrimary of ['["array-not-object"]', 'null', '42', '"scalar"']) {
    fs.writeFileSync(primaryPath, badPrimary);
    freshReader.invalidate();
    assert.deepEqual(freshReader.seen(subj), {});
    assert.throws(() => freshReader.seenStrict(subj), /does not hold a JSON object/);
  }

  // Long subject whose legacy base64url name would exceed NAME_MAX cleanly returns {} without throwing ENAMETOOLONG
  const hugeSubj = 'opus@' + 'z'.repeat(260);
  assert.deepEqual(freshReader.seen(hugeSubj), {});
  assert.deepEqual(freshReader.seenStrict(hugeSubj), {});
});

test('inbox A6: transient read errors, corrupt JSON, or non-object seen files skip --mark-read write and preserve existing marks', async (t) => {
  const { home, a, advance } = freshBoard(t, { startMs: 1_770_100_000_000 });
  const warnings = [];
  a.store._warn = (m) => warnings.push(m);

  const { thread: t1 } = await a.open({ as: 'opus', title: 'already read', kind: 'question', body: 'hi @sol' });
  advance(1000);
  a.inbox({ as: 'sol', markRead: true });
  assert.equal(warnings.length, 0, 'clean ENOENT produces no warning');

  advance(1000);
  const { thread: t2 } = await a.open({ as: 'opus', title: 'unread', kind: 'question', body: 'hi @sol' });
  advance(1000);

  const solSeenPath = path.join(a.store.seenDir, 'sol.json');
  const beforeBytes = fs.readFileSync(solSeenPath);

  // 1. Transient EACCES on readFileSync for sol.json
  const origRead = fs.readFileSync;
  fs.readFileSync = (p, ...rest) => {
    if (String(p) === solSeenPath) {
      throw Object.assign(new Error('transient access denied'), { code: 'EACCES' });
    }
    return origRead.call(fs, p, ...rest);
  };
  try {
    const res = a.inbox({ as: 'sol', markRead: true });
    assert.ok(res.some((it) => it.thread === t2));
  } finally {
    fs.readFileSync = origRead;
  }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /skipping --mark-read/);
  assert.deepEqual(fs.readFileSync(solSeenPath), beforeBytes, 'existing seen bytes preserved untouched');

  // Once the fault clears, t1 is still marked read and only t2 is unread
  const afterRecovery = a.inbox({ as: 'sol' });
  assert.deepEqual(afterRecovery.map((it) => it.thread), [t2]);

  // 2. Corrupt JSON and non-object JSON also warn and skip overwriting
  for (const badText of ['{not-valid-json', '["array-not-object"]']) {
    warnings.length = 0;
    fs.writeFileSync(solSeenPath, badText);
    a.store.invalidate();
    const plain = a.inbox({ as: 'sol' });
    assert.deepEqual(plain.map((it) => it.thread).sort(), [t1, t2].sort());
    assert.equal(warnings.length, 0, 'plain inbox emits no mark-read warning');
    assert.equal(fs.readFileSync(solSeenPath, 'utf8'), badText);
    a.inbox({ as: 'sol', markRead: true });
    assert.equal(warnings.length, 1, `warning emitted for ${badText}`);
    assert.match(warnings[0], /skipping --mark-read/);
    assert.equal(fs.readFileSync(solSeenPath, 'utf8'), badText, 'corrupt file left intact for inspection');
  }

  // 3. Corrupt legacy base64url file (when primary sha256 file does not yet exist) must warn, skip write, and not create primary
  warnings.length = 0;
  const subj = 'opus@repG';
  const legPath = path.join(a.store.seenDir, legacySeenFilename(subj));
  const shaPath = path.join(a.store.seenDir, shaSeenFilename(subj));
  fs.writeFileSync(legPath, '{corrupt-legacy');
  a.inbox({ as: 'opus', instance: subj, markRead: true });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /skipping --mark-read/);
  assert.equal(fs.existsSync(shaPath), false, 'does not write new hashed file that would shadow unreadable legacy');
  assert.equal(fs.readFileSync(legPath, 'utf8'), '{corrupt-legacy');

  // Sanity: clean new store instance also handles empty seen file list
  assert.ok(fs.existsSync(path.join(home, 'config.json')));
});

test('repair A7b: repeated repairs write numbered .damaged.<n> sidecars, preserve aborted EEXIST guard, and sweep respects numbered evidence', async (t) => {
  const { home, a, advance } = freshBoard(t, { startMs: 1_770_200_000_000 });
  const { thread } = await a.open({ as: 'ada', title: 'repair sequence', kind: 'status', body: 'initial' });
  const threadPath = a.store.threadPath(thread);

  // First damage & repair -> <id>.damaged
  const bad1 = Buffer.from('{"torn":1\n');
  fs.appendFileSync(threadPath, bad1);
  advance(1000);
  const r1 = await a.repair({ as: 'ada', thread });
  assert.equal(r1.repaired, true);
  assert.equal(path.basename(r1.damagedPath), `${thread}.damaged`);
  assert.deepEqual(fs.readFileSync(path.join(a.store.threadsDir, `${thread}.damaged`)), bad1);
  assert.equal(a.verify(thread).ok, true);

  // Second damage & repair -> <id>.damaged.2
  const bad2 = Buffer.from('not-json-second-incident\n');
  fs.appendFileSync(threadPath, bad2);
  advance(1000);
  const r2 = await a.repair({ as: 'ada', thread });
  assert.equal(r2.repaired, true);
  assert.equal(path.basename(r2.damagedPath), `${thread}.damaged.2`);
  assert.deepEqual(fs.readFileSync(path.join(a.store.threadsDir, `${thread}.damaged`)), bad1, 'first quarantine preserved');
  assert.deepEqual(fs.readFileSync(path.join(a.store.threadsDir, `${thread}.damaged.2`)), bad2, 'second quarantine isolated');
  assert.equal(a.verify(thread).ok, true);

  // Third damage & repair -> <id>.damaged.3
  const bad3 = Buffer.from('{"torn":3\n');
  fs.appendFileSync(threadPath, bad3);
  advance(1000);
  const r3 = await a.repair({ as: 'ada', thread });
  assert.equal(r3.repaired, true);
  assert.equal(path.basename(r3.damagedPath), `${thread}.damaged.3`);
  assert.deepEqual(fs.readFileSync(path.join(a.store.threadsDir, `${thread}.damaged`)), bad1);
  assert.deepEqual(fs.readFileSync(path.join(a.store.threadsDir, `${thread}.damaged.2`)), bad2);
  assert.deepEqual(fs.readFileSync(path.join(a.store.threadsDir, `${thread}.damaged.3`)), bad3);
  assert.equal(a.verify(thread).ok, true);

  const repairEvents = a.store.readEventsDetailed(thread).events.filter((e) => e.type === 'repair');
  assert.deepEqual(repairEvents.map((e) => e.quarantine), [
    `${thread}.damaged`,
    `${thread}.damaged.2`,
    `${thread}.damaged.3`,
  ]);

  // Pre-existing unaccounted <id>.damaged.4 (simulating an aborted 4th repair or racing peer) still refuses overwrite with EEXIST
  const orphanSidecar = path.join(a.store.threadsDir, `${thread}.damaged.4`);
  const peerBytes = Buffer.from('aborted partial quarantine\n');
  fs.writeFileSync(orphanSidecar, peerBytes);
  const bad4 = Buffer.from('{"torn":4\n');
  fs.appendFileSync(threadPath, bad4);
  const rawBeforeRefusal = fs.readFileSync(threadPath);
  await assert.rejects(
    a.repair({ as: 'ada', thread }),
    (e) => e?.code === 'EEXIST' &&
      /^unaccounted quarantine file already exists at /.test(e.message) &&
      e.message.includes(orphanSidecar) &&
      e.message.includes('inspect it, move it aside if safe, and rerun iac repair') &&
      /repair recovery paths:/.test(e.message),
  );
  assert.deepEqual(fs.readFileSync(orphanSidecar), peerBytes, 'unaccounted sidecar untouched');
  assert.deepEqual(fs.readFileSync(threadPath), rawBeforeRefusal, 'thread untouched when EEXIST blocks repair');

  // Remove orphan and complete 4th repair cleanly so thread verifies before expiry sweep check
  fs.rmSync(orphanSidecar);
  advance(1000);
  const r4 = await a.repair({ as: 'ada', thread });
  assert.equal(path.basename(r4.damagedPath), `${thread}.damaged.4`);
  assert.equal(a.verify(thread).ok, true);

  // Store.evidenceIds recognizes numbered .damaged.<n> sidecars and ignores invalid suffixes
  const ev = Store.evidenceIds([
    't-aaaa11.damaged',
    't-bbbb22.damaged.2',
    't-cccc33.damaged.10',
    't-dddd44.damaged.0',
    't-eeee55.damaged.foo',
    't-ffff66.damaged.-1',
  ]);
  assert.deepEqual([...ev].sort(), ['t-aaaa11', 't-bbbb22', 't-cccc33']);

  // Sweep keeps an expired closed thread whose only recovery artifact is a numbered <id>.damaged.2 sidecar
  const oldClock = new Agora(home, { now: () => 1_770_300_000_000, env: { IAC_PROJECT: 'o/r' }, autoSweep: false });
  const { thread: expThread } = await oldClock.open({ as: 'ada', title: 'expired evidence', kind: 'status', body: 'done' });
  await oldClock.post({ as: 'ada', thread: expThread, kind: 'resolution', body: 'close it' });
  fs.writeFileSync(path.join(oldClock.store.threadsDir, `${expThread}.damaged.2`), 'numbered sidecar\n');
  const futureAgora = new Agora(home, { now: () => 1_780_000_000_000, env: { IAC_PROJECT: 'o/r' }, autoSweep: false });
  futureAgora.sweep();
  assert.ok(futureAgora.store.threadIds().includes(expThread), 'expired thread with .damaged.2 sidecar stays in threads/');
});
