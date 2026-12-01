/** Helpers the two compare runners share; nothing here is specific to a bench or an e2e row. */
import { spawnSync } from 'node:child_process';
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
