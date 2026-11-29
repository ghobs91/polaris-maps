/**
 * Tests for mangrove/p256Jwt.ts — ES256 JWT construction for Mangrove Reviews.
 *
 * The claims Mangrove validates are structural: a one-line SPKI PEM in `kid`,
 * the same key as a JSON-string JWK, and a raw 64-byte R||S signature over
 * `base64url(header).base64url(payload)`. These tests pin that shape.
 */

import { p256 } from '@noble/curves/p256';
import { sha256 } from '@noble/hashes/sha256';

import {
  createMangroveKeypair,
  decodeMangroveJwt,
  didKeyFromPem,
  publicKeyDidKey,
  publicKeyFromPem,
  publicKeyJwk,
  publicKeyPem,
  signMangroveJwt,
  verifyMangroveJwt,
} from '../../../src/services/mangrove/p256Jwt';
import {
  base64UrlDecodeBytes,
  base64UrlDecodeText,
  utf8Encode,
} from '../../../src/services/mangrove/base64url';

const PRIVATE_KEY = Uint8Array.from({ length: 32 }, (_, i) => i + 1);

const payload = {
  iat: 1_700_000_000,
  sub: 'geo:52.516300,13.377700?q=Caf%C3%A9&u=100',
  rating: 75,
  opinion: 'Good coffee',
  metadata: { client_id: 'https://app.polarismaps.app' },
};

describe('createMangroveKeypair', () => {
  it('derives a 65-byte uncompressed public key from a private key', () => {
    const keypair = createMangroveKeypair(PRIVATE_KEY);
    expect(keypair.publicKey).toHaveLength(65);
    expect(keypair.publicKey[0]).toBe(0x04);
    expect(Array.from(keypair.publicKey)).toEqual(
      Array.from(p256.getPublicKey(PRIVATE_KEY, false)),
    );
  });

  it('rejects a private key of the wrong length', () => {
    expect(() => createMangroveKeypair(new Uint8Array(31))).toThrow(/32/);
  });
});

describe('publicKeyPem', () => {
  const keypair = createMangroveKeypair(PRIVATE_KEY);
  const pem = publicKeyPem(keypair.publicKey);

  it('is a single line without whitespace in the body', () => {
    expect(pem).not.toContain('\n');
    expect(pem.startsWith('-----BEGIN PUBLIC KEY-----')).toBe(true);
    expect(pem.endsWith('-----END PUBLIC KEY-----')).toBe(true);
  });

  it('wraps a 91-byte SPKI in padded standard base64', () => {
    const body = pem
      .replace('-----BEGIN PUBLIC KEY-----', '')
      .replace('-----END PUBLIC KEY-----', '');
    expect(body.length % 4).toBe(0);
    const der = base64UrlDecodeBytes(body.replace(/\+/g, '-').replace(/\//g, '_'));
    expect(der).toHaveLength(91);
    // SEQUENCE { SEQUENCE { OID id-ecPublicKey, OID prime256v1 }, BIT STRING { 04 || X || Y } }
    expect(Array.from(der.slice(0, 4))).toEqual([0x30, 0x59, 0x30, 0x13]);
    expect(Array.from(der.slice(23, 26))).toEqual([0x03, 0x42, 0x00]);
    expect(Array.from(der.slice(26))).toEqual(Array.from(keypair.publicKey));
  });
});

describe('publicKeyJwk', () => {
  it('serialises a verify-only P-256 EC key as JSON', () => {
    const keypair = createMangroveKeypair(PRIVATE_KEY);
    const jwk = JSON.parse(publicKeyJwk(keypair.publicKey));

    expect(jwk.kty).toBe('EC');
    expect(jwk.crv).toBe('P-256');
    expect(jwk.key_ops).toEqual(['verify']);
    expect(typeof jwk.x).toBe('string');
    expect(typeof jwk.y).toBe('string');
    expect(jwk.d).toBeUndefined();
  });
});

describe('did:key', () => {
  it('encodes the compressed point with the p256-pub multicodec prefix', () => {
    const keypair = createMangroveKeypair(PRIVATE_KEY);
    const didKey = publicKeyDidKey(keypair.publicKey);

    expect(didKey.startsWith('did:key:z')).toBe(true);
    expect(didKey).toBe(publicKeyDidKey(keypair.publicKey));
  });

  it('round-trips through the PEM kid', () => {
    const keypair = createMangroveKeypair(PRIVATE_KEY);
    expect(didKeyFromPem(publicKeyPem(keypair.publicKey))).toBe(publicKeyDidKey(keypair.publicKey));
  });

  it('returns null for a malformed PEM', () => {
    expect(didKeyFromPem('not a pem')).toBeNull();
  });

  it('recovers the public key from the PEM', () => {
    const keypair = createMangroveKeypair(PRIVATE_KEY);
    expect(Array.from(publicKeyFromPem(publicKeyPem(keypair.publicKey)) ?? [])).toEqual(
      Array.from(keypair.publicKey),
    );
  });
});

describe('signMangroveJwt', () => {
  const keypair = createMangroveKeypair(PRIVATE_KEY);
  const jwt = signMangroveJwt(payload, keypair);

  it('produces three base64url segments', () => {
    const parts = jwt.split('.');
    expect(parts).toHaveLength(3);
    for (const part of parts) expect(part).not.toContain('=');
  });

  it('carries the algorithm, type, PEM kid and JWK string Mangrove expects', () => {
    const header = JSON.parse(base64UrlDecodeText(jwt.split('.')[0]));
    expect(header.alg).toBe('ES256');
    expect(header.typ).toBe('JWT');
    expect(header.kid).toBe(publicKeyPem(keypair.publicKey));
    expect(typeof header.jwk).toBe('string');
    expect(JSON.parse(header.jwk).crv).toBe('P-256');
  });

  it('writes the payload unchanged', () => {
    expect(decodeMangroveJwt(jwt).payload).toEqual(payload);
  });

  it('signs the SHA-256 digest with a raw 64-byte R||S signature', () => {
    const [header, encodedPayload, signature] = jwt.split('.');
    const raw = base64UrlDecodeBytes(signature);
    expect(raw).toHaveLength(64);
    expect(
      p256.verify(raw, sha256(utf8Encode(`${header}.${encodedPayload}`)), keypair.publicKey),
    ).toBe(true);
  });

  it('verifies with the reviewer public key', () => {
    expect(verifyMangroveJwt(jwt, keypair.publicKey)).toBe(true);
  });

  it('rejects a tampered payload', () => {
    const [header, , signature] = jwt.split('.');
    const forged = { ...payload, rating: 0 };
    const [first, second, third] = signMangroveJwt(
      forged,
      createMangroveKeypair(PRIVATE_KEY),
    ).split('.');
    expect(first).toBe(header);
    expect(verifyMangroveJwt(`${header}.${second}.${signature}`, keypair.publicKey)).toBe(false);
    expect(third).not.toBe(signature);
  });

  it('rejects a signature from another key', () => {
    const other = createMangroveKeypair(Uint8Array.from({ length: 32 }, (_, i) => i + 2));
    expect(verifyMangroveJwt(jwt, other.publicKey)).toBe(false);
  });
});
