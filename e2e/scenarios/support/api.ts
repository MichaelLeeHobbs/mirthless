// Every call fails the scenario on a non-2xx with the response body, so a failing scenario says why.

import { expect, request, type APIRequestContext } from '@playwright/test';
import { acceptMirthDraft, isOpenMirthDraft, mirthDraftText, readMirthDraft } from '../../../packages/core-models/src/scripting/mirth-draft.js';
import { INTEGRATION_WAIT_MS } from '../../../packages/server/test/time-budgets.js';

export const API_BASE = 'http://localhost:3100/api/v1';
export const ADMIN = { username: 'admin', password: 'Admin123!' } as const;

interface Envelope<T> { readonly success: boolean; readonly data: T }

export interface ConnectorSummary {
  readonly metaDataId: number;
  readonly connectorName: string | null;
  readonly status: string;
  readonly sendAttempts: number;
}

export interface MessageSummary {
  readonly messageId: number;
  readonly processed: boolean;
  readonly connectors: readonly ConnectorSummary[];
}

export interface ConnectorDetail extends ConnectorSummary {
  readonly content: Readonly<Record<string, string | undefined>>;
}

export interface MessageDetail {
  readonly messageId: number;
  readonly connectors: readonly ConnectorDetail[];
}

export interface ImportResult {
  readonly convertResult: { readonly channels: ReadonlyArray<{ readonly id: string; readonly name: string }>; readonly warnings: readonly string[]; readonly holds: Readonly<Record<string, readonly string[]>> };
  readonly importResult: { readonly created: number; readonly updated: number; readonly skipped: number; readonly errors: readonly unknown[] };
}

/** What an operator does with a draft. The scripts of a fixture are in GalvaniGraph's API already, as if rewritten, unless its scenario is about the conversion. */
const REWRITTEN = (draft: string): string => {
  const { original } = readMirthDraft(draft)!;
  return acceptMirthDraft(mirthDraftText({ script: original, notes: [], original }));
};

export class Api {
  private constructor(readonly ctx: APIRequestContext) {}

  static async login(): Promise<Api> {
    const loginCtx = await request.newContext({ timeout: INTEGRATION_WAIT_MS });
    const res = await loginCtx.post(`${API_BASE}/auth/login`, { data: ADMIN });
    expect(res.ok(), `admin login failed: ${String(res.status())}`).toBeTruthy();
    const { accessToken } = (await res.json() as Envelope<{ accessToken: string }>).data;
    await loginCtx.dispose();
    // The client idles while it waits on messages, and a reused keep-alive socket the server is
    // closing fails with ECONNRESET (#126, #203), so each request gets its own.
    const ctx = await request.newContext({
      extraHTTPHeaders: { Authorization: `Bearer ${accessToken}`, Connection: 'close' },
      timeout: INTEGRATION_WAIT_MS,
    });
    return new Api(ctx);
  }

  private readonly touched = new Set<string>();

  /** Undeploys every channel this client deployed, freeing its ports. */
  async dispose(): Promise<void> {
    for (const id of this.touched) await this.undeploy(id);
    await this.ctx.dispose();
  }

  async get<T>(path: string): Promise<T> {
    const res = await this.ctx.get(`${API_BASE}${path}`);
    expect(res.ok(), `GET ${path} -> ${String(res.status())}: ${await res.text()}`).toBeTruthy();
    return (await res.json() as Envelope<T>).data;
  }

  async post<T>(path: string, data?: unknown): Promise<T> {
    const res = await this.ctx.post(`${API_BASE}${path}`, { data: data ?? {} });
    expect(res.ok(), `POST ${path} -> ${String(res.status())}: ${await res.text()}`).toBeTruthy();
    return (await res.json() as Envelope<T>).data;
  }

  async put<T>(path: string, data: unknown): Promise<T> {
    const res = await this.ctx.put(`${API_BASE}${path}`, { data });
    expect(res.ok(), `PUT ${path} -> ${String(res.status())}: ${await res.text()}`).toBeTruthy();
    return (await res.json() as Envelope<T>).data;
  }

