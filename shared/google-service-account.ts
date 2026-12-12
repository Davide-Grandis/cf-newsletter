// Service-account access for internal newsletters. The service account is
// given the Workspace admin role "Groups Reader" (Admin console > Account >
// Admin roles), so it reads groups as itself: no user impersonation, no
// domain-wide delegation and no consent screen. Its JSON key is the Worker
// secret GOOGLE_SA_KEY.

export interface ServiceAccountKey {
  client_email: string;
  private_key: string;
  private_key_id?: string;
  token_uri?: string;
}

const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const SA_SCOPE = 'https://www.googleapis.com/auth/cloud-identity.groups.readonly';
const EXPIRY_MARGIN_MS = 60_000;

// Per-isolate cache: an access token is valid for an hour.
const cache = new Map<string, { token: string; expiresAt: number }>();

export function parseServiceAccountKey(raw: string | undefined): ServiceAccountKey | null {
  if (!raw) return null;
  try {
    const key = JSON.parse(raw) as Partial<ServiceAccountKey>;
    return key.client_email && key.private_key ? (key as ServiceAccountKey) : null;
  } catch {
    return null;
  }
}

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64urlJson = (value: object) => b64url(new TextEncoder().encode(JSON.stringify(value)));

function pemToPkcs8(pem: string): Uint8Array {
  const body = pem.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, '').replace(/\s+/g, '');
  return Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
}

/** RS256-signed JWT assertion for the OAuth jwt-bearer grant. */
export async function signAssertion(key: ServiceAccountKey, nowMs = Date.now()): Promise<string> {
  const iat = Math.floor(nowMs / 1000);
  const unsigned = `${b64urlJson({ alg: 'RS256', typ: 'JWT', ...(key.private_key_id ? { kid: key.private_key_id } : {}) })}.` +
    b64urlJson({ iss: key.client_email, scope: SA_SCOPE, aud: key.token_uri ?? DEFAULT_TOKEN_URI, iat, exp: iat + 3600 });
  const cryptoKey = await crypto.subtle.importKey('pkcs8', pemToPkcs8(key.private_key), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const signature = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', cryptoKey, new TextEncoder().encode(unsigned)));
  return `${unsigned}.${b64url(signature)}`;
}

export async function getServiceAccountToken(key: ServiceAccountKey, fetchFn: typeof fetch = fetch): Promise<string> {
  const cached = cache.get(key.client_email);
  if (cached && cached.expiresAt - EXPIRY_MARGIN_MS > Date.now()) return cached.token;
  const res = await fetchFn(key.token_uri ?? DEFAULT_TOKEN_URI, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: await signAssertion(key) }),
  });
  const data = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string; error_description?: string };
  if (!res.ok || !data.access_token) {
    throw new Error(`Google refused the service account ${key.client_email} (${data.error_description ?? data.error ?? res.status})`);
  }
  cache.set(key.client_email, { token: data.access_token, expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000 });
  return data.access_token;
}
