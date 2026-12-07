// Verifies the Cloudflare Access token (Cf-Access-Jwt-Assertion) on console
// requests, so the console doesn't rely only on Access sitting in front of it:
// the identity header is accepted only with a valid token for this console's
// Access application, signed by the account's Access team.
//
// Recorded settings are enforced only after a token has verified against them
// (see verifiedAccessRequest): a mistaken team domain or audience can degrade
// verification to the previous header-only behaviour, but can never lock the
// console out.

export interface AccessConfig {
  /** Team domain, e.g. "myteam.cloudflareaccess.com". */
  teamDomain: string;
  /** Audience (AUD) tag of the console's Access application. */
  aud: string;
}

export interface AccessClaims {
  email?: string;
  aud?: string | string[];
  iss?: string;
  exp?: number;
  nbf?: number;
  [key: string]: unknown;
}

type Jwk = JsonWebKey & { kid?: string };

const CLOCK_SKEW_S = 60;
const KEYS_TTL_MS = 60 * 60 * 1000;
// At most one fetch to the team's certs endpoint per interval — the forced
// refetch a token with an unknown key id triggers is throttled too, so a
// stream of made-up kids can't turn every request into an outbound fetch.
const MIN_FETCH_INTERVAL_MS = 60 * 1000;
const keyCache = new Map<string, { keys: Map<string, CryptoKey>; fetchedAt: number }>();
const fetchAttempts = new Map<string, number>();
// Concurrent requests (a page load fires several) share one certs fetch instead
// of seeing an empty key set while the first request's fetch is still running.
const inflight = new Map<string, Promise<Map<string, CryptoKey>>>();

function b64urlBytes(value: string): Uint8Array {
  const b64 = value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '=');
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

function b64urlJson<T>(value: string): T {
  return JSON.parse(new TextDecoder().decode(b64urlBytes(value))) as T;
}

async function signingKeys(teamDomain: string, fetcher: typeof fetch, refresh: boolean, nowMs: number): Promise<Map<string, CryptoKey>> {
  const cached = keyCache.get(teamDomain);
  if (cached && !refresh && nowMs - cached.fetchedAt < KEYS_TTL_MS) return cached.keys;
  const pending = inflight.get(teamDomain);
  if (pending) return pending;
  if (nowMs - (fetchAttempts.get(teamDomain) ?? 0) < MIN_FETCH_INTERVAL_MS) return cached?.keys ?? new Map();
  fetchAttempts.set(teamDomain, nowMs);
  const load = loadSigningKeys(teamDomain, fetcher, cached, nowMs).finally(() => inflight.delete(teamDomain));
  inflight.set(teamDomain, load);
  return load;
}

async function loadSigningKeys(
  teamDomain: string,
  fetcher: typeof fetch,
  cached: { keys: Map<string, CryptoKey>; fetchedAt: number } | undefined,
  nowMs: number,
): Promise<Map<string, CryptoKey>> {
  let body: { keys?: Jwk[] };
  try {
    const res = await fetcher(`https://${teamDomain}/cdn-cgi/access/certs`);
    if (!res.ok) throw new Error(`Access certificates unavailable (HTTP ${res.status})`);
    body = (await res.json()) as { keys?: Jwk[] };
  } catch (error) {
    // A stale cache still verifies whatever Access is signing right now; only
    // a cold start with the endpoint down is fatal.
    if (cached) return cached.keys;
    throw error;
  }
  const keys = new Map<string, CryptoKey>();
  for (const jwk of body.keys ?? []) {
    if (!jwk.kid || jwk.kty !== 'RSA') continue;
    try {
      keys.set(jwk.kid, await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']));
    } catch {
      // Skip keys WebCrypto can't import rather than failing the whole fetch.
    }
  }
  // A reply with no usable keys must not displace a working cache.
  if (keys.size === 0 && cached) return cached.keys;
  keyCache.set(teamDomain, { keys, fetchedAt: nowMs });
  return keys;
}

/**
 * Returns the token's claims when it is a valid RS256 token from this Access
 * team for this application and currently valid; otherwise null. `nowS`
 * doubles as the clock for key-cache timing so tests can advance it.
 */
export async function verifyAccessJwt(token: string, config: AccessConfig, fetcher: typeof fetch = fetch, nowS = Date.now() / 1000): Promise<AccessClaims | null> {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  let header: { alg?: string; kid?: string };
  let claims: AccessClaims;
  try {
    header = b64urlJson(parts[0]!);
    claims = b64urlJson(parts[1]!);
  } catch {
    return null;
  }
  if (header.alg !== 'RS256' || !header.kid) return null;
  const nowMs = nowS * 1000;
  let key = (await signingKeys(config.teamDomain, fetcher, false, nowMs)).get(header.kid);
  // Unknown key id: Access may have rotated its keys.
  if (!key) key = (await signingKeys(config.teamDomain, fetcher, true, nowMs)).get(header.kid);
  if (!key) return null;
  const signed = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  if (!await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlBytes(parts[2]!), signed)) return null;
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.includes(config.aud)) return null;
  if (claims.iss !== `https://${config.teamDomain}`) return null;
  if (typeof claims.exp !== 'number' || claims.exp + CLOCK_SKEW_S < nowS) return null;
  if (typeof claims.nbf === 'number' && claims.nbf - CLOCK_SKEW_S > nowS) return null;
  return claims;
}

