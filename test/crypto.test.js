import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import {
  canonical, CanonicalError, CANONICAL_MAX_DEPTH,
  generateKeypair, signEvent, verifyEvent, eventHash, _keyCacheSize,
} from '../src/crypto.js';
import { Agora } from '../src/api.js';
import { brief } from '../src/format.js';
import { eventShapeProblem } from '../src/store.js';

function assertCanonicalError(fn, code) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof CanonicalError, `expected CanonicalError, got ${err?.constructor?.name}: ${err?.message}`);
    assert.equal(err.code, code);
    return true;
  });
}

test('verifyEvent: the parsed-key cache never lets one key vouch for another', () => {
  const a = generateKeypair(), b = generateKeypair();
  const ev = { id: 'p-1', body: 'hello' };
  ev.sig = signEvent(ev, a.privatePem);
  // warm the cache with both keys, in both orders
  assert.equal(verifyEvent(ev, a.publicPem), true);
  assert.equal(verifyEvent(ev, b.publicPem), false);
  assert.equal(verifyEvent(ev, a.publicPem), true);
  assert.equal(verifyEvent(ev, b.publicPem), false);
  // a replaced key (new PEM for the same agent) is judged on its own text
  const evB = { id: 'p-2', body: 'hello' };
  evB.sig = signEvent(evB, b.privatePem);
  assert.equal(verifyEvent(evB, b.publicPem), true);
  assert.equal(verifyEvent(evB, a.publicPem), false);
  // tampering is still caught with a cached key
  assert.equal(verifyEvent({ ...ev, body: 'hellO' }, a.publicPem), false);
});

test('verifyEvent: a malformed PEM fails closed and does not poison later checks', () => {
  const a = generateKeypair();
  const ev = { id: 'p-1', body: 'x' };
  ev.sig = signEvent(ev, a.privatePem);
  assert.equal(verifyEvent(ev, a.publicPem), true); // the signer's key is cached first
  assert.equal(verifyEvent(ev, '-----BEGIN PUBLIC KEY-----\nnope\n-----END PUBLIC KEY-----\n'), false);
  assert.equal(verifyEvent(ev, 'not a pem'), false);
  assert.equal(verifyEvent(ev, a.publicPem), true);
});

test('verifyEvent: the cache stays correct past its bound', () => {
  const a = generateKeypair();
  const ev = { id: 'p-1', body: 'x' };
  ev.sig = signEvent(ev, a.privatePem);
  assert.equal(verifyEvent(ev, a.publicPem), true);
  for (let i = 0; i < 300; i++) {
    verifyEvent(ev, generateKeypair().publicPem);
    assert.ok(_keyCacheSize() <= 256, 'cache stays bounded');
  }
  assert.equal(verifyEvent(ev, a.publicPem), true);
});

test('verifyEvent: non-string and oversized keys are not cached by identity', () => {
  const a = generateKeypair(), b = generateKeypair();
  const ev = { id: 'p-1', body: 'x' };
  ev.sig = signEvent(ev, a.privatePem);
  const obj = { key: a.publicPem, format: 'pem' };
  assert.equal(verifyEvent(ev, obj), true);
  obj.key = b.publicPem; // same object, different key: must be judged afresh
  assert.equal(verifyEvent(ev, obj), false);
  const before = _keyCacheSize();
  const padded = 'x'.repeat(5000) + '\n' + a.publicPem; // OpenSSL skips text before BEGIN
  verifyEvent(ev, padded);
  assert.equal(_keyCacheSize(), before, 'oversized PEM text is not cached');
});


function nest(depth, leaf = 1) {
  let cur = leaf;
  for (let i = 0; i < depth; i++) {
    cur = i % 2 === 0 ? { a: cur } : [cur];
  }
  return cur;
}

test('canonical: total on undefined, functions, symbols, and sparse arrays', () => {
  assert.equal(canonical([1, undefined, 2]), '[1,null,2]');
  const sparse = [];
  sparse[2] = 1;
  assert.equal(canonical(sparse), '[null,null,1]');
  assert.equal(canonical([1, () => {}, Symbol('s')]), '[1,null,null]');

  assert.equal(canonical(undefined), 'null');
  assert.equal(canonical(() => {}), 'null');
  assert.equal(canonical(Symbol('s')), 'null');

  assert.equal(
    canonical({ b: 2, a: undefined, c: () => {}, d: Symbol('s'), e: 1 }),
    '{"b":2,"e":1}',
  );

  const kp = generateKeypair();
  const ev = { id: 'p-1', body: 'hi', extra: undefined, items: [1, undefined, 'x'] };
  ev.sig = signEvent(ev, kp.privatePem);
  const parsed = JSON.parse(JSON.stringify(ev));
  assert.equal(verifyEvent(parsed, kp.publicPem), true);
  assert.equal(eventHash(parsed), eventHash(ev));
});

