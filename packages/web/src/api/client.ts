import { ALL_CHANNELS, type AlertTriggerInput, type ApiResponse, type GrantEntry } from '@galvanigraph/core-models';
import { isPlainObject } from '@galvanigraph/core-util';
import { useAuthStore, type AuthUser } from '../stores/auth.store.js';
import { confirmIdentity } from '../stores/identity-check.store.js';
import { useNotificationStore } from '../stores/notification.store.js';
import { noticeAuditUnavailable } from '../lib/audit-unavailable.js';
import { signInSignal } from '../lib/sign-in-signal.js';

const BASE_URL = '/api/v1';

/** For the requests that renew or end a session. */
export const SESSION_REQUEST_TIMEOUT_MS = 30_000;

interface RefreshResult {
  readonly accessToken: string;
  /** Null when the answer carries no usable user; the stored one is kept. */
  readonly user: { readonly profile: AuthUser; readonly mustChangePassword: boolean } | null;
}

/**
 * A 5xx, a 429 or no answer says nothing about the session, so it keeps the
 * person signed in (#473). Any other refusal signs them out.
 */
type RefreshOutcome = RefreshResult | 'refused' | 'unavailable';

let refreshPromise: Promise<RefreshOutcome> | null = null;

interface FetchOptions {
  readonly method?: string;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
  readonly signal?: AbortSignal;
}

/**
 * Undefined when absent or malformed: the UI then treats permissions as
 * unscoped, and the server still judges each request (D-310).
 */
export function readGrants(value: unknown): GrantEntry[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const grants: GrantEntry[] = [];
  for (const g of value) {
    if (!isPlainObject(g) || typeof g['permission'] !== 'string') return undefined;
    const scope = g['scope'];
    const ok = scope === ALL_CHANNELS || (Array.isArray(scope) && scope.every((id) => typeof id === 'string'));
    if (!ok) return undefined;
    grants.push({ permission: g['permission'], scope } as GrantEntry);
  }
  return grants;
}

export function readRefreshedUser(value: unknown): RefreshResult['user'] {
  if (!isPlainObject(value)) return null;
  const { id, username, email, role, permissions, mustChangePassword } = value;
  if (typeof id !== 'string' || typeof username !== 'string' || typeof email !== 'string' || typeof role !== 'string') return null;
  if (!Array.isArray(permissions) || !permissions.every((p): p is string => typeof p === 'string')) return null;
  const grants = readGrants(value['grants']);
  const next = value['nextExpiryAt'];
  const nextExpiryAt = typeof next === 'string' && !Number.isNaN(Date.parse(next)) ? next : null;
  return {
    profile: { id, username, email, role, permissions, nextExpiryAt, ...(grants === undefined ? {} : { grants }) },
    mustChangePassword: mustChangePassword === true,
  };
}

/** Falls back to the flat permissions for a server that sends no grants. */
export function accessKey(user: AuthUser | null): string {
  if (!user) return '';
  const grants = user.grants?.map((g) => `${g.permission}=${g.scope === ALL_CHANNELS ? ALL_CHANNELS : [...g.scope].sort().join(',')}`).sort();
  return JSON.stringify(grants ?? [...user.permissions].sort());
}

/**
 * A refresh rotates the session, so another caller still holding the old token
 * (a socket mid-handshake) comes here too rather than signing out on the spot.
 * Null when there is no new token: signed out, or still signed in when the
 * server could not refresh.
 */
export async function refreshOrSignOut(): Promise<string | null> {
  const refreshed = await sharedRefresh();
  if (refreshed === 'unavailable') return null;
  if (refreshed !== 'refused') return refreshed.accessToken;
  useAuthStore.getState().clearAuth();
  return null;
}

/** After a single sign-on, which leaves the browser only the cookie of its new session. */
export async function completeSignIn(): Promise<'signed-in' | 'refused' | 'unavailable'> {
  const refreshed = await sharedRefresh();
  if (typeof refreshed === 'string') return refreshed;
  return refreshed.user ? 'signed-in' : 'unavailable';
}

/** The routes that answer 404 outside the caller's access. */
export function isChannelPath(path: string): boolean {
  return /^\/channels\/[0-9a-f-]{36}(\/|\?|$)/i.test(path);
}

/** At most one access check every 30 seconds, so a page of refused requests refreshes once. */
const ACCESS_CHECK_INTERVAL_MS = 30_000;
let lastAccessCheck = 0;

