// "Connect Google account" for internal newsletters: a console user consents
// once (OAuth, offline access) and the refresh token is kept AES-GCM encrypted
// in D1 (`google_connection`), so ingest and the consumer can read mailing lists
// without anyone handling tokens by hand. Secrets (Worker secrets, never settings):
//   GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET – an OAuth "Web application" client
//   GOOGLE_TOKEN_KEY – base64 256-bit key (openssl rand -base64 32)

export interface GoogleOAuthSecrets {
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GOOGLE_TOKEN_KEY?: string;
}

export const GOOGLE_SCOPES = [
  'https://www.googleapis.com/auth/cloud-identity.groups.readonly',
  'https://www.googleapis.com/auth/admin.directory.user.readonly',
];
// Without the first scope nothing works; the second only provides display names.
const REQUIRED_SCOPE = GOOGLE_SCOPES[0]!;

export class GoogleAuthError extends Error {
  constructor(message: string, readonly code: 'not_configured' | 'not_connected' | 'expired' | 'provider') {
    super(message);
  }
}

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const STATE_TTL_MS = 10 * 60_000;
const EXPIRY_MARGIN_MS = 60_000;

export function isGoogleOAuthConfigured(env: GoogleOAuthSecrets): boolean {
  return !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GOOGLE_TOKEN_KEY);
}

function requireConfigured(env: GoogleOAuthSecrets): void {
  if (!isGoogleOAuthConfigured(env)) {
    throw new GoogleAuthError('Google access is not configured: set the GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and GOOGLE_TOKEN_KEY secrets.', 'not_configured');
  }
}

// ---- encryption at rest ----

const toBytes = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const importKey = (env: GoogleOAuthSecrets) => crypto.subtle.importKey('raw', toBytes(env.GOOGLE_TOKEN_KEY!), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);

async function encrypt(env: GoogleOAuthSecrets, plain: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await importKey(env), new TextEncoder().encode(plain)));
  const out = new Uint8Array(iv.length + cipher.length);
  out.set(iv);
  out.set(cipher, iv.length);
  return toBase64(out);
}

async function decrypt(env: GoogleOAuthSecrets, encoded: string): Promise<string> {
  const bytes = toBytes(encoded);
  return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) }, await importKey(env), bytes.slice(12)));
}

// ---- consent flow ----

export function buildAuthUrl(env: GoogleOAuthSecrets, redirectUri: string, state: string): string {
  requireConfigured(env);
  return `${AUTH_URL}?${new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID!,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: GOOGLE_SCOPES.join(' '),
    access_type: 'offline',
    // Always returns a refresh token, even when the user consented before.
    prompt: 'consent',
    state,
  })}`;
}

export async function createOAuthState(db: D1Database, email: string, next: string): Promise<string> {
  const state = crypto.randomUUID();
  const now = Date.now();
  await db.prepare('DELETE FROM google_oauth_state WHERE created_at < ?').bind(now - STATE_TTL_MS).run();
  await db.prepare('INSERT INTO google_oauth_state (state, email, next, created_at) VALUES (?, ?, ?, ?)').bind(state, email, next, now).run();
  return state;
}

/** One-time use: the state is deleted when read. */
export async function consumeOAuthState(db: D1Database, state: string): Promise<{ email: string; next: string | null } | null> {
  if (!state) return null;
  const row = await db.prepare('SELECT email, next, created_at FROM google_oauth_state WHERE state = ?').bind(state).first<{ email: string; next: string | null; created_at: number }>();
  if (!row) return null;
  await db.prepare('DELETE FROM google_oauth_state WHERE state = ?').bind(state).run();
  return Date.now() - row.created_at > STATE_TTL_MS ? null : { email: row.email, next: row.next };
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  error?: string;
  error_description?: string;
}

async function tokenRequest(params: Record<string, string>): Promise<{ res: Response; data: TokenResponse }> {
  const res = await fetch(TOKEN_URL, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params) });
  return { res, data: (await res.json().catch(() => ({}))) as TokenResponse };
}

