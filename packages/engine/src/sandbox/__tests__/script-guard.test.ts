import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { guardReason } from '../script-process-protocol.js';

const CHILD = fileURLToPath(new URL('./support/guarded-loop-child.ts', import.meta.url));
const SERVER = fileURLToPath(new URL('./support/looping-server.ts', import.meta.url));

function loopUnderGuard(limitMs: number, loopMs: number): Promise<{ readonly code: number | null; readonly stderr: string }> {
  const child = fork(CHILD, [String(limitMs), String(loopMs)], { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let stderr = '';
  child.stderr?.setEncoding('utf8').on('data', (text: string) => { stderr += text; });
  return new Promise((resolve) => { child.on('close', (code) => { resolve({ code, stderr }); }); });
}

function isRunning(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

describe('the guard of a script process', () => {
  it('ends the process when a script is still running past its limit and the grace', async () => {
    const { code, stderr } = await loopUnderGuard(300, 60_000);
    expect(guardReason(stderr)).toBe('time');
    expect(code).not.toBe(0);
  });

  it('leaves a script alone that ends before that', async () => {
    expect(await loopUnderGuard(60_000, 1_500)).toEqual({ code: 0, stderr: '' });
  });

  it('ends the process when the server is gone, long before the limit of its script', async () => {
    const server = fork(SERVER, { execArgv: ['--import', 'tsx'] });
    const pid = await new Promise<number>((resolve) => { server.once('message', (id) => { resolve(Number(id)); }); });
    expect(isRunning(pid)).toBe(true);
    server.kill('SIGKILL');
    await expect.poll(() => isRunning(pid)).toBe(false);
  });
});