/** For tests. */
export function resetAccessCheck(): void {
  lastAccessCheck = 0;
}

/**
 * A 403 or 404 from a scoped route may mean the record is now outside the
 * caller's access rather than deleted; the layout then says "Your access
 * changed" so nobody recreates a channel they merely lost (D-310).
 */
export async function checkAccess(force = false): Promise<void> {
  const now = Date.now();
  if (!force && now - lastAccessCheck < ACCESS_CHECK_INTERVAL_MS) return;
  lastAccessCheck = now;
  const before = accessKey(useAuthStore.getState().user);
  const refreshed = await sharedRefresh();
  if (typeof refreshed === 'string' || !refreshed.user) return;
  if (accessKey(refreshed.user.profile) !== before) useAuthStore.getState().setAccessChanged(new Date().toISOString());
}

function sharedRefresh(): Promise<RefreshOutcome> {
  refreshPromise ??= renew().finally(() => { refreshPromise = null; });
  return refreshPromise;
}

/**
 * The sign-in can end while its refresh is on the way, also by another tab. The
 * answer must not sign it in again, and nobody but this tab can end the session it opened.
 */
async function renew(): Promise<RefreshOutcome> {
  const signIn = signInSignal();
  const refreshed = await refreshSession();
  if (!signIn.aborted) {
    if (typeof refreshed !== 'string') applyRefresh(refreshed);
    return refreshed;
  }
  if (typeof refreshed !== 'string') void endSessionOf(refreshed.accessToken);
  return 'unavailable';
}

/**
 * For a token this tab no longer signs in with. Without the refresh cookie, which
 * may be the next person's by now.
 */
export async function endSessionOf(accessToken: string): Promise<void> {
  let ended = false;
  try {
    const response = await fetch(`${BASE_URL}/auth/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}` },
      credentials: 'omit',
      signal: AbortSignal.timeout(SESSION_REQUEST_TIMEOUT_MS),
    });
    // Refused: the session had ended already.
    ended = response.ok || response.status === 401 || response.status === 403;
  } catch {
    // Not ended, as far as this tab can tell.
  }
  if (!ended) {
    useNotificationStore.getState().notify('The session of one of this browser\'s tabs may still be open until it expires: the server did not end it.', 'error');
  }
}

