/**
 * Unit tests of the organization-unit subtree of the scoped walk.
 *
 * The tests reach no stack. `scope-subtree.ts` holds no browser call, so the Node runner loads it
 * by type stripping.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { orgUnitChipLabel, subtreePaths } from '../walks/lib/scope-subtree.ts';

const ROWS = [
  { path: '/Schools/Jones' },
  { path: '/Schools/Jones/Students' },
  { path: '/Schools/Smith' },
  { path: '/Schools/Smith/Staff' },
  { path: '/Schools/Smith/Students' },
  { path: '/Schools/Smithson' },
  { path: '/District Office' },
];

test('the subtree keeps the path and its own units, and stops on a shared prefix', () => {
  assert.deepEqual(subtreePaths(ROWS, '/Schools/Smith'), [
    '/Schools/Smith',
    '/Schools/Smith/Staff',
    '/Schools/Smith/Students',
  ]);
});

test('the subtree of a path without rows is empty', () => {
  assert.deepEqual(subtreePaths(ROWS, '/Schools/West'), []);
});

test('three paths or fewer show each path in the chip', () => {
  assert.equal(
    orgUnitChipLabel([
      '/Schools/Smith',
      '/Schools/Smith/Staff',
      '/Schools/Smith/Students',
    ]),
    'Organization unit · /Schools/Smith, /Schools/Smith/Staff, /Schools/Smith/Students',
  );
  assert.equal(
    orgUnitChipLabel(['/Schools/Smith']),
    'Organization unit · /Schools/Smith',
  );
});

test('a longer set shows its count in the chip', () => {
  assert.equal(
    orgUnitChipLabel(['/A', '/B', '/C', '/D']),
    'Organization unit · 4 units',
  );
  assert.equal(orgUnitChipLabel([]), 'Organization unit · none');
});
