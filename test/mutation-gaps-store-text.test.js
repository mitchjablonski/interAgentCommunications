import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CANONICAL_MAX_DEPTH } from '../src/crypto.js';
import { oneLine } from '../src/text.js';
import {
  Store, NAME_RE, THREAD_FILE_MAX_FLOOR, LOCK_STALE_MS, eventShapeProblem,
} from '../src/store.js';

function baseEvent(extra = {}) {
  return {
    type: 'post', id: 'p-11111111', thread: 't-11111111', author: 'opus',
    ts: '2026-01-01T00:00:00.000Z', kind: 'status', body: 'hi', prev: null, sig: 'sig',
    ...extra,
  };
}

// --- src/text.js gap (T4) ---

test('T4: oneLine keeps exact max code points including surrogate pairs without truncation', () => {
  const s = 'a'.repeat(4) + '😀'; // 5 code points, 6 UTF-16 code units
  assert.equal(oneLine(s, 5), s);
  assert.equal(oneLine(s + 'b', 5), 'a'.repeat(4) + '…');
});

// --- src/store.js gaps (S4, S5, S8, S10, S11, S12, S14, S15, S16) ---

test('S4: eventShapeProblem accepts nesting at exact CANONICAL_MAX_DEPTH and rejects +1', () => {
  const nest = (depth, leaf = 1) => {
    let v = leaf;
    for (let i = 0; i < depth; i++) v = { a: v };
    return v;
  };
  assert.equal(eventShapeProblem(baseEvent({ extra: nest(CANONICAL_MAX_DEPTH - 1) })), null);
  assert.ok(eventShapeProblem(baseEvent({ extra: nest(CANONICAL_MAX_DEPTH) }))?.includes('nesting exceeds'));
});

test('S5: eventShapeProblem accepts an empty array at exact CANONICAL_MAX_DEPTH', () => {
  let v = [];
  for (let i = 0; i < CANONICAL_MAX_DEPTH - 1; i++) v = [v];
  assert.equal(eventShapeProblem(baseEvent({ extra: v })), null);
});

test('S8: Store.threadPath rejects traversal and malformed thread ids', () => {
  const st = new Store('/tmp/unused-iac-store');
  for (const bad of ['../t-11111111', 't-123', 'not-a-thread', 123, null]) {
    assert.throws(() => st.threadPath(bad), /bad thread id/);
  }
});

test('S10: NAME_RE accepts 32-char name and rejects 33-char name', () => {
  assert.equal(NAME_RE.test('a'.repeat(32)), true);
  assert.equal(NAME_RE.test('a'.repeat(33)), false);
});

test('S11: THREAD_FILE_MAX_FLOOR is 1 MiB', () => {
  assert.equal(THREAD_FILE_MAX_FLOOR, 1024 * 1024);
});

test('S12: LOCK_STALE_MS is 30 seconds', () => {
  assert.equal(LOCK_STALE_MS, 30_000);
});

test('S14: eventShapeProblem rejects non-string required fields', () => {
  for (const field of ['id', 'thread', 'author', 'sig']) {
    const r = eventShapeProblem(baseEvent({ [field]: 123 }));
    assert.ok(r && r.includes(`missing or non-string ${field}`), `${field}: ${r}`);
  }
});

test('S15: eventShapeProblem rejects non-string entries in mentions and waitingOn', () => {
  for (const field of ['mentions', 'waitingOn']) {
    const r = eventShapeProblem(baseEvent({ [field]: ['opus', 123] }));
    assert.ok(r && r.includes(`${field} is not a list of strings`), `${field}: ${r}`);
  }
});

test('S16: Store.privateKey names iac init and iac add-agent when key is missing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-mg-st-'));
  try {
    const st = new Store(dir);
    assert.throws(() => st.privateKey('ghost'), (e) =>
      e.message.includes('iac init') && e.message.includes('iac add-agent ghost'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
