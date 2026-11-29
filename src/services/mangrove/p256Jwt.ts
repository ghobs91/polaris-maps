/**
 * ES256 JWT signing for Mangrove Reviews.
 *
 * Mangrove's standard requires a JWS with `alg: ES256`, the reviewer's P-256
 * public key as a PEM string in `kid`, and the same key as a JSON-encoded JWK
 * in `jwk`. The signature is the raw 64-byte `R || S` pair (not DER) over the
 * SHA-256 digest of `base64url(header) + '.' + base64url(payload)`.
 *
 * `@noble/curves` already ships in the app (secp256k1 for the local identity),
 * so this uses its P-256 implementation rather than adding a JWT dependency.
 * `signMangroveJwt`/`verifyMangroveJwt` are pure (no storage, no network) so
 * they can be tested against the live API and in Jest.
 */

import { p256 } from '@noble/curves/p256';
import { sha256 } from '@noble/hashes/sha256';
import {
  base64UrlEncodeBytes,
  base64UrlEncodeText,
  base64UrlDecodeBytes,
  base64UrlDecodeText,
  utf8Encode,
} from './base64url';

/** DER prefix of a P-256 SubjectPublicKeyInfo (1.2.840.10045.2.1 + prime256v1). */
const P256_SPKI_PREFIX = Uint8Array.from([
  0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a,
  0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
]);

/** Multicodec prefix for a compressed P-256 public key (`0x1200` as varint). */
const P256_MULTICODEC_PREFIX = Uint8Array.from([0x80, 0x24]);

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

export interface MangroveKeypair {
  /** 32-byte P-256 private scalar. */
  privateKey: Uint8Array;
  /** 65-byte uncompressed public key (`0x04 || X || Y`). */
  publicKey: Uint8Array;
}

export interface MangroveJwtHeader {
  alg: 'ES256';
  typ: 'JWT';
  /** One-line PEM (SPKI) of the reviewer's public key. */
  kid: string;
  /** The same key as a JSON-encoded JWK string, per the Mangrove standard. */
  jwk: string;
}

export interface MangroveJwtPayload {
  iat: number;
  sub: string;
  rating?: number;
  opinion?: string;
  action?: 'edit' | 'delete' | 'report_abuse' | 'equivalence' | 'identity' | 'profile';
  images?: { src: string; label?: string }[];
  metadata?: Record<string, string | number | null>;
  original_sub?: string;
}

export interface DecodedMangroveJwt {
  header: MangroveJwtHeader;
  payload: MangroveJwtPayload;
  signature: string;
  signingInput: string;
}

export function createMangroveKeypair(privateKey?: Uint8Array): MangroveKeypair {
  const secret = privateKey ?? p256.utils.randomPrivateKey();
  if (secret.length !== 32) throw new Error('A Mangrove private key must be 32 bytes');
  return { privateKey: secret, publicKey: p256.getPublicKey(secret, false) };
}

/**
 * One-line PEM used as the JWT `kid`.
 *
 * Deliberately unwrapped: Mangrove stores and returns the key without
 * whitespace, and its parser treats the base64 body as a single token.
 */
export function publicKeyPem(publicKey: Uint8Array): string {
  const der = new Uint8Array(P256_SPKI_PREFIX.length + publicKey.length);
  der.set(P256_SPKI_PREFIX, 0);
  der.set(publicKey, P256_SPKI_PREFIX.length);
  const base64 = base64UrlEncodeBytes(der).replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
  return `-----BEGIN PUBLIC KEY-----${padded}-----END PUBLIC KEY-----`;
}

/** JWK string for the JWT header, with `key_ops: ["verify"]` as required. */
export function publicKeyJwk(publicKey: Uint8Array): string {
  if (publicKey.length !== 65 || publicKey[0] !== 0x04) {
    throw new Error('A Mangrove public key must be an uncompressed 65-byte P-256 point');
  }
  return JSON.stringify({
    key_ops: ['verify'],
    ext: true,
    kty: 'EC',
    x: base64UrlEncodeBytes(publicKey.subarray(1, 33)),
    y: base64UrlEncodeBytes(publicKey.subarray(33, 65)),
    crv: 'P-256',
  });
}

