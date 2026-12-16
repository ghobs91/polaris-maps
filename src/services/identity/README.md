# Identity & Security

Decentralized identity with secp256k1 keypair, Schnorr signatures, privacy consent, and encrypted storage.

## Overview

Polaris Maps uses a fully decentralized identity model — no accounts, no passwords, no central auth server. Identity is a secp256k1 keypair:

1. **Keypair generation** — `@noble/curves` secp256k1 with CSPRNG-backed random key via `schnorr.utils.randomPrivateKey()`. Private key stored exclusively in `expo-secure-store` (iOS Keychain / Android Keystore)
2. **Schnorr signing** — POI edits and attestations are sign[-sed with null-byte domain-separated payloads; reviews are signed as ES256 Mangrove JWT claims with the P-256 identity; traffic probes are anonymous random-ID payloads (Nostr fallback signs the wrapping event with Schnorr)
3. **Privacy consent** — versioned consent state for location, traffic telemetry, POI contributions, and imagery sharing. Persisted in MMKV; app launch only checks `hasCompletedConsent()`, while `applyConsentChoices` applies choices to the settings store when onboarding submits them

## Files

### Identity (`src/services/identity/`)

| File         | Description                                                                                                                                                                                                                     |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `keypair.ts` | Generates and retrieves the user's secp256k1 keypair. Private key stored in `expo-secure-store` (never MMKV or AsyncStorage). Public key derived on load.                                                                       |
| `signing.ts` | Schnorr signature utilities — `sign()`, `verify()`, `createSigningPayload()` with null-byte (`\0`) domain separation. Uses `@noble/curves/secp256k1`.                                                                           |
| `consent.ts` | Manages versioned privacy consent state — location, traffic telemetry, POI contributions, imagery sharing. Persisted in MMKV; launch gate checks `hasCompletedConsent()`, onboarding applies choices via `applyConsentChoices`. |

### Storage (`src/services/storage/`)

| File      | Description                                                                                                                                                                                                                    |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `mmkv.ts` | MMKV storage. `getStorage()`/`getStorageSync()` are encrypted with a SecureStore-backed key; the deprecated `storage` export is a separate unencrypted instance (still used by consent, remote-config cache, and diagnostics). |

### Database (`src/services/database/`)

| File      | Description                                                                                                                                                                          |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `init.ts` | Opens `polaris-maps.db` via expo-sqlite and initializes the full schema (regions, map_tiles, places, route_history, reviews, peer_node, street_imagery, etc.) with WAL mode enabled. |

## Security Model

- **Private key**: never leaves `expo-secure-store` (iOS Keychain / Android Keystore)
- **All user data signed (with caveats)**: POI edits and attestations carry Schnorr signatures; reviews are signed as ES256 Mangrove JWT claims; traffic probes are anonymous random-ID payloads (the Nostr fallback signs the event)
- **Domain-separated payloads**: null-byte delimited fields prevent payload ambiguity
- **Encrypted local storage**: `getStorage()`/`getStorageSync()` are encrypted at rest with a SecureStore-backed key; note consent, remote-config cache, and diagnostics currently use the deprecated unencrypted `storage` export
- **No passwords**: identity is the keypair; no password-based auth flows exist
- **Consent-gated**: data sharing only occurs for categories the user has explicitly consented to

## Related Files

- [`src/services/poi/editService.ts`](../poi/editService.ts) — Signs POI edits with user keypair
- [`src/services/poi/attestationService.ts`](../poi/attestationService.ts) — Signs proof-of-presence attestations
- [`src/services/poi/reviewService.ts`](../poi/reviewService.ts) — Manages local review rows; delegates review publishing to Mangrove ES256 review publishing (contains legacy anonymous-key cleanup)
- [`src/services/traffic/probeCollector.ts`](../traffic/probeCollector.ts) — Builds anonymous random-ID traffic probes (no Schnorr signature)
- [`src/services/traffic/nostrFallback.ts`](../traffic/nostrFallback.ts) — Verifies Schnorr signatures on incoming Nostr events
- [SECURITY.md](../../../SECURITY.md) — Full OWASP Top 10:2025 audit with findings and fixes