  async importMirth(xml: string): Promise<ImportResult> {
    const result = await this.post<ImportResult>('/channels/import/mirth', { xml, collisionMode: 'OVERWRITE', dryRun: false });
    expect(result.importResult.errors, `import errors: ${JSON.stringify(result.importResult.errors)}`).toHaveLength(0);
    return result;
  }

  /** Accepts the drafts of a channel, and enables it if they were all that kept it off. */
  async acceptDrafts(channelId: string, holds: readonly string[], finish: (draft: string) => string = acceptMirthDraft): Promise<void> {
    const file = await this.get<{ channels: ReadonlyArray<{ description: string | null }> }>(`/channels/${channelId}/export`);
    const accepted = JSON.parse(JSON.stringify(file), (_key, value: unknown) => (typeof value === 'string' && isOpenMirthDraft(value) ? finish(value) : value)) as object;
    const { errors } = await this.post<{ errors: readonly unknown[] }>('/channels/import', { ...accepted, collisionMode: 'OVERWRITE' });
    expect(errors).toEqual([]);
    const wasEnabled = file.channels[0]?.description?.includes('Imported disabled from Mirth') === true;
    if (!wasEnabled || holds.length !== 1) return;
    const res = await this.ctx.patch(`${API_BASE}/channels/${channelId}/enabled`, { data: { enabled: true } });
    expect(res.ok(), `enabling ${channelId} -> ${await res.text()}`).toBeTruthy();
  }

  /** Looks at every channel, where `/channels` gives a page of them (#581). */
  async findChannel(name: string): Promise<string | undefined> {
    const all = await this.get<Array<{ channelId: string; channelName: string }>>('/channels/statistics');
    return all.find((c) => c.channelName === name)?.channelId;
  }

  async channelId(name: string): Promise<string> {
    const found = await this.findChannel(name);
    expect(found, `channel "${name}" not found after import`).toBeTruthy();
    return found!;
  }

  async deployAndStart(channelId: string): Promise<void> {
    this.touched.add(channelId);
    await this.post(`/channels/${channelId}/deploy`);
    const status = await this.get<{ state: string }>(`/channels/${channelId}/status`);
    if (status.state !== 'STARTED') await this.post(`/channels/${channelId}/start`);
    await expect.poll(async () => (await this.get<{ state: string }>(`/channels/${channelId}/status`)).state)
      .toBe('STARTED');
  }

  async importAndDeploy(xml: string, names: readonly string[]): Promise<Record<string, string>> {
    const { convertResult } = await this.importMirth(xml);
    for (const { id } of convertResult.channels) await this.acceptDrafts(id, convertResult.holds[id] ?? [], REWRITTEN);
    const ids: Record<string, string> = {};
    for (const name of names) {
      const id = await this.channelId(name);
      await this.undeploy(id);
      ids[name] = id;
    }
    for (const name of names) await this.deployAndStart(ids[name]!);
    return ids;
  }

  // Unchecked: stop and undeploy fail on a channel that is not deployed.
  async undeploy(channelId: string): Promise<void> {
    await this.ctx.post(`${API_BASE}/channels/${channelId}/stop`);
    await this.ctx.post(`${API_BASE}/channels/${channelId}/undeploy`);
  }

  async messages(channelId: string, query = ''): Promise<{ items: MessageSummary[]; total: number }> {
    return this.get(`/channels/${channelId}/messages?pageSize=100${query}`);
  }

  async message(channelId: string, messageId: number): Promise<MessageDetail> {
    return this.get(`/channels/${channelId}/messages/${String(messageId)}`);
  }

  async setConfig(category: string, name: string, value: string): Promise<void> {
    await this.put(`/config-map/${encodeURIComponent(category)}/${encodeURIComponent(name)}`, { value });
  }
}
