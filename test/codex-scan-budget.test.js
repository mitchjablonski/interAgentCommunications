// scanCodexModel on pathological rollouts: newline floods, tiny-record floods, chunk boundaries.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scanCodexModel, MAX_SCAN_RECORDS, SCAN_DEADLINE_MS } from '../src/codex-hook.js';

const CHUNK = 64 * 1024;
const ctx = (model = 'gpt-6-sol') => JSON.stringify({ type: 'turn_context', payload: { model } });
function rollout(t, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-scan-budget-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'rollout.jsonl'); fs.writeFileSync(file, content); return file;
}
const nl = (n) => Buffer.alloc(n, 10);

test('scan: a flood of bare newlines is stepped over quickly and changes no answer', (t) => {
  const file = rollout(t, Buffer.concat([Buffer.from(ctx() + '\n'), nl(16 * 1024 * 1024)]));
  const started = Date.now();
  assert.deepEqual(scanCodexModel(file), { model: 'gpt-6-sol', problem: null });
  assert.ok(Date.now() - started < SCAN_DEADLINE_MS, `took ${Date.now() - started}ms`);
  assert.deepEqual(scanCodexModel(rollout(t, nl(4 * 1024 * 1024))), { model: null, problem: null }, 'only newlines: no context yet');
});

test('scan: newline runs at chunk boundaries keep record edges exact', (t) => {
  for (const run of [CHUNK - 1, CHUNK, CHUNK + 1, 2 * CHUNK + 3]) {
    // a context whose end straddles a chunk boundary, followed by a run of newlines
    for (const pad of [0, 1, CHUNK - 10, CHUNK - ctx().length]) {
      const head = Buffer.from('x'.repeat(Math.max(0, pad)) + '\n' + ctx() + '\n');
      assert.deepEqual(scanCodexModel(rollout(t, Buffer.concat([head, nl(run)]))), { model: 'gpt-6-sol', problem: null }, `run ${run} pad ${pad}`);
    }
    // the newest context wins over an older one across the run
    const two = Buffer.concat([Buffer.from(ctx('gpt-5.5-codex') + '\n'), nl(run), Buffer.from(ctx() + '\n'), nl(run)]);
    assert.deepEqual(scanCodexModel(rollout(t, two)), { model: 'gpt-6-sol', problem: null }, `newest after run ${run}`);
    // an in-flight final segment after the run is still skipped
    const flight = Buffer.concat([Buffer.from(ctx() + '\n'), nl(run), Buffer.from('{"type":"turn_con')]);
    assert.deepEqual(scanCodexModel(rollout(t, flight)), { model: 'gpt-6-sol', problem: null }, `in flight after run ${run}`);
    // an invalid newest record still fails closed across the run
    const bad = Buffer.concat([Buffer.from(ctx() + '\n' + ctx('bad model!') + '\n'), nl(run)]);
    assert.deepEqual(scanCodexModel(rollout(t, bad)), { model: null, problem: 'invalid-record' }, `invalid after run ${run}`);
  }
});

test('scan: an oversized context record followed by a newline run is still read', (t) => {
  const big = JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6-sol', pad: 'y'.repeat(300 * 1024) } });
  for (const run of [1, CHUNK + 1, 3 * CHUNK]) {
    assert.deepEqual(scanCodexModel(rollout(t, Buffer.concat([Buffer.from(big + '\n'), nl(run)]))), { model: 'gpt-6-sol', problem: null }, `run ${run}`);
  }
});

test('scan: an older context does not shadow a newer oversized one ending on a chunk edge', (t) => {
  // the newer context, newline included, fills exactly five chunks: the skip must not run while it is oversized
  const head = JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6-sol', pad: '' } });
  const big = head.replace('"pad":""', `"pad":"${'z'.repeat(5 * CHUNK - head.length - 1)}"`);
  assert.equal(big.length + 1, 5 * CHUNK);
  assert.deepEqual(scanCodexModel(rollout(t, ctx('gpt-5.5-codex') + '\n' + big + '\n')), { model: 'gpt-6-sol', problem: null });
});

