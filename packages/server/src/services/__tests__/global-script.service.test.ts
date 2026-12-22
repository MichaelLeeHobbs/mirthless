import { describe, it, expect, vi, beforeEach } from 'vitest';

let fromCallIndex = 0;
let fromResponses: unknown[] = [];

function resetMockState(): void {
  fromCallIndex = 0;
  fromResponses = [];
}

function pushFromResponse(value: unknown): void {
  fromResponses.push(value);
}

const mockSelectWhere = vi.fn().mockImplementation(() => {
  const val = fromResponses[fromCallIndex];
  fromCallIndex++;
  return Promise.resolve(val ?? []);
});

const mockSelectFrom = vi.fn().mockImplementation(() => {
  return {
    where: mockSelectWhere,
    // Support await on the from() call directly (no .where())
    then: (resolve: (v: unknown) => void, reject?: (e: unknown) => void) => {
      const val = fromResponses[fromCallIndex];
      fromCallIndex++;
      return Promise.resolve(val ?? []).then(resolve, reject);
    },
  };
});

const mockSelect = vi.fn().mockReturnValue({ from: mockSelectFrom });

/** What a write answers: the row it wrote, or none when the script was changed since it was read. */
const mockWritten = vi.fn().mockResolvedValue([{ revision: 2 }]);
const mockInsertValues = vi.fn().mockReturnValue({ onConflictDoNothing: () => ({ returning: mockWritten }) });
const mockInsert = vi.fn().mockReturnValue({ values: mockInsertValues });

const mockUpdateWhere = vi.fn().mockReturnValue({ returning: mockWritten });
const mockSet = vi.fn().mockReturnValue({ where: mockUpdateWhere });
const mockUpdate = vi.fn().mockReturnValue({ set: mockSet });

const mockDb = {
  select: mockSelect,
  insert: mockInsert,
  update: mockUpdate,
  transaction: (work: (tx: unknown) => Promise<unknown>) => work(mockDb),
};

vi.mock('../../lib/db.js', () => ({
  db: mockDb,
  default: mockDb,
}));

vi.mock('drizzle-orm', () => ({
  and: vi.fn((...conditions: unknown[]) => conditions),
  eq: vi.fn((_col: unknown, val: unknown) => ({ type: 'eq', val })),
  sql: vi.fn(() => 'sql'),
}));

vi.mock('../../lib/event-emitter.js', () => ({
  emitEvent: vi.fn(),
}));

// Templates come from the database; none here. The type checker itself is real.
vi.mock('../code-template.service.js', () => ({
  CodeTemplateService: { listTemplates: vi.fn(async () => ({ ok: true, value: [], error: null })) },
}));

// A real TypeScript check starts a worker thread, past the 5 s default when cold.
vi.setConfig({ testTimeout: 60_000 });

const { GlobalScriptService } = await import('../global-script.service.js');
const { isServiceError } = await import('../../lib/service-error.js');
const { emitEvent } = await import('../../lib/event-emitter.js');

function makeScriptRows(): Array<{ scriptType: string; script: string; updatedAt: Date }> {
  const now = new Date('2026-02-28T12:00:00Z');
  return [
    { scriptType: 'DEPLOY', script: '// deploy script', updatedAt: now },
    { scriptType: 'UNDEPLOY', script: '// undeploy script', updatedAt: now },
    { scriptType: 'PREPROCESSOR', script: '// pre', updatedAt: now },
    { scriptType: 'POSTPROCESSOR', script: '// post', updatedAt: now },
  ];
}

beforeEach(() => {
  resetMockState();
  vi.clearAllMocks();
});

