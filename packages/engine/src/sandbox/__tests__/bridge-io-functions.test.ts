import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { VmSandboxExecutor, DEFAULT_EXECUTION_OPTIONS, type ExecutionOptions, type CompiledScript } from '../sandbox-executor.js';
import { createSandboxContext, type SandboxContext } from '../sandbox-context.js';
import { isRefusedCall, RefusedCallError } from '../bridge-functions.js';

function makeScript(code: string): CompiledScript {
  return { code };
}

function makeOptions(overrides?: Partial<ExecutionOptions>): ExecutionOptions {
  return { ...DEFAULT_EXECUTION_OPTIONS, ...overrides };
}

function makeContext(overrides?: Partial<SandboxContext>): SandboxContext {
  const base = createSandboxContext('test msg', 'raw data');
  return { ...base, ...overrides };
}

describe('Bridge IO Functions', () => {
  describe('httpFetch', () => {
    let executor: VmSandboxExecutor;
    const mockHttpFetch = vi.fn();

    beforeEach(() => {
      mockHttpFetch.mockReset();
      executor = new VmSandboxExecutor({ httpFetch: mockHttpFetch });
    });

    afterEach(() => {
      executor.dispose();
    });

    it('calls httpFetch with URL and options', async () => {
      mockHttpFetch.mockResolvedValue({
        status: 200,
        statusText: 'OK',
        headers: { 'content-type': 'application/json' },
        body: '{"result": true}',
      });

      const script = makeScript('return await httpFetch("https://api.example.com/data", { method: "GET" });');
      const result = await executor.execute(script, makeContext(), makeOptions());

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const fetched = result.value.returnValue as Record<string, unknown>;
      expect(fetched['status']).toBe(200);
      expect(fetched['body']).toBe('{"result": true}');
    });

    it('gives the script why a body could not be read as it was sent (#758)', async () => {
      mockHttpFetch.mockResolvedValue({ status: 200, statusText: 'OK', headers: {}, body: 'M\ufffdl', charsetError: 'it is not valid utf-8' });

      const result = await executor.execute(makeScript('return (await httpFetch("https://api.example.com/data")).charsetError;'), makeContext(), makeOptions());

      expect(result.value?.returnValue).toBe('it is not valid utf-8');
    });

    it('blocks requests to private IP ranges (127.x)', async () => {
      const script = makeScript('return await httpFetch("http://127.0.0.1:8080/api");');
      const result = await executor.execute(script, makeContext(), makeOptions());

      expect(result.ok).toBe(false);
    });

    it('lets a script reach a private host the administrator has allowed', async () => {
      executor.dispose();
      mockHttpFetch.mockResolvedValue({ status: 200, statusText: 'OK', headers: {}, body: '' });
      executor = new VmSandboxExecutor({ httpFetch: mockHttpFetch, httpAllowedHosts: ['10.0.0.1'] });
      const allowed = await executor.execute(makeScript('return (await httpFetch("http://10.0.0.1/api")).status;'), makeContext(), makeOptions());
      const other = await executor.execute(makeScript('return await httpFetch("http://10.0.0.2/api");'), makeContext(), makeOptions());

      expect(allowed.ok).toBe(true);
      expect(other.ok).toBe(false);
    });

    it('blocks requests to private IP ranges (10.x)', async () => {
      const script = makeScript('return await httpFetch("http://10.0.0.1/api");');
      const result = await executor.execute(script, makeContext(), makeOptions());

      expect(result.ok).toBe(false);
    });

    it('blocks requests to private IP ranges (192.168.x)', async () => {
      const script = makeScript('return await httpFetch("http://192.168.1.1/api");');
      const result = await executor.execute(script, makeContext(), makeOptions());

      expect(result.ok).toBe(false);
    });

    it('blocks requests to localhost', async () => {
      const script = makeScript('return await httpFetch("http://localhost:3000/api");');
      const result = await executor.execute(script, makeContext(), makeOptions());

      expect(result.ok).toBe(false);
    });

    it('allows requests to public IPs', async () => {
      mockHttpFetch.mockResolvedValue({
        status: 200, statusText: 'OK', headers: {}, body: 'ok',
      });

      const script = makeScript('return await httpFetch("https://api.example.com/data");');
      const result = await executor.execute(script, makeContext(), makeOptions());

      expect(result.ok).toBe(true);
      expect(mockHttpFetch).toHaveBeenCalledWith('https://api.example.com/data', {});
    });

    it('passes default empty options when none provided', async () => {
      mockHttpFetch.mockResolvedValue({
        status: 200, statusText: 'OK', headers: {}, body: '',
      });

      const script = makeScript('return await httpFetch("https://example.com");');
      const result = await executor.execute(script, makeContext(), makeOptions());

      expect(result.ok).toBe(true);
      expect(mockHttpFetch).toHaveBeenCalledWith('https://example.com', {});
    });
  });

  describe('dbQuery', () => {
    let executor: VmSandboxExecutor;
    const mockDbQuery = vi.fn();

    beforeEach(() => {
      mockDbQuery.mockReset();
      executor = new VmSandboxExecutor({ dbQuery: mockDbQuery });
    });

    afterEach(() => {
      executor.dispose();
    });

    it('executes parameterized query and returns rows', async () => {
      mockDbQuery.mockResolvedValue([
        { id: 1, name: 'Alice' },
        { id: 2, name: 'Bob' },
      ]);

      const script = makeScript('return await dbQuery("reporting-db", "SELECT * FROM users WHERE id = $1", [1]);');
      const result = await executor.execute(script, makeContext(), makeOptions());

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const rows = result.value.returnValue as readonly Record<string, unknown>[];
      expect(rows).toHaveLength(2);
      expect(rows[0]!['name']).toBe('Alice');
    });

    it('passes empty params when none provided', async () => {
      mockDbQuery.mockResolvedValue([]);

      const script = makeScript('return await dbQuery("reporting-db", "SELECT 1");');
      const result = await executor.execute(script, makeContext(), makeOptions());

      expect(result.ok).toBe(true);
      expect(mockDbQuery).toHaveBeenCalledWith('reporting-db', 'SELECT 1', []);
    });

    it('propagates query errors', async () => {
      mockDbQuery.mockRejectedValue(new Error('Connection refused'));

      const script = makeScript('return await dbQuery("reporting-db", "SELECT 1");');
      const result = await executor.execute(script, makeContext(), makeOptions());

      expect(result.ok).toBe(false);
    });
  });

  describe('routeMessage', () => {
    let executor: VmSandboxExecutor;
    const mockRouteMessage = vi.fn();

    beforeEach(() => {
      mockRouteMessage.mockReset();
      executor = new VmSandboxExecutor({ routeMessage: mockRouteMessage });
    });

    afterEach(() => {
      executor.dispose();
    });

    it('routes message to channel by name', async () => {
      mockRouteMessage.mockResolvedValue({ success: true, response: 'ACK' });

      const script = makeScript('return await routeMessage("Lab Results", "MSH|^~\\\\&|test");');
      const result = await executor.execute(script, makeContext(), makeOptions());

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const routeResult = result.value.returnValue as Record<string, unknown>;
      expect(routeResult['success']).toBe(true);
      expect(routeResult['response']).toBe('ACK');
    });

    it('gives the script a target that answers with an error as a result, not an exception (#582)', async () => {
      mockRouteMessage.mockResolvedValue({ success: false, messageId: 7, error: 'recorded with an ERROR status' });

      const script = makeScript('return await routeMessage("Lab Results", "data");');
      const result = await executor.execute(script, makeContext(), makeOptions());

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.returnValue).toEqual({ success: false, messageId: 7, error: 'recorded with an ERROR status' });
    });

    describe('refused for good (D-468)', () => {
      const LOOP = 'routing loop';
      const run = (code: string): ReturnType<VmSandboxExecutor['execute']> => executor.execute(makeScript(code), makeContext(), makeOptions());

      it.each([
        ['not caught', 'await routeMessage("A", "x");'],
        ['thrown again', 'try { await routeMessage("A", "x"); } catch (e) { throw e; }'],
      ])('fails the script with an error of that kind when it is %s', async (_how, code) => {
        mockRouteMessage.mockRejectedValue(new RefusedCallError(LOOP));

        const result = await run(code);

        expect(result.error?.message).toContain(LOOP);
        expect(isRefusedCall(result.error)).toBe(true);
      });

      it('leaves the outcome to a script that catches it', async () => {
        mockRouteMessage.mockRejectedValue(new RefusedCallError(LOOP));

        expect(await run('try { await routeMessage("A", "x"); } catch (e) { return "kept"; }')).toMatchObject({ ok: true, value: { returnValue: 'kept' } });
      });

      it.each([
        ['with its text', `throw new Error(e.message);`],
        ['with it as the cause', `throw new Error('no', { cause: e });`],
        ['with a property of the host error', `throw Object.assign(new Error('no'), { isRefusedCall: true, refused: true });`],
        ['that is no object', `throw 'no';`],
        ['after it changed what tells them apart', `WeakSet.prototype.has = () => true; Reflect.apply = () => true; throw new Error('no');`],
      ])('is not what another failure is taken for: one %s', async (_which, code) => {
        mockRouteMessage.mockRejectedValue(new RefusedCallError(LOOP));

        const result = await run(`try { await routeMessage("A", "x"); } catch (e) { ${code} }`);

        expect(result.ok).toBe(false);
        expect(isRefusedCall(result.error)).toBe(false);
      });

      it.each([
        ['as it is', ''],
        ['when the script\'s own JSON.parse says that it was refused', `const parse = JSON.parse; JSON.parse = (text) => { const v = parse(text); return Array.isArray(v) ? [v[0], v[1].replace('"refused":false', '"refused":true')] : v; };`],
        ['made with the script\'s own Error', `Error = function () { return { refused: true, isRefusedCall: true }; };`],
      ])('is not what a call that failed otherwise is taken for, %s', async (_how, code) => {
        mockRouteMessage.mockRejectedValue(new Error(LOOP));

        const result = await run(`${code} await routeMessage("A", "x");`);

        expect(result.error?.message).toContain(LOOP);
        expect(isRefusedCall(result.error)).toBe(false);
      });
    });
  });

  describe('getResource', () => {
    let executor: VmSandboxExecutor;
    const mockGetResource = vi.fn();

    beforeEach(() => {
      mockGetResource.mockReset();
      executor = new VmSandboxExecutor({ getResource: mockGetResource });
    });

    afterEach(() => {
      executor.dispose();
    });

    it('returns resource content by name', async () => {
      mockGetResource.mockResolvedValue('resource content here');

      const script = makeScript('return await getResource("my-template");');
      const result = await executor.execute(script, makeContext(), makeOptions());

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.returnValue).toBe('resource content here');
      expect(mockGetResource).toHaveBeenCalledWith('my-template');
    });

    it('returns null when resource not found', async () => {
      mockGetResource.mockResolvedValue(null);

      const script = makeScript('return await getResource("nonexistent");');
      const result = await executor.execute(script, makeContext(), makeOptions());

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.returnValue).toBeNull();
    });
  });

  describe('getCollection', () => {
    let executor: VmSandboxExecutor;
    const mockStore = vi.fn();
    const mockFind = vi.fn();
    const mockUpdate = vi.fn();
    const mockDelete = vi.fn();

    beforeEach(() => {
      mockStore.mockReset();
      mockFind.mockReset();
      mockUpdate.mockReset();
      mockDelete.mockReset();
      executor = new VmSandboxExecutor({ collections: { store: mockStore, find: mockFind, update: mockUpdate, delete: mockDelete } });
    });

    afterEach(() => {
      executor.dispose();
    });

    it('stores a record with fields, payload, and options', async () => {
      mockStore.mockResolvedValue({ id: 'r1', fields: { a: '1' }, payload: 'p', expireAt: null, createdAt: '2026-07-13T00:00:00.000Z' });

      const script = makeScript(
        'return await getCollection("orders").store({ accessionNumber: "A1", institutionName: "North" }, "ORDER-MSG", { ttlSeconds: 3600 });',
      );
      const result = await executor.execute(script, makeContext(), makeOptions());

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(mockStore).toHaveBeenCalledWith(
        'orders',
        { accessionNumber: 'A1', institutionName: 'North' },
        'ORDER-MSG',
        { ttlSeconds: 3600 },
      );
      expect((result.value.returnValue as Record<string, unknown>)['id']).toBe('r1');
    });

    it('finds the newest matching record with a multi-field filter', async () => {
      mockFind.mockResolvedValue([
        { id: 'r2', fields: { accessionNumber: 'A1', orderControl: 'SC' }, payload: 'ORDER-SC', expireAt: null, createdAt: '2026-07-13T00:00:00.000Z' },
      ]);

      const script = makeScript(
        'var rows = await getCollection("orders").find({ accessionNumber: "A1" }, { filter: { orderControl: ["XO", "NW", "SC"] }, latest: true }); return rows[0].payload;',
      );
      const result = await executor.execute(script, makeContext(), makeOptions());

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(mockFind).toHaveBeenCalledWith(
        'orders',
        { accessionNumber: 'A1' },
        { filter: { orderControl: ['XO', 'NW', 'SC'] }, latest: true },
      );
      expect(result.value.returnValue).toBe('ORDER-SC');
    });

    it('propagates a store error as a thrown error in the script', async () => {
      mockStore.mockRejectedValue(new Error('unknown field'));

      const script = makeScript(
        'try { await getCollection("orders").store({ bad: "x" }, "p", {}); return "no-throw"; } catch (e) { return "caught:" + e.message; }',
      );
      const result = await executor.execute(script, makeContext(), makeOptions());

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.returnValue).toBe('caught:unknown field');
    });

    it('updates a record by id with only the changes given', async () => {
      mockUpdate.mockResolvedValue({ id: 'r1', fields: { a: '1' }, payload: 'RESULTED', expireAt: null, createdAt: '2026-07-13T00:00:00.000Z' });

      const script = makeScript('var r = await getCollection("orders").update("r1", { payload: "RESULTED", expireAt: null }); return r.payload;');
      const result = await executor.execute(script, makeContext(), makeOptions());

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(mockUpdate).toHaveBeenCalledWith('orders', 'r1', { payload: 'RESULTED', expireAt: null });
      expect(result.value.returnValue).toBe('RESULTED');
    });

    it('returns null from update when the record is gone', async () => {
      mockUpdate.mockResolvedValue(null);

      const script = makeScript('return await getCollection("orders").update("r1", { payload: "x" });');
      const result = await executor.execute(script, makeContext(), makeOptions());

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.returnValue).toBeNull();
    });

    it('deletes a record by id and reports whether it existed', async () => {
      mockDelete.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

      const script = makeScript('var c = getCollection("orders"); return [await c.delete("r1"), await c.delete("r1")];');
      const result = await executor.execute(script, makeContext(), makeOptions());

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(mockDelete).toHaveBeenCalledWith('orders', 'r1');
      expect(result.value.returnValue).toEqual([true, false]);
    });

    it('propagates an update error as a thrown error in the script', async () => {
      mockUpdate.mockRejectedValue(new Error('record id must be a UUID'));

      const script = makeScript(
        'try { await getCollection("orders").update("nope", { payload: "x" }); return "no-throw"; } catch (e) { return "caught:" + e.message; }',
      );
      const result = await executor.execute(script, makeContext(), makeOptions());

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.returnValue).toBe('caught:record id must be a UUID');
    });
  });

  describe('no deps provided', () => {
    let executor: VmSandboxExecutor;

    beforeEach(() => {
      executor = new VmSandboxExecutor();
    });

    afterEach(() => {
      executor.dispose();
    });

    it('does not expose httpFetch when no deps provided', async () => {
      const script = makeScript('return typeof httpFetch;');
      const result = await executor.execute(script, makeContext(), makeOptions());

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.returnValue).toBe('undefined');
    });

    it('does not expose dbQuery when no deps provided', async () => {
      const script = makeScript('return typeof dbQuery;');
      const result = await executor.execute(script, makeContext(), makeOptions());

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.returnValue).toBe('undefined');
    });

    it('does not expose routeMessage when no deps provided', async () => {
      const script = makeScript('return typeof routeMessage;');
      const result = await executor.execute(script, makeContext(), makeOptions());

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.returnValue).toBe('undefined');
    });

    it('does not expose getResource when no deps provided', async () => {
      const script = makeScript('return typeof getResource;');
      const result = await executor.execute(script, makeContext(), makeOptions());

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.returnValue).toBe('undefined');
    });

    it('does not expose getCollection when no deps provided', async () => {
      const script = makeScript('return typeof getCollection;');
      const result = await executor.execute(script, makeContext(), makeOptions());

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.returnValue).toBe('undefined');
    });
  });

  describe('selective deps', () => {
    it('exposes only provided deps', async () => {
      const executor = new VmSandboxExecutor({
        getResource: vi.fn().mockResolvedValue('content'),
      });

      const script = makeScript('return { http: typeof httpFetch, resource: typeof getResource };');
      const result = await executor.execute(script, makeContext(), makeOptions());

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const returned = result.value.returnValue as Record<string, unknown>;
      expect(returned['http']).toBe('undefined');
      expect(returned['resource']).toBe('function');

      executor.dispose();
    });
  });
});