async function refreshSession(): Promise<RefreshOutcome> {
  let response: Response;
  try {
    response = await fetch(`${BASE_URL}/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      signal: AbortSignal.timeout(SESSION_REQUEST_TIMEOUT_MS),
    });
  } catch {
    return 'unavailable';
  }
  if (response.status === 429 || response.status >= 500) return 'unavailable';
  if (!response.ok) return 'refused';

  try {
    const json: unknown = await response.json();
    if (!isPlainObject(json) || json['success'] !== true || !isPlainObject(json['data'])) return 'refused';
    const { accessToken, user } = json['data'];
    if (typeof accessToken !== 'string') return 'refused';
    return { accessToken, user: readRefreshedUser(user) };
  } catch {
    return 'refused';
  }
}

/** The refresh carries the user's current role and permissions, so a role change shows at the next refresh (#219). */
function applyRefresh(refreshed: RefreshResult): void {
  const store = useAuthStore.getState();
  if (refreshed.user) {
    store.setAuth(refreshed.user.profile, refreshed.accessToken, refreshed.user.mustChangePassword);
  } else {
    store.setAccessToken(refreshed.accessToken);
  }
}

const NEEDS_IDENTITY = 'REAUTH_REQUIRED';

/** A change that needs the person to prove who they are asks them, and is then sent once more (D-631). */
export async function apiFetch<T>(path: string, options: FetchOptions = {}): Promise<ApiResponse<T>> {
  const signIn = signInSignal();
  const answer = await send<T>(path, options, signIn);
  if (answer.success || answer.error.code !== NEEDS_IDENTITY) return answer;
  if (await confirmIdentity(signIn)) return send<T>(path, options, signIn);
  return { success: false, error: { code: NEEDS_IDENTITY, message: 'This was not done: it needs you to confirm that it is you.' } };
}

/** A 401 that a new token helps. The one that asks for the person's identity is not about the token. */
async function tokenRefused(response: Response): Promise<boolean> {
  if (response.status !== 401) return false;
  const body: unknown = await response.clone().json().catch(() => null);
  return !(isPlainObject(body) && isPlainObject(body['error']) && body['error']['code'] === NEEDS_IDENTITY);
}

async function send<T>(path: string, options: FetchOptions, signIn: AbortSignal): Promise<ApiResponse<T>> {
  const { method = 'GET', body, headers = {}, signal } = options;

  const makeRequest = async (token: string | null): Promise<Response> => {
    const requestHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
      ...headers,
    };

    if (token) {
      requestHeaders['Authorization'] = `Bearer ${token}`;
    }

    const init: RequestInit = {
      method,
      headers: requestHeaders,
      signal: signal ? AbortSignal.any([signIn, signal]) : signIn,
    };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
    }

    return fetch(`${BASE_URL}${path}`, init);
  };

  const token = useAuthStore.getState().accessToken;
  let response = await makeRequest(token);

  if (token && await tokenRefused(response) && !signIn.aborted) {
    // A refresh that finished while this request was in flight rotated the session
    // and stored a new token: try that first rather than rotating again.
    const current = useAuthStore.getState().accessToken;
    if (current && current !== token) {
      response = await makeRequest(current);
    }
  }

  if (token && await tokenRefused(response)) {
    const refreshedToken = signIn.aborted ? null : await refreshOrSignOut();

    if (refreshedToken && !signIn.aborted) {
      response = await makeRequest(refreshedToken);
    } else if (!useAuthStore.getState().isAuthenticated) {
      return {
        success: false,
        error: { code: 'UNAUTHORIZED', message: 'Session expired. Please log in again.' },
      };
    } else if (signIn.aborted) {
      return {
        success: false,
        error: { code: 'UNAUTHORIZED', message: 'This was started under an earlier sign-in and was not done.' },
      };
    } else {
      return {
        success: false,
        error: { code: 'UNAVAILABLE', message: 'The server could not renew your session. Try again shortly.' },
      };
    }
  }

  if (!response.ok && response.status !== 401) {
    // A channel outside the caller's access answers 404, so a missing channel may be
    // access that changed; check in the background. Only for a channel route: a 403
    // for a permission the user never held is not news, and every refresh rotates
    // the session, which a page leaving mid-refresh can turn into a sign-out.
    if (response.status === 404 && token && isChannelPath(path)) void checkAccess();
    try {
      const errorJson = (await response.json()) as ApiResponse<T>;
      // A body without the usual error object still keeps the server's message.
      if (!errorJson.success) noticeAuditUnavailable((errorJson as { error?: { code?: string } }).error?.code);
      return errorJson;
    } catch {
      signIn.throwIfAborted();
      return {
        success: false,
        error: {
          // A proxy that answers 4xx did not pass the request on (413 for a body that is too large).
          code: response.status >= 500 ? 'NETWORK_ERROR' : 'REFUSED',
          message: `Request failed with status ${String(response.status)}`,
        },
      };
    }
  }

  // 204 No Content has no body.
  if (response.status === 204) {
    return { success: true, data: undefined as T };
  }

  try {
    const json: unknown = await response.json();
    return json as ApiResponse<T>;
  } catch {
    signIn.throwIfAborted();
    return {
      success: false,
      error: { code: 'PARSE_ERROR', message: 'Failed to parse server response' },
    };
  }
}

export interface UserSummary {
  readonly id: string;
  readonly username: string;
  readonly email: string;
  readonly firstName: string | null;
  readonly lastName: string | null;
  /** The held role names joined. */
  readonly role: string;
  /** The role names the user holds; absent from servers before roles were rows. */
  readonly roles?: readonly string[];
  readonly enabled: boolean;
  /** False: they sign in by single sign-on only. */
  readonly hasPassword: boolean;
  readonly lastLoginAt: string | null;
  readonly createdAt: string;
}

export interface UserDetail extends UserSummary {
  readonly description: string | null;
  readonly failedLoginAttempts: number;
  readonly lockedUntil: string | null;
  readonly updatedAt: string;
}

/** The admin role is locked and holds every permission. */
export interface RoleSummary {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly builtIn: boolean;
  readonly admin: boolean;
  readonly permissions: readonly string[];
  /** Users holding the role through a live assignment. */
  readonly holders: number;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CodeTemplateLibrary {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly revision: number;
  readonly templateCount: number;
  /** The channels whose scripts get the library's templates, as far as the reader may see; null: every channel. */
  readonly channelIds?: readonly string[] | null;
  /** Links outside the reader's access, left out of `channelIds`. */
  readonly outsideScopeCount?: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CodeTemplateDetail {
  readonly id: string;
  readonly libraryId: string;
  readonly name: string;
  readonly description: string | null;
  readonly type: string;
  readonly language: string;
  readonly code: string;
  readonly contexts: ReadonlyArray<string>;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AlertActionDetail {
  readonly id: string;
  readonly actionType: string;
  readonly recipients: ReadonlyArray<string>;
  readonly properties: Record<string, unknown> | null;
}

/** The last delivery of an action, which did not arrive. */
export interface AlertFailure {
  readonly actionId: string;
  readonly at: string;
  readonly attempts: number;
  readonly error: string;
}

export interface AlertSummary {
  /** The latest last. */
  readonly failures: readonly AlertFailure[];
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly enabled: boolean;
  readonly triggerType: string;
  readonly revision: number;
  readonly channelCount: number;
  readonly actionCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AlertDetail extends AlertSummary {
  readonly trigger: AlertTriggerInput;
  readonly channelIds: ReadonlyArray<string>;
  readonly actions: ReadonlyArray<AlertActionDetail>;
  readonly subjectTemplate: string | null;
  readonly bodyTemplate: string | null;
  readonly reAlertIntervalMs: number | null;
  readonly maxAlerts: number | null;
}

export interface AlertListResult {
  readonly data: readonly AlertSummary[];
  readonly pagination: {
    readonly page: number;
    readonly pageSize: number;
    readonly total: number;
    readonly totalPages: number;
  };
}

export interface EventSummary {
  readonly id: number;
  readonly level: string;
  readonly name: string;
  readonly outcome: string;
  readonly userId: string | null;
  readonly channelId: string | null;
  readonly ipAddress: string | null;
  readonly createdAt: string;
}

export interface EventDetail extends EventSummary {
  readonly serverId: string | null;
  readonly attributes: Record<string, unknown> | null;
}

export interface EventListResult {
  readonly data: readonly EventSummary[];
  readonly pagination: {
    readonly page: number;
    readonly pageSize: number;
    readonly total: number;
    readonly totalPages: number;
  };
}

export interface AuditEntry {
  readonly id: number;
  readonly occurredAt: string;
  readonly action: string;
  readonly outcome: string;
  readonly userId: string | null;
  readonly channelId: string | null;
  readonly ipAddress: string | null;
  readonly attributes: Record<string, unknown> | null;
}

export interface AuditListResult {
  readonly data: readonly AuditEntry[];
  readonly pagination: {
    readonly page: number;
    readonly pageSize: number;
    readonly total: number;
    readonly totalPages: number;
  };
}

export interface SettingDetail {
  readonly id: string;
  readonly key: string;
  readonly value: string | null;
  readonly revision: number;
  readonly type: string;
  readonly description: string | null;
  readonly category: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface GlobalScriptsData {
  readonly deploy: string;
  readonly undeploy: string;
  readonly preprocessor: string;
  readonly postprocessor: string;
  /** The language each script is written in; absent from older servers, which read as JavaScript. */
  readonly languages?: Readonly<Record<'deploy' | 'undeploy' | 'preprocessor' | 'postprocessor', string>>;
  readonly revisions: Readonly<Record<'deploy' | 'undeploy' | 'preprocessor' | 'postprocessor', number>>;
}

export const api = {
  get: <T>(path: string, signal?: AbortSignal): Promise<ApiResponse<T>> =>
    apiFetch<T>(path, signal ? { signal } : {}),

  post: <T>(path: string, body: unknown, signal?: AbortSignal): Promise<ApiResponse<T>> =>
    apiFetch<T>(path, signal ? { method: 'POST', body, signal } : { method: 'POST', body }),

  put: <T>(path: string, body: unknown, signal?: AbortSignal): Promise<ApiResponse<T>> =>
    apiFetch<T>(path, signal ? { method: 'PUT', body, signal } : { method: 'PUT', body }),

  patch: <T>(path: string, body: unknown, signal?: AbortSignal): Promise<ApiResponse<T>> =>
    apiFetch<T>(path, signal ? { method: 'PATCH', body, signal } : { method: 'PATCH', body }),

  delete: <T>(path: string, signal?: AbortSignal): Promise<ApiResponse<T>> =>
    apiFetch<T>(path, signal ? { method: 'DELETE', signal } : { method: 'DELETE' }),
} as const;
