import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { runInGroup } from './run-helpers.ts';

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('runInGroup', () => {
  // The stand-in child starts a grandchild that outlives it, as a preview server does.
  const script = (pidFile: string, tail: string): string[] => [
    '-c',
    `sleep 300 & echo $! > ${pidFile}; ${tail}`,
  ];

  it('kills the grandchild too when the round times out', { timeout: 30_000 }, async () => {
    const pidFile = join(mkdtempSync(join(tmpdir(), 'group-')), 'pid');
    const result = await runInGroup(
      'sh',
      script(pidFile, 'sleep 300'),
      { cwd: tmpdir(), env: process.env, stdio: 'ignore' },
      500,
    );
    expect(result.timedOut).toBe(true);
    const grandchild = Number(readFileSync(pidFile, 'utf8').trim());
    expect(grandchild).toBeGreaterThan(0);
    expect(alive(grandchild)).toBe(false);
  });

  it(
    'also ends an orphan left by a command that exited normally',
    { timeout: 30_000 },
    async () => {
      const pidFile = join(mkdtempSync(join(tmpdir(), 'group-')), 'pid');
      const result = await runInGroup(
        'sh',
        script(pidFile, 'exit 3'),
        { cwd: tmpdir(), env: process.env, stdio: 'ignore' },
        20_000,
      );
      expect(result).toEqual({ status: 3, timedOut: false });
      expect(existsSync(pidFile)).toBe(true);
      expect(alive(Number(readFileSync(pidFile, 'utf8').trim()))).toBe(false);
    },
  );
});