/**
 * Stable, human-readable reviewer id derived from the public key
 * (`did:key:z...`), the same construction Mangrove's `multikeyFromPem` uses.
 */
export function publicKeyDidKey(publicKey: Uint8Array): string {
  const compressed = new Uint8Array(33);
  compressed[0] = (publicKey[64] & 1) === 1 ? 0x03 : 0x02;
  compressed.set(publicKey.subarray(1, 33), 1);

  const multikey = new Uint8Array(P256_MULTICODEC_PREFIX.length + compressed.length);
  multikey.set(P256_MULTICODEC_PREFIX, 0);
  multikey.set(compressed, P256_MULTICODEC_PREFIX.length);

  return `did:key:z${base58Encode(multikey)}`;
}

/** Derive the stable reviewer id from a `kid` PEM, or null if it is not P-256. */
export function didKeyFromPem(pem: string): string | null {
  const publicKey = publicKeyFromPem(pem);
  return publicKey ? publicKeyDidKey(publicKey) : null;
}

/** Extract the uncompressed point from a PEM (SPKI) public key. */
export function publicKeyFromPem(pem: string): Uint8Array | null {
  const body = pem.replace(/-----[^-]+-----/g, '').replace(/\s/g, '');
  if (!body) return null;
  let der: Uint8Array;
  try {
    const binary = atobBase64(body);
    der = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
  if (der.length !== 91 || der[26] !== 0x04) return null;
  return der.subarray(26, 91);
}

export function signMangroveJwt(payload: MangroveJwtPayload, keypair: MangroveKeypair): string {
  const header: MangroveJwtHeader = {
    alg: 'ES256',
    typ: 'JWT',
    kid: publicKeyPem(keypair.publicKey),
    jwk: publicKeyJwk(keypair.publicKey),
  };

  const signingInput = `${base64UrlEncodeText(JSON.stringify(header))}.${base64UrlEncodeText(
    JSON.stringify(payload),
  )}`;
  const signature = p256
    .sign(sha256(utf8Encode(signingInput)), keypair.privateKey)
    .toCompactRawBytes();

  return `${signingInput}.${base64UrlEncodeBytes(signature)}`;
}

/** Verify a JWT signature (used by tests and by any local trust-on-first-use check). */
export function verifyMangroveJwt(jwt: string, publicKey: Uint8Array): boolean {
  const [header, payload, signature] = jwt.split('.');
  if (!header || !payload || !signature) return false;
  try {
    return p256.verify(
      base64UrlDecodeBytes(signature),
      sha256(utf8Encode(`${header}.${payload}`)),
      publicKey,
    );
  } catch {
    return false;
  }
}

export function decodeMangroveJwt(jwt: string): DecodedMangroveJwt {
  const [header, payload, signature] = jwt.split('.');
  if (!header || !payload || !signature) throw new Error('Invalid JWT format');
  return {
    header: JSON.parse(base64UrlDecodeText(header)) as MangroveJwtHeader,
    payload: JSON.parse(base64UrlDecodeText(payload)) as MangroveJwtPayload,
    signature,
    signingInput: `${header}.${payload}`,
  };
}

function base58Encode(bytes: Uint8Array): string {
  let value = 0n;
  for (const byte of bytes) value = value * 256n + BigInt(byte);

  let out = '';
  while (value > 0n) {
    out = BASE58_ALPHABET[Number(value % 58n)] + out;
    value /= 58n;
  }

  let leadingZeros = 0;
  while (leadingZeros < bytes.length && bytes[leadingZeros] === 0) leadingZeros++;
  return '1'.repeat(leadingZeros) + out;
}

/** Standard base64 decode without assuming `atob` exists on Hermes. */
function atobBase64(base64: string): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const char of base64.replace(/=+$/, '')) {
    const value = alphabet.indexOf(char);
    if (value < 0) throw new Error(`Invalid base64 character: ${char}`);
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out += String.fromCharCode((buffer >> bits) & 0xff);
    }
  }
  return out;
}
