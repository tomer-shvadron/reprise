/** Helpers the two compare runners share; nothing here is specific to a bench or an e2e row. */
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import type { Workspaces } from './compare.ts';

export function git(cwd: string, args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

export function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function field(json: unknown, key: string): unknown {
  return typeof json === 'object' && json !== null ? Reflect.get(json, key) : undefined;
}

/** The workspace packages under `root`, each with the workspace packages it depends on. */
export function workspaces(root: string): Workspaces {
  const dirs = ['packages', 'apps'].flatMap((parent) =>
    existsSync(join(root, parent))
      ? readdirSync(join(root, parent)).map((name) => `${parent}/${name}`)
      : [],
  );
  const manifests = dirs.flatMap((dir) => {
    const path = join(root, dir, 'package.json');
    return existsSync(path) ? [{ dir, json: readJson(path) }] : [];
  });
  const byName = new Map(
    manifests.flatMap(({ dir, json }) => {
      const name = field(json, 'name');
      return typeof name === 'string' ? [[name, dir] as const] : [];
    }),
  );
  return new Map(
    manifests.map(({ dir, json }) => {
      const dependencies = ['dependencies', 'devDependencies'].flatMap((key) => {
        const group = field(json, key);
        if (typeof group !== 'object' || group === null) return [];
        return Object.entries(group).flatMap(([name, range]) => {
          const target = byName.get(name);
          return typeof range === 'string' && range.startsWith('workspace:') && target
            ? [target]
            : [];
        });
      });
      return [dir, dependencies];
    }),
  );
}

export function appendTo(variable: string, text: string): void {
  const path = process.env[variable];
  if (path) appendFileSync(path, text);
}

/** Whether any process of the group is left. */
function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

export interface GroupResult {
  status: number | null;
  timedOut: boolean;
}

/**
 * Runs a command in its own process group and, on timeout, kills the whole group (the runner, the
 * preview server and the browser, not just the first process) and waits until it is gone, so
 * nothing left over competes with the next measurement.
 */
export async function runInGroup(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; stdio: 'inherit' | 'ignore' },
  timeoutMs: number,
  graceMs = 5000,
): Promise<GroupResult> {
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ['ignore', options.stdio, 'inherit'],
    detached: true,
  });
  const pid = child.pid;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    if (pid !== undefined) {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
  }, timeoutMs);
  const status = await new Promise<number | null>((resolve) => {
    child.on('close', (code) => {
      resolve(code);
    });
    child.on('error', () => {
      resolve(null);
    });
  });
  clearTimeout(timer);
  if (pid !== undefined) {
    // A normal exit can leave orphans too (a preview server outliving the runner): end them.
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // Nothing left.
    }
    const deadline = Date.now() + graceMs;
    while (groupAlive(pid) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (groupAlive(pid)) throw new Error(`The process group of ${command} survived SIGKILL.`);
  }
  return { status, timedOut };
}