describe('GlobalScriptService', () => {
  describe('getAll', () => {
    it('returns all 4 scripts when stored', async () => {
      pushFromResponse(makeScriptRows());

      const result = await GlobalScriptService.getAll();

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.deploy).toBe('// deploy script');
      expect(result.value.undeploy).toBe('// undeploy script');
      expect(result.value.preprocessor).toBe('// pre');
      expect(result.value.postprocessor).toBe('// post');
    });

    it('returns empty strings for missing scripts', async () => {
      pushFromResponse([]);

      const result = await GlobalScriptService.getAll();

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.deploy).toBe('');
      expect(result.value.undeploy).toBe('');
      expect(result.value.preprocessor).toBe('');
      expect(result.value.postprocessor).toBe('');
    });

    // #183: the editor opens a script in its stored language; one never saved
    // starts in TypeScript, as every new script does.
    it('gives a script never saved the TypeScript language, and a stored one its own', async () => {
      pushFromResponse([{ scriptType: 'DEPLOY', script: '', language: 'JAVASCRIPT' }]);

      const result = await GlobalScriptService.getAll();

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.languages).toEqual({
        deploy: 'JAVASCRIPT', undeploy: 'TYPESCRIPT', preprocessor: 'TYPESCRIPT', postprocessor: 'TYPESCRIPT',
      });
    });

    it('surfaces a DB failure as a Result.error', async () => {
      mockSelect.mockImplementationOnce(() => {
        throw new Error('connection refused');
      });

      const result = await GlobalScriptService.getAll();

      expect(result.ok).toBe(false);
    });

    it('returns partial data when only some scripts exist', async () => {
      pushFromResponse([
        { scriptType: 'DEPLOY', script: 'logger.info("deploy")', updatedAt: new Date() },
      ]);

      const result = await GlobalScriptService.getAll();

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.deploy).toBe('logger.info("deploy")');
      expect(result.value.undeploy).toBe('');
    });
  });

  describe('update', () => {
    it('updates existing script row', async () => {
      pushFromResponse(makeScriptRows());
      pushFromResponse([
        { scriptType: 'DEPLOY', script: 'new deploy', revision: 2, updatedAt: new Date() },
      ]);

      const result = await GlobalScriptService.update({ deploy: 'new deploy', revisions: { deploy: 1 } });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.deploy).toBe('new deploy');
      expect(result.value.revisions).toEqual({ deploy: 2, undeploy: 0, preprocessor: 0, postprocessor: 0 });
      expect(mockUpdate).toHaveBeenCalled();
    });

    it.each([['was changed since', 1], ['was saved first by someone else', 0]])(
      'answers CONFLICT for a script that %s, and records no change',
      async (_what, read) => {
        pushFromResponse(makeScriptRows());
        mockWritten.mockResolvedValueOnce([]);

        const result = await GlobalScriptService.update({ deploy: 'mine', revisions: { deploy: read } });

        expect(result.ok).toBe(false);
        expect(result.error).toMatchObject({ code: 'CONFLICT', message: 'The global deploy script has been modified by another user' });
        expect(emitEvent).not.toHaveBeenCalled();
      },
    );

    it('answers CONFLICT and writes nothing for a script that comes without its revision', async () => {
      pushFromResponse(makeScriptRows());

      const result = await GlobalScriptService.update({ deploy: 'mine' });

      expect(result.error).toMatchObject({ code: 'CONFLICT' });
      expect(mockUpdate).not.toHaveBeenCalled();
      expect(mockInsert).not.toHaveBeenCalled();
    });

    it('refuses a script that does not compile and saves nothing', async () => {
      const result = await GlobalScriptService.update({ deploy: 'return 1;', preprocessor: 'if (x {' });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.message).toContain('The global preprocessor script does not compile and was not saved');
      expect(mockUpdate).not.toHaveBeenCalled();
      expect(mockInsert).not.toHaveBeenCalled();
    });

    it('inserts when script row does not exist', async () => {
      pushFromResponse([]);
      pushFromResponse([
        { scriptType: 'PREPROCESSOR', script: '// new pre', updatedAt: new Date() },
      ]);

      const result = await GlobalScriptService.update({ preprocessor: '// new pre', revisions: { preprocessor: 0 } });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(mockInsert).toHaveBeenCalled();
    });

    // #228: the insert stored JavaScript for a never-saved script type-checked as TypeScript.
    it('stores a never-saved script sent without a language as TypeScript, the language it was checked in', async () => {
      pushFromResponse([]);
      pushFromResponse([{ scriptType: 'PREPROCESSOR', script: 'return msg;', language: 'TYPESCRIPT' }]);

      const result = await GlobalScriptService.update({ preprocessor: 'return msg;', revisions: { preprocessor: 0 } });

      expect(result.ok).toBe(true);
      expect(mockInsertValues).toHaveBeenCalledWith({ scriptType: 'PREPROCESSOR', script: 'return msg;', language: 'TYPESCRIPT' });
    });

    it('stores the language the request gives for a never-saved script', async () => {
      pushFromResponse([]);
      pushFromResponse([]);

      await GlobalScriptService.update({ preprocessor: 'return msg;', languages: { preprocessor: 'JAVASCRIPT' }, revisions: { preprocessor: 0 } });

      expect(mockInsertValues).toHaveBeenCalledWith({ scriptType: 'PREPROCESSOR', script: 'return msg;', language: 'JAVASCRIPT' });
    });

    it('skips undefined fields', async () => {
      pushFromResponse([]);

      const result = await GlobalScriptService.update({});

      expect(result.ok).toBe(true);
      expect(mockUpdate).not.toHaveBeenCalled();
      expect(mockInsert).not.toHaveBeenCalled();
    });

    it('handles all 4 fields', async () => {
      pushFromResponse(makeScriptRows());
      pushFromResponse(makeScriptRows());

      const result = await GlobalScriptService.update({
        deploy: 'a',
        undeploy: 'b',
        preprocessor: 'c',
        postprocessor: 'd',
        revisions: { deploy: 1, undeploy: 1, preprocessor: 1, postprocessor: 1 },
      });

      expect(result.ok).toBe(true);
      expect(mockUpdate).toHaveBeenCalledTimes(4);
    });

    // A global script runs for every channel, so a TypeScript one with type
    // errors is refused when saved instead of failing every channel's deploy.
    it('refuses a TypeScript script with type errors and saves nothing', async () => {
      pushFromResponse(makeScriptRows());
      const result = await GlobalScriptService.update({ deploy: "const port: number = '6661';", languages: { deploy: 'TYPESCRIPT' } });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.message).toContain('The global scripts were not saved: a TypeScript global script has type errors.');
      expect(result.error.message).toContain("- Global deploy script, line 1: Type 'string' is not assignable to type 'number'.");
      // Backup restore tells this refusal from a checker failure by its code (#228).
      expect(isServiceError(result.error, 'INVALID_INPUT')).toBe(true);
      expect(mockUpdate).not.toHaveBeenCalled();
      expect(mockInsert).not.toHaveBeenCalled();
    });

    it('saves a TypeScript script without type errors', async () => {
      pushFromResponse(makeScriptRows());
      pushFromResponse(makeScriptRows());
      const result = await GlobalScriptService.update({ deploy: 'logger.info(`${channelName} deployed`);', languages: { deploy: 'TYPESCRIPT' }, revisions: { deploy: 1 } });
      expect(result.ok).toBe(true);
      expect(mockUpdate).toHaveBeenCalled();
    });

    it('does not let an older broken TypeScript script block saving another one', async () => {
      const rows = makeScriptRows().map((r) => (r.scriptType === 'UNDEPLOY' ? { ...r, script: 'const n: number = "x";', language: 'TYPESCRIPT' } : r));
      pushFromResponse(rows);
      pushFromResponse(rows);
      const result = await GlobalScriptService.update({ deploy: '// fixed', languages: { deploy: 'TYPESCRIPT' }, revisions: { deploy: 1 } });
      expect(result.ok).toBe(true);
    });
  });
});
