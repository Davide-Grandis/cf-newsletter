// Internal newsletters: the audience is the expansion of one or more mailing
// lists (Google Groups today, Microsoft 365 later), computed at ingestion and
// synced into the `subscribers` table (source 'directory'), so sends, tracking,
// bounces and mail merge work exactly as for an external newsletter.
//
// Credentials are Worker secrets, never settings. The Google provider uses a
// refresh token obtained once through a normal OAuth consent by a regular user
// (no administrator needed when the tenant lets that user see group members).

export interface DirectoryMember {
  email: string;
  firstName?: string;
  lastName?: string;
}

export interface DirectoryProvider {
  /** Flatten a mailing list (including nested lists) into its people. */
  expand(listAddress: string): Promise<DirectoryMember[]>;
}

/** Secrets of the Google provider. All three must be set. */
export interface DirectorySecrets {
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GOOGLE_REFRESH_TOKEN?: string;
}

export class DirectoryError extends Error {
  constructor(message: string, readonly code: 'not_configured' | 'no_lists' | 'empty' | 'provider' = 'provider') {
    super(message);
  }
}

export const GOOGLE_SCOPES = [
  'https://www.googleapis.com/auth/cloud-identity.groups.readonly',
  'https://www.googleapis.com/auth/admin.directory.user.readonly',
];

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const IDENTITY_API = 'https://cloudidentity.googleapis.com/v1';
const DIRECTORY_USERS_URL = 'https://admin.googleapis.com/admin/directory/v1/users';
const MAX_NESTING = 6;
const MAX_USER_PAGES = 40;
const SYNC_CHUNK = 200;
const EMAIL_RE = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;

export function normalizeListAddress(value: string): string | null {
  const v = value.trim().toLowerCase();
  return v.length <= 254 && EMAIL_RE.test(v) ? v : null;
}

export function directoryConfigured(env: DirectorySecrets): boolean {
  return !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GOOGLE_REFRESH_TOKEN);
}

export function googleProviderFromEnv(env: DirectorySecrets, fetchFn: typeof fetch = fetch): DirectoryProvider {
  if (!directoryConfigured(env)) {
    throw new DirectoryError(
      'Google Workspace access is not configured: set the GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and GOOGLE_REFRESH_TOKEN secrets.',
      'not_configured',
    );
  }
  return new GoogleDirectoryProvider(
    { clientId: env.GOOGLE_CLIENT_ID!, clientSecret: env.GOOGLE_CLIENT_SECRET!, refreshToken: env.GOOGLE_REFRESH_TOKEN! },
    fetchFn,
  );
}

interface Membership {
  preferredMemberKey?: { id?: string };
  type?: string;
}

export class GoogleDirectoryProvider implements DirectoryProvider {
  private accessToken?: string;
  private names?: Map<string, { first?: string; last?: string }>;