test('scan: oversized records are timed per record, so a few of them cannot outrun the deadline', (t) => {
  const filler = JSON.stringify({ type: 'event', a: Array(60_000).fill({ '': 1 }) });
  const file = rollout(t, ctx() + '\n' + (filler + '\n').repeat(4));
  let clock = 0; const now = () => (clock += 1000);
  assert.deepEqual(scanCodexModel(file, { deadlineMs: 2500, maxRecords: Infinity, now }), { model: null, problem: 'scan-cap' });
  assert.deepEqual(scanCodexModel(file, { deadlineMs: 1e12, maxRecords: Infinity, now: () => 0 }), { model: 'gpt-6-sol', problem: null });
});

test('scan: the deadline stays in force while one giant record is classified', (t) => {
  // one 2 MiB structure-heavy line: the chunk loop reads it (about 32 clock reads), then largeRecordModel
  // re-reads it to classify it, and the deadline must be able to end that pass too
  const giant = JSON.stringify({ type: 'event', a: Array(300_000).fill({ '': 1 }) });
  const file = rollout(t, ctx() + '\n' + giant + '\n');
  let clock = 0; const now = () => ++clock;
  assert.deepEqual(scanCodexModel(file, { deadlineMs: 45, maxRecords: Infinity, now }), { model: null, problem: 'scan-cap' });
  assert.ok(clock < 60, `stopped mid-record after ${clock} clock reads`);
  assert.deepEqual(scanCodexModel(file, { deadlineMs: 1e12, maxRecords: Infinity, now: () => 0 }), { model: 'gpt-6-sol', problem: null });
});

test('scan: a flood of tiny records stops at the record budget with scan-cap', (t) => {
  const file = rollout(t, ctx() + '\n' + '{}\n'.repeat(10));
  // ten tiny records sit above the context: a budget of ten is spent on them, eleven reaches it
  assert.deepEqual(scanCodexModel(file, { maxRecords: 10 }), { model: null, problem: 'scan-cap' });
  assert.deepEqual(scanCodexModel(file, { maxRecords: 11 }), { model: 'gpt-6-sol', problem: null }, 'within budget: found');
  // whitespace-only records count too; bare newlines do not
  const ws = rollout(t, Buffer.concat([Buffer.from(ctx() + '\n' + ' \n'.repeat(10)), nl(1000)]));
  assert.deepEqual(scanCodexModel(ws, { maxRecords: 5 }), { model: null, problem: 'scan-cap' });
  assert.deepEqual(scanCodexModel(ws, { maxRecords: 11 }), { model: 'gpt-6-sol', problem: null });
  // the default budget ends a real flood well inside the hook timeout
  const flood = rollout(t, ctx() + '\n' + '{}\n'.repeat(MAX_SCAN_RECORDS + 10));
  const started = Date.now();
  assert.deepEqual(scanCodexModel(flood), { model: null, problem: 'scan-cap' });
  assert.ok(Date.now() - started < SCAN_DEADLINE_MS + 2000, `took ${Date.now() - started}ms`);
});

test('scan: the time budget also ends a scan with scan-cap', (t) => {
  // 150 KB of tiny records: three chunks, so the per-chunk deadline is consulted before the context is reached
  const file = rollout(t, ctx() + '\n' + '{}\n'.repeat(50_000));
  let clock = 0; const now = () => (clock += 1000);
  assert.deepEqual(scanCodexModel(file, { deadlineMs: 1500, maxRecords: Infinity, now }), { model: null, problem: 'scan-cap' });
  // the default (real, monotonic) clock is consulted too: a zero budget is spent within the first chunks
  assert.deepEqual(scanCodexModel(file, { deadlineMs: 0, maxRecords: Infinity }), { model: null, problem: 'scan-cap' });
  assert.deepEqual(scanCodexModel(file, { deadlineMs: 1e12, maxRecords: Infinity, now: () => 0 }), { model: 'gpt-6-sol', problem: null });
});
