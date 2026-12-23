// Code template libraries back in from files for Git (D-624), over the API.

import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import {
  apiCall, closeServer, describeIntegration, insertTestGroup, listen, loadServerModules, userWithRole, type ServerModules, type TestUser,
} from './_setup.js';
import { changedTar, filesOf } from '../tar-files.js';

interface Row {
  readonly library: string;
  readonly template: string | null;
  readonly code: string | null;
}

describeIntegration('importing code template libraries from files (real Postgres)', () => {
  let mods: ServerModules;
  let server: Server;
  let base: string;
  let admin: TestUser;
  let developer: TestUser;
  let group: string;
  const RUN = `itest libraries ${randomUUID().slice(0, 8)}`;
  const [A, B] = [`${RUN} A`, `${RUN} B`];
  /** No channel has it: a library may link to one that is not here yet. */
  const CHANNEL = randomUUID();

  const headers = (who: TestUser): Record<string, string> => ({ authorization: `Bearer ${who.token}`, 'content-type': 'application/x-tar' });

  /** Those of this suite only. */
  async function exported(): Promise<Buffer> {
    const res = await fetch(`${base}/api/v1/code-templates/export/files`, { headers: headers(admin) });
    expect(res.status).toBe(200);
    return changedTar(Buffer.from(await res.arrayBuffer()), (path, text) => (path.includes(RUN.replaceAll(' ', '-')) ? text : undefined));
  }

  async function send(who: TestUser, tar: Buffer, collisionMode = 'OVERWRITE'): Promise<{ readonly status: number; readonly data: unknown; readonly error: string | undefined }> {
    const res = await fetch(`${base}/api/v1/code-templates/import/files?collisionMode=${collisionMode}`, { method: 'POST', headers: headers(who), body: new Uint8Array(tar) });
    const json = await res.json() as { data?: unknown; error?: { message: string } };
    return { status: res.status, data: json.data, error: json.error?.message };
  }

  async function create(name: string, channelIds: readonly string[] | null, templates: Readonly<Record<string, string>>): Promise<string> {
    const library = await apiCall(base, admin.token, 'POST', '/code-templates/libraries', { name, channelIds });
    const { id } = library.json.data as { id: string };
    for (const [template, code] of Object.entries(templates)) {
      expect((await apiCall(base, admin.token, 'POST', '/code-templates', { libraryId: id, name: template, type: 'FUNCTION', code, contexts: ['SOURCE_RECEIVER'] })).status).toBe(201);
    }
    return id;
  }

  async function rows(): Promise<readonly Row[]> {
    return (await mods.pool.query<Row>(
      `SELECT l.name AS library, t.name AS template, t.code FROM code_template_libraries l LEFT JOIN code_templates t ON t.library_id = l.id
        WHERE l.name LIKE $1 ORDER BY l.name, t.name`, [`${RUN}%`])).rows;
  }

  const removeAll = async (): Promise<void> => { await mods.pool.query('DELETE FROM code_template_libraries WHERE name LIKE $1', [`${RUN}%`]); };

  const done = (counts: object): object => ({ status: 200, error: undefined, data: { created: 0, updated: 0, skipped: 0, errors: [], notices: [], ...counts } });

  beforeAll(async () => {
    process.env['API_RATE_LIMIT_MAX'] = '1000000';
    mods = await loadServerModules();
    admin = await userWithRole(mods.pool, 'admin', null);
    group = await insertTestGroup(mods.pool);
    developer = await userWithRole(mods.pool, 'developer', null);
    ({ server, base } = await listen((await import('../../src/app.js')).default));
  });

  beforeEach(async () => {
    await create(A, null, { one: 'function one() {}', two: 'function two() {}' });
    await create(B, [CHANNEL], { three: 'function three() {}' });
  });

  afterEach(removeAll);

  afterAll(async () => {
    await closeServer(server);
    await mods.pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [[admin.id, developer.id]]);
    await mods.pool.query('DELETE FROM channel_groups WHERE id = $1', [group]);
    await mods.pool.end();
  });

  it('makes the libraries again on a server that has never had them, and exports the same bytes from there', async () => {
    const before = await exported();
    await removeAll();
    expect(await send(admin, before)).toEqual(done({ created: 2 }));
    expect((await exported()).equals(before)).toBe(true);
    expect(await send(admin, before)).toEqual(done({ updated: 2 }));
    expect((await exported()).equals(before)).toBe(true);
  });

  it('writes what the files say, and names a template that they no longer have', async () => {
    const edited = await changedTar(await exported(), (path, text) => {
      if (path.endsWith('/two.js')) return undefined;
      if (path.endsWith('/one.js')) return 'function one() { return 1; }\n';
      if (!path.includes('-a-') || !path.endsWith('library.json')) return text;
      const json = JSON.parse(text) as { templates: ReadonlyArray<{ name: string }> };
      return JSON.stringify({ ...json, templates: json.templates.filter((t) => t.name !== 'two') });
    });
    expect(await send(admin, edited)).toEqual(done({ updated: 2, notices: [`Template "two" was removed from the library "${A}": the file does not have it`] }));
    expect(await rows()).toEqual([{ library: A, template: 'one', code: 'function one() { return 1; }' }, { library: B, template: 'three', code: 'function three() {}' }]);
    const revisions = await mods.pool.query('SELECT revision FROM code_templates WHERE name = $1 AND code LIKE $2', ['one', '%return 1%']);
    expect(revisions.rows).toEqual([{ revision: 2 }]);
  });

  it('takes libraries that have swapped names, and a template that has moved between them', async () => {
    const tar = await exported();
    const jsons = Object.entries(await filesOf(tar)).filter(([path]) => path.endsWith('library.json')).map(([, text]) => JSON.parse(text) as { templates: { name: string }[] });
    const one = jsons.flatMap((j) => j.templates).find((t) => t.name === 'one')!;
    const swapped = await changedTar(tar, (path, text) => {
      if (!path.endsWith('library.json')) return path.endsWith('/one.js') ? undefined : text;
      const json = JSON.parse(text) as { name: string; templates: { name: string }[] };
      return JSON.stringify(json.name === A
        ? { ...json, name: B, templates: json.templates.filter((t) => t.name !== 'one') }
        : { ...json, name: A, templates: [...json.templates, { ...one, code: 'function one() {}' }] });
    });
    // Channels can link to one of the two only, so to move a template takes it from some.
    expect(await send(developer, swapped)).toMatchObject({ status: 403, error: expect.stringContaining('code_templates:delete') as string });
    expect(await send(admin, swapped)).toEqual(done({ updated: 2, notices: [expect.stringContaining(`"one" has moved from the library "${B}" to "${A}"`)] }));
    expect((await rows()).map((r) => [r.library, r.template])).toEqual([[A, 'one'], [A, 'three'], [B, 'two']]);
  });

  it('replaces a library of the same name that was made here by hand, so that both servers export the same', async () => {
    const before = await exported();
    await removeAll();
    await create(A, null, { mine: 'function mine() {}', one: 'function one() { return 2; }' });
    expect(await send(admin, before, 'SKIP')).toEqual(done({ created: 1, skipped: 1 }));
    expect((await rows())[0]).toMatchObject({ library: A, template: 'mine' });
    expect(await send(admin, before)).toEqual(done({ updated: 2, notices: expect.arrayContaining([expect.stringContaining('"mine" was removed'), expect.stringContaining('"one" of the library')]) as string[] }));
    expect((await exported()).equals(before)).toBe(true);
  });

  it('skips a library whose name is here, also when the file gives that one another name', async () => {
    const tar = await exported();
    await removeAll();
    await create(A, null, {});
    const { rows: [here] } = await mods.pool.query<{ id: string }>('SELECT id FROM code_template_libraries WHERE name = $1', [A]);
    const renamed = await changedTar(tar, (path, text) => {
      if (path.includes('-a-') || !path.endsWith('library.json')) return text;
      return JSON.stringify({ ...JSON.parse(text) as object, id: here!.id });
    });
    expect(await send(admin, renamed, 'SKIP')).toEqual(done({ skipped: 2 }));
    expect((await rows()).map((r) => r.library)).toEqual([A]);
  });

  it('writes nothing when one library cannot be written', async () => {
    const tar = await exported();
    const before = await rows();
    const refusal = async (who: TestUser, change: (path: string, text: string) => string | undefined): Promise<readonly [number, string | undefined]> => {
      const { status, error } = await send(who, await changedTar(tar, change));
      expect(await rows()).toEqual(before);
      return [status, error];
    };
    expect(await refusal(admin, (path, text) => (path.endsWith('/three.js') ? 'function {' : text))).toEqual([400, expect.stringContaining('"three"')]);
    const { rows: [one] } = await mods.pool.query<{ id: string }>('SELECT t.id FROM code_templates t JOIN code_template_libraries l ON l.id = t.library_id WHERE l.name = $1 AND t.name = $2', [A, 'one']);
    expect(await refusal(admin, (path, text) => {
      if (path.includes('-a-') || !path.endsWith('library.json')) return path.includes('-a-') ? undefined : text;
      const json = JSON.parse(text) as { templates: readonly object[] };
      return JSON.stringify({ ...json, templates: json.templates.map((t) => ({ ...t, id: one!.id })) });
    })).toEqual([409, expect.stringContaining(`is in the library "${A}" here`)]);
    // A developer may write a template, and not delete one.
    expect(await refusal(developer, (path, text) => (path.endsWith('/three.js') ? undefined : path.includes('-b-') ? JSON.stringify({ ...JSON.parse(text) as object, templates: [] }) : text)))
      .toEqual([403, expect.stringContaining('code_templates:delete')]);
    expect((await send(admin, tar, 'CREATE_NEW')).status).toBe(400);
  });

  it('is refused for someone who may not change every channel that a library reaches', async () => {
    const tar = await exported();
    const scoped = await userWithRole(mods.pool, 'channel-deployer', [group]);
    try {
      expect(await send(scoped, tar)).toMatchObject({ status: 403 });
      await removeAll();
      expect(await send(scoped, tar)).toMatchObject({ status: 403 });
      expect(await rows()).toEqual([]);
    } finally {
      await mods.pool.query('DELETE FROM users WHERE id = $1', [scoped.id]);
    }
  });
});