  constructor(
    private readonly creds: { clientId: string; clientSecret: string; refreshToken: string },
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  private async token(): Promise<string> {
    if (this.accessToken) return this.accessToken;
    const res = await this.fetchFn(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: this.creds.clientId,
        client_secret: this.creds.clientSecret,
        refresh_token: this.creds.refreshToken,
      }),
    });
    const body = (await res.json().catch(() => ({}))) as { access_token?: string; error?: string; error_description?: string };
    if (!res.ok || !body.access_token) {
      throw new DirectoryError(`Google rejected the stored credentials (${body.error_description ?? body.error ?? res.status}). Obtain a new refresh token.`);
    }
    return (this.accessToken = body.access_token);
  }

  private async get<T>(url: string): Promise<T> {
    const res = await this.fetchFn(url, { headers: { authorization: `Bearer ${await this.token()}` } });
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
      throw new DirectoryError(`Google API error ${res.status}${err.error?.message ? `: ${err.error.message}` : ''}`);
    }
    return (await res.json()) as T;
  }

  /** The group's resource name (`groups/<id>`), or an error when it does not exist or its members cannot be seen. */
  private async lookup(address: string): Promise<string> {
    const url = `${IDENTITY_API}/groups:lookup?groupKey.id=${encodeURIComponent(address)}`;
    try {
      const { name } = await this.get<{ name?: string }>(url);
      if (name) return name;
    } catch (err) {
      throw new DirectoryError(`Cannot read the mailing list ${address}: ${(err as Error).message}`);
    }
    throw new DirectoryError(`Mailing list ${address} was not found`);
  }

  private async collect(address: string, depth: number, seenGroups: Set<string>, out: Set<string>): Promise<void> {
    if (seenGroups.has(address) || depth > MAX_NESTING) return;
    seenGroups.add(address);
    const group = await this.lookup(address);
    let pageToken = '';
    do {
      const url = `${IDENTITY_API}/${group}/memberships?pageSize=1000${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
      const page = await this.get<{ memberships?: Membership[]; nextPageToken?: string }>(url);
      for (const m of page.memberships ?? []) {
        const id = m.preferredMemberKey?.id?.trim().toLowerCase();
        if (!id) continue;
        if (m.type === 'GROUP') await this.collect(id, depth + 1, seenGroups, out);
        else if ((m.type === undefined || m.type === 'USER') && EMAIL_RE.test(id)) out.add(id);
      }
      pageToken = page.nextPageToken ?? '';
    } while (pageToken);
  }

  /** Display names of the domain's users, best effort (empty when the directory is not readable). */
  private async loadNames(): Promise<Map<string, { first?: string; last?: string }>> {
    if (this.names) return this.names;
    const names = new Map<string, { first?: string; last?: string }>();
    try {
      let pageToken = '';
      for (let i = 0; i < MAX_USER_PAGES; i++) {
        const url =
          `${DIRECTORY_USERS_URL}?customer=my_customer&viewType=domain_public&maxResults=500` +
          `&fields=${encodeURIComponent('nextPageToken,users(primaryEmail,name(givenName,familyName))')}` +
          (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '');
        const page = await this.get<{ users?: Array<{ primaryEmail?: string; name?: { givenName?: string; familyName?: string } }>; nextPageToken?: string }>(url);
        for (const u of page.users ?? []) {
          if (u.primaryEmail) names.set(u.primaryEmail.toLowerCase(), { first: u.name?.givenName || undefined, last: u.name?.familyName || undefined });
        }
        pageToken = page.nextPageToken ?? '';
        if (!pageToken) break;
      }
    } catch {
      // Names are optional: without them mail merge falls back to a generic greeting.
    }
    return (this.names = names);
  }

  async expand(listAddress: string): Promise<DirectoryMember[]> {
    const emails = new Set<string>();
    await this.collect(listAddress.trim().toLowerCase(), 0, new Set(), emails);
    if (!emails.size) return [];
    const names = await this.loadNames();
    return [...emails].sort().map((email) => ({ email, firstName: names.get(email)?.first, lastName: names.get(email)?.last }));
  }
}

/** One entry per address; a name found for any occurrence is kept. */
export function mergeMembers(members: DirectoryMember[]): DirectoryMember[] {
  const merged = new Map<string, DirectoryMember>();
  for (const m of members) {
    const email = m.email.toLowerCase();
    const known = merged.get(email);
    merged.set(email, { email, firstName: known?.firstName ?? m.firstName, lastName: known?.lastName ?? m.lastName });
  }
  return [...merged.values()];
}

/** Expand every list and merge the results. */
export async function expandLists(provider: DirectoryProvider, lists: string[]): Promise<{ members: DirectoryMember[]; perList: Array<{ address: string; members: number }> }> {
  const all: DirectoryMember[] = [];
  const perList: Array<{ address: string; members: number }> = [];
  for (const address of lists) {
    const found = await provider.expand(address);
    perList.push({ address, members: found.length });
    all.push(...found);
  }
  return { members: mergeMembers(all), perList };
}

export async function listDirectoryLists(db: D1Database, newsletterId: string): Promise<string[]> {
  const { results } = await db
    .prepare('SELECT address FROM newsletter_directory_lists WHERE newsletter_id = ? ORDER BY address')
    .bind(newsletterId)
    .all<{ address: string }>();
  return (results ?? []).map((r) => r.address);
}

export interface SyncResult {
  members: number;
  deactivated: number;
}

/**
 * Make the newsletter's subscribers the given members. Everybody present is
 * active, confirmed and consenting to tracking (internal recipients have
 * implicit consent); everybody else who was active is marked unsubscribed.
 * Bounced and complained addresses stay suppressed. Refuses to run on an empty
 * member set so a broken lookup can never wipe the audience.
 */
export async function applyDirectoryMembers(db: D1Database, newsletterId: string, members: DirectoryMember[]): Promise<SyncResult> {
  if (!members.length) throw new DirectoryError('The mailing lists expand to no members', 'empty');
  const stamp = new Date().toISOString();
  for (let i = 0; i < members.length; i += SYNC_CHUNK) {
    const chunk = members.slice(i, i + SYNC_CHUNK).map((m) => ({ e: m.email.toLowerCase(), f: m.firstName ?? null, l: m.lastName ?? null }));
    await db
      .prepare(
        'INSERT INTO subscribers (newsletter_id, email, first_name, last_name, tracking_consent, tracking_consent_at, verified, status, token, source, directory_synced_at) ' +
          "SELECT ?1, json_extract(value, '$.e'), json_extract(value, '$.f'), json_extract(value, '$.l'), 1, datetime('now'), 1, 'active', lower(hex(randomblob(16))), 'directory', ?2 " +
          'FROM json_each(?3) WHERE true ' +
          "ON CONFLICT(newsletter_id, email) DO UPDATE SET source = 'directory', directory_synced_at = excluded.directory_synced_at, " +
          'verified = 1, confirm_token = NULL, tracking_consent = 1, tracking_consent_at = COALESCE(tracking_consent_at, excluded.tracking_consent_at), ' +
          'first_name = COALESCE(excluded.first_name, first_name), last_name = COALESCE(excluded.last_name, last_name), ' +
          "status = CASE WHEN status IN ('bounced','complained') THEN status ELSE 'active' END, " +
          "unsubscribed_at = CASE WHEN status IN ('bounced','complained') THEN unsubscribed_at ELSE NULL END",
      )
      .bind(newsletterId, stamp, JSON.stringify(chunk))
      .run();
  }
  const dropped = await db
    .prepare(
      "UPDATE subscribers SET status = 'unsubscribed', unsubscribed_at = datetime('now') " +
        "WHERE newsletter_id = ? AND status = 'active' AND NOT (source = 'directory' AND directory_synced_at = ?)",
    )
    .bind(newsletterId, stamp)
    .run();
  await db.prepare("UPDATE newsletters SET directory_synced_at = datetime('now') WHERE id = ?").bind(newsletterId).run();
  return { members: members.length, deactivated: dropped.meta?.changes ?? 0 };
}

/** Expand the newsletter's lists with `provider` and sync the result. */
export async function syncInternalSubscribers(db: D1Database, newsletterId: string, provider: DirectoryProvider): Promise<SyncResult> {
  const lists = await listDirectoryLists(db, newsletterId);
  if (!lists.length) throw new DirectoryError('No mailing list is configured for this internal newsletter', 'no_lists');
  return applyDirectoryMembers(db, newsletterId, (await expandLists(provider, lists)).members);
}

/**
 * Bring an internal newsletter's audience up to date; a no-op for external
 * ones. Returns null when the newsletter is external.
 */
export async function refreshInternalAudience(
  db: D1Database,
  env: DirectorySecrets,
  newsletterId: string,
  provider?: DirectoryProvider,
): Promise<SyncResult | null> {
  const row = await db.prepare('SELECT is_internal FROM newsletters WHERE id = ?').bind(newsletterId).first<{ is_internal: number }>();
  if (!row?.is_internal) return null;
  return syncInternalSubscribers(db, newsletterId, provider ?? googleProviderFromEnv(env));
}