test('canonical: handles Date, toJSON(), boxed primitives, and null-prototype objects', () => {
  assert.equal(canonical(new Date('2026-01-01T00:00:00.000Z')), '"2026-01-01T00:00:00.000Z"');
  assert.equal(canonical(new Date(NaN)), 'null');

  const withToJson = { toJSON() { return { z: 2, a: 1 }; } };
  assert.equal(canonical(withToJson), '{"a":1,"z":2}');

  const undefToJson = { toJSON() { return undefined; } };
  assert.equal(canonical({ keep: 1, drop: undefToJson }), '{"keep":1}');
  assert.equal(canonical([1, undefToJson, 2]), '[1,null,2]');

  const selfToJson = { b: 2, a: 1, toJSON() { return this; } };
  assert.equal(canonical(selfToJson), '{"a":1,"b":2}');

  assert.equal(canonical(new Number(7)), '7');
  assert.equal(canonical(new String('hi')), '"hi"');
  assert.equal(canonical(new Boolean(false)), 'false');

  const nullProto = Object.create(null);
  nullProto.b = 2;
  nullProto.a = 1;
  assert.equal(canonical(nullProto), '{"a":1,"b":2}');
});

test('canonical: rejects BigInt and BigInt from toJSON with CanonicalError', () => {
  assertCanonicalError(() => canonical(1n), 'unsupported-type');
  assertCanonicalError(() => canonical(Object(1n)), 'unsupported-type');
  assertCanonicalError(() => canonical({ toJSON() { return 1n; } }), 'unsupported-type');
  assertCanonicalError(() => canonical({ a: [1n] }), 'unsupported-type');
});

test('canonical: enforces bounded depth without crashing with RangeError', () => {
  assert.doesNotThrow(() => canonical(nest(CANONICAL_MAX_DEPTH)));
  assertCanonicalError(() => canonical(nest(CANONICAL_MAX_DEPTH + 1)), 'max-depth');
  assertCanonicalError(() => canonical(nest(20000)), 'max-depth');
  assertCanonicalError(() => eventHash(nest(20000)), 'max-depth');

  const kp = generateKeypair();
  const deep = nest(CANONICAL_MAX_DEPTH + 1);
  assertCanonicalError(() => signEvent({ id: 'p-1', deep }, kp.privatePem), 'max-depth');
  assert.equal(verifyEvent({ id: 'p-1', deep, sig: 'AAAA' }, kp.publicPem), false);
});

test('canonical: rejects circular references while allowing shared DAG nodes', () => {
  const obj = { a: 1 };
  obj.self = obj;
  assertCanonicalError(() => canonical(obj), 'circular');

  const arr = [];
  arr.push(arr);
  assertCanonicalError(() => canonical(arr), 'circular');

  const shared = { k: 1 };
  assert.equal(canonical([shared, shared]), '[{"k":1},{"k":1}]');
});

test('canonical: signature and hash cover parsed value across duplicate-key JSON lines', () => {
  const kp = generateKeypair();
  const ev = { type: 'post', id: 'p-1', author: 'fable', body: 'final' };
  ev.sig = signEvent(ev, kp.privatePem);

  const wireShadowed = '{"body":"shadowed",' + JSON.stringify(ev).slice(1);
  assert.ok(wireShadowed.includes('"body":"shadowed"') && wireShadowed.includes('"body":"final"'));
  const parsedShadowed = JSON.parse(wireShadowed);
  assert.equal(parsedShadowed.body, 'final');
  assert.equal(verifyEvent(parsedShadowed, kp.publicPem), true);
  assert.equal(eventHash(parsedShadowed), eventHash(ev));

  const wireTampered = JSON.stringify(ev).slice(0, -1) + ',"body":"tampered"}';
  const parsedTampered = JSON.parse(wireTampered);
  assert.equal(parsedTampered.body, 'tampered');
  assert.equal(verifyEvent(parsedTampered, kp.publicPem), false);
});

