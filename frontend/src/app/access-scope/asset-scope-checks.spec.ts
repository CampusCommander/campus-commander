import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { ASSET_ACTIONS } from '@campus/application-contracts';
import { describe, expect, it } from 'vitest';

/**
 * S3-B6: an asset action takes only the platform kind. These scans keep the district kind out of
 * every product file under `frontend/src`, including its templates.
 */

const root = 'frontend/src';

function repoRoot(relativePath: string): string {
  let directory = process.cwd();
  for (let step = 0; step < 6; step++) {
    if (existsSync(join(directory, 'nx.json')))
      return join(directory, relativePath);
    directory = dirname(directory);
  }
  return join(process.cwd(), relativePath);
}

function productFiles(): string[] {
  const files: string[] = [];
  const walk = (directory: string): void => {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      if (statSync(path).isDirectory()) {
        walk(path);
        continue;
      }
      if (!/\.(?:ts|mjs|cjs|js|html)$/.test(name)) continue;
      if (/\.(?:spec|test)\.(?:ts|mjs|cjs|js)$/.test(name)) continue;
      files.push(path);
    }
  };
  walk(repoRoot(root));
  return files;
}

const quotedDistrict = /['"]district['"]/;

const D = 'district';
const expand = (line: string) => line.replaceAll('$D', D);

/** Every product line with the quoted district value. A new line fails this list. */
const allowedDistrictLines = [
  {
    path: 'frontend/src/app/customer-settings/customer-settings.html',
    count: 1,
    action: 'connection:read',
    lines: ["@if (auth.can('connection:read', {kind: '$D', customerId:"],
  },
  {
    path: 'frontend/src/app/customer-settings/customer-settings.ts',
    count: 1,
    action: 'customer:write',
    lines: ["kind: '$D',"],
  },
  {
    path: 'frontend/src/app/customer-settings/customer.store.ts',
    count: 1,
    action: 'customer:read',
    lines: ["['platform', '$D'].includes(grant.scope.kind),"],
  },
  {
    path: 'frontend/src/app/devices/device-status-panel.ts',
    count: 1,
    action: 'display text',
    lines: ["{{ store.scoped() ? 'your access' : '$D' }}"],
  },
  {
    path: 'frontend/src/app/devices/devices.ts',
    count: 1,
    action: 'the non-asset helper takes Exclude<Action, AssetAction>',
    lines: [
      "!!customerId && this.auth.can(action, { kind: '$D', customerId })",
    ],
  },
  {
    path: 'frontend/src/app/fleet-status/fleet-status-rows.ts',
    count: 2,
    action: 'display text',
    lines: ["scoped ? 'your access' : '$D'", "scoped ? 'your access' : '$D'"],
  },
  {
    path: 'frontend/src/app/google-connection/connection.store.ts',
    count: 1,
    action: 'connection:read',
    lines: ["['platform', '$D'].includes(grant.scope.kind),"],
  },
  {
    path: 'frontend/src/app/google-connection/health.store.ts',
    count: 1,
    action: 'connection:diagnose',
    lines: ["kind: '$D',"],
  },
  {
    path: 'frontend/src/app/job-settings/job-settings.store.ts',
    count: 1,
    action: 'job-settings:read',
    lines: ["['platform', '$D'].includes(grant.scope.kind),"],
  },
  {
    path: 'frontend/src/app/job-settings/job-settings.ts',
    count: 1,
    action: 'job-settings:manage',
    lines: ["kind: '$D',"],
  },
  {
    path: 'frontend/src/app/platform-access/platform-access.ts',
    count: 1,
    action: 'display text for a non-asset direct grant',
    lines: [": grant.scope.kind === '$D'"],
  },
  {
    path: 'frontend/src/app/platform-access/scoped-grants.html',
    count: 3,
    action:
      'display text and scope selection of the non-asset direct-grant list',
    lines: [
      '(click)="choose({kind: \'$D\', customerId: district.customerId})"',
      "Use {{ scope.kind === 'school' ? 'school' : '$D' }} administrator",
      "Use {{ scope.kind === 'school' ? 'school' : '$D' }} viewer preset",
    ],
  },
  {
    path: 'frontend/src/app/platform-access/scoped-grants.ts',
    count: 2,
    action:
      'scope selection and display text of the non-asset direct-grant list',
    lines: ["if (scope.kind === '$D')", ": scope.kind === '$D'"],
  },
  {
    path: 'frontend/src/app/schools/school-editor.ts',
    count: 1,
    action: 'schools:manage',
    lines: ["kind: '$D',"],
  },
  {
    path: 'frontend/src/app/schools/schools.store.ts',
    count: 1,
    action: 'schools:manage',
    lines: ["grant.scope.kind === '$D'),"],
  },
  {
    path: 'frontend/src/app/users/user-status-panel.ts',
    count: 1,
    action: 'display text',
    lines: ["{{ store.scoped() ? 'your access' : '$D' }}"],
  },
  {
    path: 'frontend/src/app/users/users.ts',
    count: 1,
    action: 'the non-asset helper takes Exclude<Action, AssetAction>',
    lines: [
      "!!customerId && this.auth.can(action, { kind: '$D', customerId })",
    ],
  },
];

function callText(source: string, openIndex: number): string {
  let depth = 0;
  let index = openIndex;
  let quote: string | null = null;
  while (index < source.length) {
    const char = source[index];
    if (quote) {
      if (char === '\\') {
        index += 2;
        continue;
      }
      if (char === quote) quote = null;
      index += 1;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      index += 1;
      continue;
    }
    if (char === '/' && source[index + 1] === '/') {
      const end = source.indexOf('\n', index);
      index = end === -1 ? source.length : end + 1;
      continue;
    }
    if (char === '/' && source[index + 1] === '*') {
      const end = source.indexOf('*/', index + 2);
      index = end === -1 ? source.length : end + 2;
      continue;
    }
    if (char === '(') depth += 1;
    if (char === ')') {
      depth -= 1;
      if (depth === 0) return source.slice(openIndex, index + 1);
    }
    index += 1;
  }
  return source.slice(openIndex);
}

describe('asset actions take only the platform kind', () => {
  it('lists every product line with the quoted district value and its non-asset action or display text', () => {
    const found = new Map<string, string[]>();
    for (const file of productFiles()) {
      const path = relative(repoRoot('.'), file).split(sep).join('/');
      const lines = readFileSync(file, 'utf8')
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => quotedDistrict.test(line));
      if (lines.length > 0) found.set(path, lines);
    }
    const listed = new Map(
      allowedDistrictLines.map((entry) => [entry.path, entry]),
    );
    expect([...found.keys()].sort()).toEqual([...listed.keys()].sort());
    for (const [path, entry] of listed) {
      const actual = [...(found.get(path) ?? [])].sort();
      expect(actual.length, `${path} count`).toBe(entry.count);
      expect(actual, `${path} lines`).toEqual(entry.lines.map(expand).sort());
    }
  });

  it('has no call of isAuthorized, authorizeAction, authorize, or can naming an asset action', () => {
    const assetActions = new Set<string>(ASSET_ACTIONS);
    const callPattern =
      /\b(?:isAuthorized|authorizeAction|authorize|can)\s*\(/g;
    const stringPattern = /['"`]([^'"`]+)['"`]/g;
    const offenses: unknown[] = [];
    for (const file of productFiles()) {
      const source = readFileSync(file, 'utf8');
      for (const match of source.matchAll(callPattern)) {
        const start = match.index ?? 0;
        const lineStart = source.lastIndexOf('\n', start) + 1;
        if (source.slice(lineStart, start).includes('//')) continue;
        const open = source.indexOf('(', start);
        const call = callText(source, open).replace(
          /\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
          '',
        );
        const named = new Set(
          [...call.matchAll(stringPattern)].map((item) => item[1]),
        );
        const bad = [...named].filter((name) => assetActions.has(name));
        if (bad.length > 0) {
          const line = source.slice(0, start).split('\n').length;
          offenses.push({
            path: relative(repoRoot('.'), file).split(sep).join('/'),
            line,
            actions: bad,
          });
        }
      }
    }
    expect(offenses).toEqual([]);
  });

  it('has no code comparing grant.action with an asset action', () => {
    const assetActions = new Set<string>(ASSET_ACTIONS);
    const quoted = /['"`]([a-z-]+:[a-z-]+)['"`]/g;
    const offenses: unknown[] = [];
    for (const file of productFiles()) {
      const source = readFileSync(file, 'utf8');
      for (const match of source.matchAll(/grant\.action\b/g)) {
        const start = match.index ?? 0;
        const window = source.slice(start - 150, start + 200);
        const named = new Set(
          [...window.matchAll(quoted)].map((item) => item[1]),
        );
        const bad = [...named].filter((name) => assetActions.has(name));
        if (bad.length > 0) {
          const line = source.slice(0, start).split('\n').length;
          offenses.push({
            path: relative(repoRoot('.'), file).split(sep).join('/'),
            line,
            actions: bad,
          });
        }
      }
    }
    expect(offenses).toEqual([]);
  });
});