let configCache: { config: AccessConfig | null; at: number } | null = null;
const CONFIG_TTL_MS = 5 * 60 * 1000;

/**
 * The console's Access team and audience, recorded in settings by the hosted
 * installer. Null for installations that haven't recorded them yet.
 */
export async function accessConfig(db: D1Database): Promise<AccessConfig | null> {
  if (configCache && Date.now() - configCache.at < CONFIG_TTL_MS) return configCache.config;
  const { results } = await db
    .prepare("SELECT key, value FROM settings WHERE key IN ('ACCESS_TEAM_DOMAIN','ACCESS_AUD')")
    .all<{ key: string; value: string }>();
  const value = (key: string) => (results ?? []).find((r) => r.key === key)?.value?.trim() ?? '';
  const teamDomain = value('ACCESS_TEAM_DOMAIN').toLowerCase();
  const aud = value('ACCESS_AUD');
  const config = /^[a-z0-9-]+\.cloudflareaccess\.com$/.test(teamDomain) && /^[A-Za-z0-9]{16,128}$/.test(aud) ? { teamDomain, aud } : null;
  configCache = { config, at: Date.now() };
  return config;
}

// Settings row recording the config that has proven itself, as
// 'teamDomain:aud'. Written by activateAccess on the first token that verifies.
const ACTIVE_SETTING = 'ACCESS_JWT_ACTIVE';
const activeConfigs = new Set<string>();

const configId = (config: AccessConfig) => `${config.teamDomain}:${config.aud}`;

async function accessActive(db: D1Database, config: AccessConfig): Promise<boolean> {
  const id = configId(config);
  if (activeConfigs.has(id)) return true;
  const row = await db.prepare('SELECT value FROM settings WHERE key = ?').bind(ACTIVE_SETTING).first<{ value: string }>();
  if (row?.value !== id) return false;
  activeConfigs.add(id);
  return true;
}

async function activateAccess(db: D1Database, config: AccessConfig): Promise<void> {
  const id = configId(config);
  await db
    .prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')")
    .bind(ACTIVE_SETTING, id)
    .run();
  activeConfigs.add(id);
}

/** For tests: forget cached settings, activations and keys. */
export function resetAccessCaches(): void {
  configCache = null;
  keyCache.clear();
  fetchAttempts.clear();
  inflight.clear();
  activeConfigs.clear();
}

/**
 * Whether a console request carries a valid Access identity. With an activated
 * Access config, the token must verify and its email must match the identity
 * header. A recorded-but-unproven config behaves like an unrecorded one — the
 * header alone is accepted — until a request carries a token that verifies
 * against it, which activates enforcement. A wrong recorded value therefore
 * stays inactive forever instead of locking everyone out.
 */
export async function verifiedAccessRequest(req: Request, db: D1Database, fetcher: typeof fetch = fetch): Promise<boolean> {
  const headerEmail = (req.headers.get('cf-access-authenticated-user-email') ?? '').toLowerCase();
  if (!headerEmail) return false;
  const config = await accessConfig(db);
  if (!config) return true;
  const token = req.headers.get('cf-access-jwt-assertion');
  let claims: AccessClaims | null = null;
  try {
    claims = token ? await verifyAccessJwt(token, config, fetcher) : null;
  } catch (error) {
    console.error('Access token verification failed', error);
  }
  if (!await accessActive(db, config)) {
    if (!claims) return true;
    await activateAccess(db, config);
  }
  return !!claims && typeof claims.email === 'string' && claims.email.toLowerCase() === headerEmail;
}