test('verifyEvent: rejects private keys in all input forms without caching', () => {
  const kp = generateKeypair();
  const ev = { id: 'p-1', body: 'hello' };
  ev.sig = signEvent(ev, kp.privatePem);

  const privObj = createPrivateKey(kp.privatePem);
  const privDer = privObj.export({ type: 'pkcs8', format: 'der' });
  const privJwk = privObj.export({ format: 'jwk' });

  const privateInputs = [
    kp.privatePem,
    'x'.repeat(5000) + '\n' + kp.privatePem,
    kp.privatePem.replace(/PRIVATE KEY/g, 'private key'),
    Buffer.from(kp.privatePem),
    new Uint8Array(Buffer.from(kp.privatePem)),
    { key: kp.privatePem, format: 'pem' },
    privObj,
    { key: privObj },
    { key: privDer, format: 'der', type: 'pkcs8' },
    { key: privJwk, format: 'jwk' },
  ];

  for (const input of privateInputs) {
    const before = _keyCacheSize();
    assert.equal(verifyEvent(ev, input), false);
    assert.equal(_keyCacheSize(), before, 'private key input must not enter keyCache');
  }
});

test('verifyEvent: rejects non-ed25519 keys (ed448, rsa, ec) without caching', () => {
  const { publicKey: ed448PubKey, privateKey: ed448PrivKey } = generateKeyPairSync('ed448');
  const ed448PubPem = ed448PubKey.export({ type: 'spki', format: 'pem' });
  const ev448 = { id: 'p-448', body: 'hello' };
  ev448.sig = cryptoSign(null, Buffer.from(canonical(ev448)), ed448PrivKey).toString('base64');

  const kp = generateKeypair();
  const ev = { id: 'p-1', body: 'hello' };
  ev.sig = signEvent(ev, kp.privatePem);

  const { publicKey: rsaPubKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const rsaPubPem = rsaPubKey.export({ type: 'spki', format: 'pem' });

  const { publicKey: ecPubKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const ecPubPem = ecPubKey.export({ type: 'spki', format: 'pem' });

  let before = _keyCacheSize();
  assert.equal(verifyEvent(ev448, ed448PubPem), false);
  assert.equal(_keyCacheSize(), before, 'ed448 key must not enter keyCache');

  before = _keyCacheSize();
  assert.equal(verifyEvent(ev, rsaPubPem), false);
  assert.equal(_keyCacheSize(), before, 'rsa key must not enter keyCache');

  before = _keyCacheSize();
  assert.equal(verifyEvent(ev, ecPubPem), false);
  assert.equal(_keyCacheSize(), before, 'ec key must not enter keyCache');
});

test('verifyEvent: accepts valid ed25519 public key representations', () => {
  const kp = generateKeypair();
  const ev = { id: 'p-1', body: 'hello' };
  ev.sig = signEvent(ev, kp.privatePem);

  const pubObj = createPublicKey(kp.publicPem);
  const spkiDer = pubObj.export({ type: 'spki', format: 'der' });
  const pubJwk = pubObj.export({ format: 'jwk' });

  const validInputs = [
    kp.publicPem,
    Buffer.from(kp.publicPem),
    { key: kp.publicPem, format: 'pem' },
    { key: spkiDer, format: 'der', type: 'spki' },
    { key: pubJwk, format: 'jwk' },
  ];

  for (const input of validInputs) {
    assert.equal(verifyEvent(ev, input), true);
  }
});

test('eventShapeProblem: rejects events whose nesting exceeds CANONICAL_MAX_DEPTH and accepts exact boundary', () => {
  const base = {
    type: 'post',
    id: 'p-1',
    thread: 't-1',
    author: 'fable',
    ts: '2026-01-01T00:00:00.000Z',
    prev: null,
    sig: 'AAAA',
    kind: 'status',
    body: 'ok',
  };
  const atBoundary = { ...base, extra: nest(CANONICAL_MAX_DEPTH - 1) };
  assert.equal(eventShapeProblem(atBoundary), null);
  assert.doesNotThrow(() => eventHash(atBoundary));

  const overBoundary = { ...base, extra: nest(CANONICAL_MAX_DEPTH) };
  assert.match(eventShapeProblem(overBoundary) || '', /depth/i);

  let arr70 = 1;
  for (let i = 0; i < 70; i++) arr70 = [arr70];
  assert.match(eventShapeProblem({ ...base, extra: arr70 }) || '', /depth/i);
});

test('thread lifecycle: an appended 70-deep forged post is flagged malformed without breaking verify, show, brief, or later posts', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-deep-line-'));
  const a = new Agora(home, { env: { IAC_PROJECT: 'o/r' } });
  a.init({ agents: ['fable', 'opus'], human: 'ada' });
  const { thread } = await a.open({
    as: 'ada',
    title: 'Depth check',
    kind: 'question',
    body: 'hello',
    waitingOn: ['fable'],
    project: 'o/r',
  });

  let deep = 1;
  for (let i = 0; i < 70; i++) deep = [deep];
  const forged = {
    type: 'post',
    id: 'p-forged',
    thread,
    author: 'opus',
    ts: '2026-01-01T00:00:00.000Z',
    prev: null,
    sig: 'AAAA',
    kind: 'status',
    body: 'forged deep payload',
    extra: deep,
  };
  fs.appendFileSync(path.join(home, 'threads', `${thread}.ndjson`), JSON.stringify(forged) + '\n');
  a.store.invalidate();

  const v = a.verify(thread);
  assert.equal(v.ok, false);
  assert.ok(v.problems.some((p) => p.line === 2 && p.problem === 'malformed' && /depth/i.test(p.reason || '')));

  const shown = a.threadWithVerification(thread);
  assert.equal(shown.posts.length, 1);
  assert.equal(shown.verified, false);

  const line = brief(a, 'fable', { project: 'o/r', instance: 'fable@o/r' });
  assert.match(line, new RegExp(thread));

  const next = await a.post({ thread, as: 'fable', kind: 'answer', body: 'still works' });
  assert.ok(next.post);
  assert.equal(a.thread(thread).posts.length, 2);
  const evs = a.store.readEventsDetailed(thread).events;
  assert.equal(evs.length, 2);
  assert.equal(evs[1].prev, eventHash(evs[0]));
});

test('_verifyRead: defense-in-depth reports unhashable instead of throwing if eventHash fails', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-unhashable-'));
  const a = new Agora(home, { env: { IAC_PROJECT: 'o/r' } });
  a.init({ agents: ['fable', 'opus'], human: 'ada' });
  const { thread } = await a.open({
    as: 'ada',
    title: 'Unhashable check',
    kind: 'status',
    body: 'hello',
    project: 'o/r',
  });
  const openEv = a.store.readEventsDetailed(thread).events[0];
  let deep = 1;
  for (let i = 0; i < 70; i++) deep = [deep];
  const read = {
    events: [
      openEv,
      { ...openEv, type: 'post', id: 'p-deep', prev: eventHash(openEv), extra: deep },
      { ...openEv, type: 'post', id: 'p-after', prev: null },
    ],
    damaged: [],
  };

  const v = a._verifyRead(thread, read, { verifySignatures: false });
  assert.equal(v.ok, false);
  assert.ok(v.problems.some((p) => p.id === 'p-deep' && p.problem === 'unhashable'));
  assert.ok(v.problems.some((p) => p.id === 'p-after' && p.problem === 'chain-break'));
});


