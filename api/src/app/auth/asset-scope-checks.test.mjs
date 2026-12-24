import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import test from 'node:test';
import { ASSET_ACTIONS } from '@campus/application-contracts';

/**
 * S3-B6: an asset action takes only the platform kind. These two scans keep the district kind
 * out of every product file under `api/src`, `worker/src`, and every library source tree.
 */

function repoRoot(relativePath) {
  let directory = process.cwd();
  for (let step = 0; step < 6; step++) {
    if (existsSync(join(directory, 'nx.json')))
      return join(directory, relativePath);
    directory = dirname(directory);
  }
  return join(process.cwd(), relativePath);
}

function walk(directory, visit) {
  if (!existsSync(directory)) return;
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    const stat = statSync(path);
    if (stat.isDirectory()) {
      walk(path, visit);
      continue;
    }
    if (!/\.(?:ts|mjs|cjs|js)$/.test(name)) continue;
    if (/\.(?:spec|test)\.(?:ts|mjs|cjs|js)$/.test(name)) continue;
    visit(path);
  }
}

function productFiles() {
  const roots = [
    'api/src',
    'worker/src',
    ...readdirSync(repoRoot('libs'))
      .filter((name) => statSync(repoRoot(join('libs', name))).isDirectory())
      .filter((name) => existsSync(repoRoot(join('libs', name, 'src'))))
      .map((name) => join('libs', name, 'src')),
  ];
  const files = [];
  for (const root of roots) walk(repoRoot(root), (path) => files.push(path));
  return files;
}

const quotedDistrict = /['"]district['"]/;

const D = 'district';
const expand = (line) => line.replaceAll('$D', D);

/** Every product line with the quoted district value. A new line fails this list. */
const allowedDistrictLines = [
  {
    path: 'api/src/app/auth/customer-settings.controller.ts',
    count: 1,
    action: 'customer:write',
    lines: ["{ kind: '$D', customerId: input.customerId },"],
  },
  {
    path: 'api/src/app/auth/google-connection.controller.ts',
    count: 2,
    action: 'connection:diagnose',
    lines: [
      "{ kind: '$D', customerId: input.customerId },",
      "{ kind: '$D', customerId: input.customerId },",
    ],
  },
  {
    path: 'api/src/app/auth/school-references.controller.ts',
    count: 1,
    action: 'schools:manage',
    lines: ["{ kind: '$D', customerId: input.customerId },"],
  },
  {
    path: 'api/src/app/auth/schools.controller.ts',
    count: 1,
    action: 'schools:manage',
    lines: ["{ kind: '$D', customerId: input.customerId },"],
  },
  {
    path: 'api/src/app/devices/devices.controller.ts',
    count: 1,
    action: 'connection:diagnose',
    lines: ["{ kind: '$D', customerId },"],
  },
  {
    path: 'api/src/app/jobs/job-settings.controller.ts',
    count: 1,
    action: 'job-settings:manage',
    lines: ["{ kind: '$D', customerId: input.customerId },"],
  },
  {
    path: 'api/src/app/users/users.service.ts',
    count: 1,
    action: 'connection:diagnose',
    lines: ["{ kind: '$D', customerId },"],
  },
  {
    path: 'libs/application-contracts/src/lib/authorization.ts',
    count: 12,
    action:
      'the nine non-asset actions, the district scope schema, the non-asset scope match, and the district preset kind',
    lines: [
      "z.strictObject({ kind: z.literal('$D'), customerId }),",
      "'customer:read': ['platform', '$D'],",
      "'customer:write': ['platform', '$D'],",
      "'connection:read': ['platform', '$D'],",
      "'connection:diagnose': ['platform', '$D'],",
      "'schools:read': ['platform', '$D', 'school'],",
      "'schools:manage': ['platform', '$D'],",
      "'security-events:read': ['platform', '$D', 'school'],",
      "'job-settings:read': ['platform', '$D'],",
      "'job-settings:manage': ['platform', '$D'],",
      "if (scope.kind === '$D') return true;",
      ": '$D';",
    ],
  },
];

test('every product line with the quoted district value names a non-asset action or its reason', () => {
  const found = new Map();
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
  assert.deepEqual(
    [...found.keys()].sort(),
    [...listed.keys()].sort(),
    'a product file outside the allowed list has a quoted district kind',
  );
  for (const [path, entry] of listed) {
    const actual = [...(found.get(path) ?? [])].sort();
    assert.equal(actual.length, entry.count, `${path} count`);
    assert.deepEqual(actual, entry.lines.map(expand).sort(), `${path} lines`);
  }
});

function callText(source, openIndex) {
  let depth = 0;
  let index = openIndex;
  let quote = null;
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

test('no product call of isAuthorized, authorizeAction, authorize, or can names an asset action', () => {
  const assetActions = new Set(ASSET_ACTIONS);
  const callPattern = /\b(?:isAuthorized|authorizeAction|authorize|can)\s*\(/g;
  const stringPattern = /['"`]([^'"`]+)['"`]/g;
  const offenses = [];
  for (const file of productFiles()) {
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(callPattern)) {
      const lineStart = source.lastIndexOf('\n', match.index) + 1;
      if (source.slice(lineStart, match.index).includes('//')) continue;
      const open = source.indexOf('(', match.index);
      const call = callText(source, open).replace(
        /\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
        '',
      );
      const named = new Set(
        [...call.matchAll(stringPattern)].map((item) => item[1]),
      );
      const bad = [...named].filter((name) => assetActions.has(name));
      if (bad.length > 0) {
        const line = source.slice(0, match.index).split('\n').length;
        offenses.push({
          path: relative(repoRoot('.'), file).split(sep).join('/'),
          line,
          actions: bad,
        });
      }
    }
  }
  assert.deepEqual(offenses, []);
});

test('no product code compares grant.action with an asset action', () => {
  const assetActions = new Set(ASSET_ACTIONS);
  const offenses = [];
  for (const file of productFiles()) {
    const source = readFileSync(file, 'utf8');
    const quoted = /['"`]([a-z-]+:[a-z-]+)['"`]/g;
    for (const match of source.matchAll(/grant\.action\b/g)) {
      const window = source.slice(match.index - 150, match.index + 200);
      const named = new Set(
        [...window.matchAll(quoted)].map((item) => item[1]),
      );
      const bad = [...named].filter((name) => assetActions.has(name));
      if (bad.length > 0) {
        const line = source.slice(0, match.index).split('\n').length;
        offenses.push({
          path: relative(repoRoot('.'), file).split(sep).join('/'),
          line,
          actions: bad,
        });
      }
    }
  }
  assert.deepEqual(offenses, []);
});
