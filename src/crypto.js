import {
  generateKeyPairSync, sign, verify, createHash,
  createPublicKey, createPrivateKey, randomBytes,
} from 'node:crypto';

export const CANONICAL_MAX_DEPTH = 64;

export class CanonicalError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CanonicalError';
    this.code = code;
  }
}

function canonicalize(v, depth, seen) {
  if (depth > CANONICAL_MAX_DEPTH) {
    throw new CanonicalError('max-depth', `canonical nesting exceeds max depth (${CANONICAL_MAX_DEPTH})`);
  }
  if (v !== null && typeof v === 'object' && typeof v.toJSON === 'function') v = v.toJSON();
  if (v instanceof BigInt || v instanceof Number || v instanceof String || v instanceof Boolean) v = v.valueOf();
  if (v === undefined || typeof v === 'function' || typeof v === 'symbol') return undefined;
  if (typeof v === 'bigint') throw new CanonicalError('unsupported-type', 'cannot canonicalize bigint');
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (seen.has(v)) throw new CanonicalError('circular', 'cannot canonicalize circular reference');
  seen.add(v);
  try {
    if (Array.isArray(v)) {
      const items = [];
      for (let i = 0; i < v.length; i++) {
        const item = canonicalize(v[i], depth + 1, seen);
        items.push(item === undefined ? 'null' : item);
      }
      return '[' + items.join(',') + ']';
    }
    const entries = [];
    for (const k of Object.keys(v).sort()) {
      const val = canonicalize(v[k], depth + 1, seen);
      if (val !== undefined) entries.push(JSON.stringify(k) + ':' + val);
    }
    return '{' + entries.join(',') + '}';
  } finally {
    seen.delete(v);
  }
}

/** Stable JSON: keys sorted recursively, undefined/non-JSON values normalized or guarded. */
export function canonical(v) {
  const out = canonicalize(v, 0, new Set());
  return out === undefined ? 'null' : out;
}

export function generateKeypair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicPem: publicKey.export({ type: 'spki', format: 'pem' }),
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
}

export function sha256(str) {
  return createHash('sha256').update(str).digest('hex');
}

/** Signs every field of the event except `sig`. Returns base64. */
export function signEvent(event, privatePem) {
  const { sig, ...unsigned } = event;
  return sign(null, Buffer.from(canonical(unsigned)), createPrivateKey(privatePem)).toString('base64');
}

// Parsed public keys, keyed by the exact PEM text, so a replaced key is never
// served from cache. Only plain strings of ordinary PEM size are cached: an
// object or Buffer (keyed by identity) or an oversized string goes straight to
// createPublicKey. Bounded: the registry holds a handful of agents, and the
// cache is cleared wholesale if something feeds it many distinct keys.
const KEY_CACHE_MAX = 256;
const KEY_PEM_MAX = 4096;
const PRIVATE_PEM_RE = /-----BEGIN\b[^-]*PRIVATE KEY-----/;
const PRIVATE_DER_TYPES = new Set(['pkcs1', 'pkcs8', 'sec1']);
const keyCache = new Map();

function rejectPrivateKeyInput(input, unwrapped = false) {
  if (typeof input === 'string') {
    if (PRIVATE_PEM_RE.test(input)) throw new TypeError('verifyEvent rejects PRIVATE KEY input');
    return;
  }
  if (ArrayBuffer.isView(input)) {
    const text = Buffer.from(input.buffer, input.byteOffset, input.byteLength).toString('latin1');
    if (PRIVATE_PEM_RE.test(text)) throw new TypeError('verifyEvent rejects PRIVATE KEY input');
    return;
  }
  if (input && typeof input === 'object') {
    if (input.type === 'private') throw new TypeError('verifyEvent rejects private KeyObject input');
    if (typeof input.type === 'string' && PRIVATE_DER_TYPES.has(input.type.toLowerCase())) {
      throw new TypeError(`verifyEvent rejects private key type: ${input.type}`);
    }
    if (input.format === 'jwk' && input.key && typeof input.key === 'object' && 'd' in input.key) {
      throw new TypeError('verifyEvent rejects private JWK input');
    }
    if (!unwrapped && 'key' in input) rejectPrivateKeyInput(input.key, true);
  }
}

function parsePublicKey(publicPem) {
  rejectPrivateKeyInput(publicPem);
  const key = createPublicKey(publicPem);
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new TypeError(`verifyEvent requires an ed25519 public key (got ${key.asymmetricKeyType})`);
  }
  return key;
}

function publicKeyFor(publicPem) {
  if (typeof publicPem !== 'string' || publicPem.length > KEY_PEM_MAX) return parsePublicKey(publicPem);
  let key = keyCache.get(publicPem);
  if (!key) {
    key = parsePublicKey(publicPem);
    if (keyCache.size >= KEY_CACHE_MAX) keyCache.clear();
    keyCache.set(publicPem, key);
  }
  return key;
}
/** Test hook: number of cached public keys. */
export function _keyCacheSize() { return keyCache.size; }

export function verifyEvent(event, publicPem) {
  if (!event || typeof event.sig !== 'string' || !publicPem) return false;
  const { sig, ...unsigned } = event;
  // exactly the base64 the signer wrote: no junk, whitespace or alternate encodings of a signature
  if (Buffer.from(sig, 'base64').toString('base64') !== sig) return false;
  try {
    return verify(null, Buffer.from(canonical(unsigned)), publicKeyFor(publicPem), Buffer.from(sig, 'base64'));
  } catch {
    return false;
  }
}

/** Hash of the full signed event; the next event stores this as `prev`. */
export function eventHash(event) {
  return sha256(canonical(event));
}

export function newId(prefix, bytes = 4) {
  return `${prefix}-${randomBytes(bytes).toString('hex')}`;
}
