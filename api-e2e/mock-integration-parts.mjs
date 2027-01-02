import assert from 'node:assert/strict';

/** The parts of the Admin SDK mock integration that CI can run. */
export const MOCK_PARTS = Object.freeze([
  'application',
  'device-writes',
  'reconcile-waits',
]);

/** The parts that run the Q1B attack stage. */
const Q1B_PARTS = Object.freeze(['device-writes', 'reconcile-waits']);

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

/** Read CC_Q1_ATTACKS_ONLY: a comma-separated development subset. */
export function parseAttackOnly(value = process.env.CC_Q1_ATTACKS_ONLY) {
  return String(value ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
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

/** Say whether the development filter allows one attack in one part. */
export function attackSelectedInPart(id, part, only = []) {
  if (only.length > 0 && !only.includes(id)) return false;
  return attackRunsInPart(id, part);
}

function emptySelectionError(part, only) {
  return new Error(
    `CC_MOCK_PART=${part} selects no Q1B attack` +
      (only.length > 0 ? ` for CC_Q1_ATTACKS_ONLY=${only.join(',')}` : '') +
      `. Choose an attack of part ${part} or unset CC_MOCK_PART.`,
  );
}

/**
 * Refuse a development selector that names no attack of an explicit Q1B part.
 * An unknown attack ID belongs to device-writes, so the reconcile-waits check
 * refuses it here and the device-writes check refuses it against the catalog.
 */
export function assertPartSelector(part, only = []) {
  if (!Q1B_PARTS.includes(part) || only.length === 0) return;
  if (only.some((id) => attackSelectedInPart(id, part, only))) return;
  throw emptySelectionError(part, only);
}

/**
 * The attacks of one part under the development filter. An explicit Q1B part
 * refuses an empty selection, because the run would check nothing. An unset
 * part keeps its present behavior.
 */
export function selectPartAttacks(ids, part, only = []) {
  const selected = ids.filter((id) => attackSelectedInPart(id, part, only));
  if (Q1B_PARTS.includes(part) && selected.length === 0)
    throw emptySelectionError(part, only);
  return selected;
}