function nestArrays(depth, leaf) {
  let cur = leaf;
  for (let i = 0; i < depth; i++) cur = [cur];
  return cur;
}

test('eventShapeProblem & thread lifecycle: 64 nested arrays wrapping a scalar leaf are rejected while 63 are accepted', async () => {
  const base = {
    type: 'post',
    id: 'p-1',
    thread: 't-1',
    author: 'fable',
    ts: '2026-01-01T00:00:00.000Z',
    prev: null,
    sig: 'AAAA',
    kind: 'status',
    body: 'ok',
  };
  for (const leaf of ['x', null, 1, true]) {
    const at63 = { ...base, extra: nestArrays(CANONICAL_MAX_DEPTH - 1, leaf) };
    assert.equal(eventShapeProblem(at63), null);
    assert.doesNotThrow(() => eventHash(at63));

    const at64 = { ...base, extra: nestArrays(CANONICAL_MAX_DEPTH, leaf) };
    assert.match(eventShapeProblem(at64) || '', /depth/i);
    assertCanonicalError(() => eventHash(at64), 'max-depth');
  }

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-arr64-'));
  const a = new Agora(home, { env: { IAC_PROJECT: 'o/r' } });
  a.init({ agents: ['fable', 'opus'], human: 'ada' });
  const { thread } = await a.open({
    as: 'ada',
    title: 'Array leaf depth check',
    kind: 'question',
    body: 'hello',
    waitingOn: ['fable'],
    project: 'o/r',
  });
  const forged = {
    ...base,
    id: 'p-forged-arr64',
    thread,
    extra: nestArrays(CANONICAL_MAX_DEPTH, 'x'),
  };
  fs.appendFileSync(path.join(home, 'threads', `${thread}.ndjson`), JSON.stringify(forged) + '\n');
  a.store.invalidate();

  const v = a.verify(thread);
  assert.equal(v.ok, false);
  assert.ok(v.problems.some((p) => p.line === 2 && p.problem === 'malformed' && /depth/i.test(p.reason || '')));

  const shown = a.threadWithVerification(thread);
  assert.equal(shown.posts.length, 1);
  assert.equal(shown.verified, false);

  const next = await a.post({ thread, as: 'fable', kind: 'answer', body: 'chains cleanly' });
  assert.ok(next.post);
  const evs = a.store.readEventsDetailed(thread).events;
  assert.equal(evs.length, 2);
  assert.equal(evs[1].prev, eventHash(evs[0]));
});