/** Exchange the consent code and store the connection (replacing any previous one). */
export async function completeConnection(env: GoogleOAuthSecrets, db: D1Database, email: string, code: string, redirectUri: string): Promise<void> {
  requireConfigured(env);
  const { res, data } = await tokenRequest({
    code, client_id: env.GOOGLE_CLIENT_ID!, client_secret: env.GOOGLE_CLIENT_SECRET!, redirect_uri: redirectUri, grant_type: 'authorization_code',
  });
  if (!res.ok || !data.refresh_token || !data.access_token) {
    throw new GoogleAuthError(`Google token exchange failed (${data.error_description ?? data.error ?? res.status})`, 'provider');
  }
  const granted = (data.scope ?? '').split(/\s+/);
  if (!granted.includes(REQUIRED_SCOPE)) {
    throw new GoogleAuthError('The permission to read Google Groups was not granted. Connect again and keep every requested permission ticked.', 'provider');
  }
  await db
    .prepare(
      'INSERT INTO google_connection (id, connected_by, refresh_token, access_token, access_token_expires_at, scopes, status) VALUES (1, ?, ?, ?, ?, ?, \'active\') ' +
        "ON CONFLICT(id) DO UPDATE SET connected_by = excluded.connected_by, refresh_token = excluded.refresh_token, access_token = excluded.access_token, " +
        "access_token_expires_at = excluded.access_token_expires_at, scopes = excluded.scopes, status = 'active', connected_at = datetime('now'), updated_at = datetime('now')",
    )
    .bind(email, await encrypt(env, data.refresh_token), await encrypt(env, data.access_token), Date.now() + (data.expires_in ?? 3600) * 1000, granted.join(' '))
    .run();
}

export interface ConnectionInfo {
  connected_by: string;
  status: 'active' | 'expired';
  connected_at: string;
}

export async function getConnectionInfo(db: D1Database): Promise<ConnectionInfo | null> {
  return db.prepare('SELECT connected_by, status, connected_at FROM google_connection WHERE id = 1').first<ConnectionInfo>();
}

export async function deleteConnection(db: D1Database): Promise<void> {
  await db.prepare('DELETE FROM google_connection WHERE id = 1').run();
}

/** A valid access token for the connected account, refreshed when needed. */
export async function getAccessToken(env: GoogleOAuthSecrets, db: D1Database): Promise<string> {
  requireConfigured(env);
  const row = await db
    .prepare('SELECT refresh_token, access_token, access_token_expires_at, status FROM google_connection WHERE id = 1')
    .first<{ refresh_token: string; access_token: string | null; access_token_expires_at: number | null; status: string }>();
  if (!row) throw new GoogleAuthError('No Google account is connected. Connect one on the newsletter\'s Lists tab.', 'not_connected');
  if (row.status === 'expired') throw new GoogleAuthError('The Google connection expired or was revoked. Reconnect it on the newsletter\'s Lists tab.', 'expired');
  if (row.access_token && row.access_token_expires_at && row.access_token_expires_at - EXPIRY_MARGIN_MS > Date.now()) {
    return decrypt(env, row.access_token);
  }
  const { res, data } = await tokenRequest({
    refresh_token: await decrypt(env, row.refresh_token), client_id: env.GOOGLE_CLIENT_ID!, client_secret: env.GOOGLE_CLIENT_SECRET!, grant_type: 'refresh_token',
  });
  if (!res.ok || !data.access_token) {
    if (data.error === 'invalid_grant') {
      await db.prepare("UPDATE google_connection SET status = 'expired', updated_at = datetime('now') WHERE id = 1").run();
      throw new GoogleAuthError('The Google connection expired or was revoked. Reconnect it on the newsletter\'s Lists tab.', 'expired');
    }
    throw new GoogleAuthError(`Google token refresh failed (${data.error_description ?? data.error ?? res.status})`, 'provider');
  }
  await db
    .prepare("UPDATE google_connection SET access_token = ?, access_token_expires_at = ?, updated_at = datetime('now') WHERE id = 1")
    .bind(await encrypt(env, data.access_token), Date.now() + (data.expires_in ?? 3600) * 1000)
    .run();
  return data.access_token;
}
