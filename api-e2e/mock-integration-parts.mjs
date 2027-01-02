import assert from 'node:assert/strict';

/** The parts of the Admin SDK mock integration that CI can run. */
export const MOCK_PARTS = Object.freeze([
  'application',
  'device-writes',
  'reconcile-waits',
]);

/**
 * Read CC_MOCK_PART. An unset variable returns null, which runs every step in
 * the present order. Any other value fails before the run does any work.
 */
export function parseMockPart(value = process.env.CC_MOCK_PART) {
  if (value === undefined) return null;
  assert.ok(
    MOCK_PARTS.includes(value),
    `CC_MOCK_PART must be application, device-writes, or reconcile-waits when set; received ${JSON.stringify(value)}.`,
  );
  return value;
}

/** The reconcile waits are the S13 attacks; every other attack is a device write. */
export function isReconcileWaitAttack(id) {
  return id === 'S13' || id.startsWith('S13.');
}

/** One attack belongs to exactly one part. */
export function attackPart(id) {
  return isReconcileWaitAttack(id) ? 'reconcile-waits' : 'device-writes';
}

/**
 * Say whether one attack runs in a part. A null part runs every attack, also
 * when CC_MOCK_PART is unset. The application part runs no attack.
 */
export function attackRunsInPart(id, part) {
  if (part === null || part === undefined) return true;
  assert.ok(
    MOCK_PARTS.includes(part),
    `Unknown mock part ${JSON.stringify(part)}.`,
  );
  if (part === 'application') return false;
  return attackPart(id) === part;
}
