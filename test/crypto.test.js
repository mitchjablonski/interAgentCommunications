import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeypair, signEvent, verifyEvent, _keyCacheSize } from '../src/crypto.js';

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
