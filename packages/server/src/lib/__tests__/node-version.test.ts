import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { nodeVersionProblem } from '../node-version.js';

const started = vi.hoisted(() => ({ server: false }));
vi.mock('../../server.js', () => { started.server = true; return {}; });

describe('nodeVersionProblem', () => {
  it.each(['24.19.0', '24.19.1', '24.24.0', '26.5.0', '26.15.1', '27.0.0', '27.0.0-alpha.0.6.0'])('lets the server run on %s', (version) => {
    expect(nodeVersionProblem(version)).toBeNull();
  });

  it.each(['24.9.0', '24.18.1', '24.0.0', '25.0.0', '25.9.0', '25.19.0', '26.0.0', '26.4.0', '22.30.0', '8.19.0', ''])('refuses %s, and names it and the versions to use', (version) => {
    expect(nodeVersionProblem(version)).toBe(`GalvaniGraph needs Node.js 24.19.0 or later of the 24 line, or 26.5.0 or later. This is Node.js ${version}.`);
  });

  it('agrees with what the package says it needs', () => {
    const { engines } = JSON.parse(readFileSync(new URL('../../../../../package.json', import.meta.url), 'utf8')) as { readonly engines: { readonly node: string } };

    expect(engines.node).toBe('^24.19.0 || >=26.5.0');
  });
});

describe('the start of the server', () => {
  const { versions } = process;
  afterEach(() => {
    Object.defineProperty(process, 'versions', { value: versions });
    vi.restoreAllMocks();
    vi.resetModules();
    started.server = false;
  });

  const startOn = (node: string): { readonly exit: ReturnType<typeof vi.spyOn>; readonly said: ReturnType<typeof vi.spyOn> } => {
    Object.defineProperty(process, 'versions', { value: { ...versions, node } });
    return {
      exit: vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); }),
      said: vi.spyOn(console, 'error').mockImplementation(() => undefined),
    };
  };

  it('ends before the server is loaded on a version that is too old, and says why', async () => {
    const { exit, said } = startOn('24.18.0');

    await expect(import('../../index.js')).rejects.toThrow('exit');

    expect(exit).toHaveBeenCalledWith(1);
    expect(said).toHaveBeenCalledWith(nodeVersionProblem('24.18.0'));
    expect(started.server).toBe(false);
  });

  it('goes on to the server on a version that it runs on', async () => {
    const { exit } = startOn('24.19.0');

    await import('../../index.js');

    expect(exit).not.toHaveBeenCalled();
    expect(started.server).toBe(true);
  });
});
