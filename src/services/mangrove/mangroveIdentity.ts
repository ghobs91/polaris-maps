/**
 * The device's Mangrove reviewer identity.
 *
 * Mangrove authenticates reviews with a signature, not an account: the reviewer
 * key *is* the identity. We keep one P-256 keypair per install in the same
 * secure store the secp256k1 identity uses, and derive a `did:key` from it so
 * reviews can be attributed to a short, stable, self-certifying id.
 */

import * as SecureStore from 'expo-secure-store';

import {
  createMangroveKeypair,
  publicKeyDidKey,
  publicKeyPem,
  type MangroveKeypair,
} from './p256Jwt';

const PRIVATE_KEY_STORAGE_KEY = 'polaris_mangrove_p256_privkey';

export interface MangroveIdentity {
  keypair: MangroveKeypair;
  /** Reviewer public key as the one-line PEM that goes into the JWT header. */
  kid: string;
  /** `did:key:z…` — the public identifier we store and display. */
  reviewerId: string;
}

let cachedIdentity: Promise<MangroveIdentity> | null = null;

export function getMangroveIdentity(): Promise<MangroveIdentity> {
  cachedIdentity ??= loadOrCreateIdentity();
  return cachedIdentity;
}

/** Test helper: forget the in-memory identity so a fresh store is read. */
export function resetMangroveIdentityCache(): void {
  cachedIdentity = null;
}

async function loadOrCreateIdentity(): Promise<MangroveIdentity> {
  const stored = await SecureStore.getItemAsync(PRIVATE_KEY_STORAGE_KEY);
  const privateKey = stored ? hexToBytes(stored) : null;

  if (privateKey?.length === 32) {
    try {
      return describe(createMangroveKeypair(privateKey));
    } catch (error) {
      console.warn('Stored Mangrove key is unusable, generating a new one:', error);
    }
  }

  const keypair = createMangroveKeypair();
  await SecureStore.setItemAsync(PRIVATE_KEY_STORAGE_KEY, bytesToHex(keypair.privateKey));
  return describe(keypair);
}

function describe(keypair: MangroveKeypair): MangroveIdentity {
  return {
    keypair,
    kid: publicKeyPem(keypair.publicKey),
    reviewerId: publicKeyDidKey(keypair.publicKey),
  };
}

const HEX_DIGITS = '0123456789abcdef';

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += HEX_DIGITS[bytes[i] >> 4] + HEX_DIGITS[bytes[i] & 0x0f];
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array {
  const normalized = hex.trim().toLowerCase();
  if (normalized.length % 2 !== 0 || /[^0-9a-f]/.test(normalized)) {
    throw new Error('Invalid hex string');
  }

  const bytes = new Uint8Array(normalized.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(normalized.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}
