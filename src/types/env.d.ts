// Type declarations for Expo public environment variables.
// Set these in your .env file with the EXPO_PUBLIC_ prefix.
// Expo's Metro bundler substitutes them at build time via process.env.
declare namespace NodeJS {
  interface ProcessEnv {
    /** Optional TomTom key — bounded cold-start traffic bridge only. */
    readonly EXPO_PUBLIC_TOMTOM_API_KEY?: string;
    /** Comma-separated URLs of free open traffic feeds (511 / DATEX II / NDW). */
    readonly EXPO_PUBLIC_OPEN_TRAFFIC_FEEDS?: string;

    /** Set to 1 to enable the OAuth Google Data Portability import path (legacy/hidden). */
    readonly EXPO_PUBLIC_ENABLE_GOOGLE_PORTABILITY_IMPORT?: string;
    /** Set to 0 to hide the Google Drive Takeout import route in this build. */
    readonly EXPO_PUBLIC_ENABLE_GOOGLE_DRIVE_IMPORT?: string;
    /** Base URL of the ephemeral Google import worker (no secrets in the app). */
    readonly EXPO_PUBLIC_GOOGLE_PORTABILITY_API_URL?: string;
    /** Optional override for the import worker base URL (takes precedence). */
    readonly EXPO_PUBLIC_GOOGLE_IMPORT_API_URL?: string;
    /** Public Google OAuth client id (authorization-code flow; secret stays in the worker). */
    readonly EXPO_PUBLIC_GOOGLE_OAUTH_CLIENT_ID?: string;
    /** OAuth redirect URI registered for the iOS app. */
    readonly EXPO_PUBLIC_GOOGLE_OAUTH_REDIRECT_URI?: string;
    /** Optional comma-separated scope allowlist; can only narrow the compiled-in non-restricted scope. */
    readonly EXPO_PUBLIC_GOOGLE_IMPORT_SCOPE_ALLOWLIST?: string;
    /** Optional Drive scope allowlist (only drive.file is accepted). */
    readonly EXPO_PUBLIC_GOOGLE_DRIVE_SCOPE_ALLOWLIST?: string;
  }
}
