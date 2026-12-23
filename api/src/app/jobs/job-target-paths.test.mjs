/**
 * The target OrgUnit paths of one job (S3-B2, design section 3.8). The paths and `data.recorded`
 * of a job come from one function, so the list and the recorded map always agree.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { jobTargetPaths } from './job-target-paths.ts';

test('a job with no item has no known path', () => {
  assert.equal(jobTargetPaths([], {}), null);
});

test('each recorded path lands once in first-seen order', () => {
  const recorded = {
    a: { orgUnitPath: '/Schools/B' },
    b: { orgUnitPath: '/Schools/A' },
    c: { orgUnitPath: '/Schools/B' },
  };
  assert.deepEqual(jobTargetPaths(['a', 'b', 'c'], recorded), [
    '/Schools/B',
    '/Schools/A',
  ]);
});

test('an item without a recorded entry makes the whole list null', () => {
  const recorded = { a: { orgUnitPath: '/Schools/A' } };
  assert.equal(jobTargetPaths(['a', 'b'], recorded), null);
});

test('an item with a null recorded path makes the whole list null', () => {
  const recorded = {
    a: { orgUnitPath: '/Schools/A' },
    b: { orgUnitPath: null },
  };
  assert.equal(jobTargetPaths(['a', 'b'], recorded), null);
});

test('an item with no orgUnitPath value makes the whole list null', () => {
  assert.equal(jobTargetPaths(['a'], { a: {} }), null);
});

test('a move destination joins the recorded paths of its item', () => {
  const recorded = {
    a: { orgUnitPath: '/Schools/A' },
    b: { orgUnitPath: '/Schools/B' },
  };
  assert.deepEqual(jobTargetPaths(['a', 'b'], recorded, { a: '/Schools/C' }), [
    '/Schools/A',
    '/Schools/C',
    '/Schools/B',
  ]);
  assert.deepEqual(
    jobTargetPaths(['a', 'b'], recorded, {
      a: '/Schools/A',
      b: '/Schools/C',
    }),
    ['/Schools/A', '/Schools/B', '/Schools/C'],
  );
});

test('a move without a text destination makes the whole list null', () => {
  const recorded = { a: { orgUnitPath: '/Schools/A' } };
  assert.equal(jobTargetPaths(['a'], recorded, { a: null }), null);
  assert.equal(jobTargetPaths(['a'], recorded, { a: undefined }), null);
  assert.equal(jobTargetPaths(['a'], recorded, { a: 42 }), null);
});

test('a move of another item does not change this list', () => {
  const recorded = { a: { orgUnitPath: '/Schools/A' } };
  assert.deepEqual(jobTargetPaths(['a'], recorded, { b: '/Schools/B' }), [
    '/Schools/A',
  ]);
});
