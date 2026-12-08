/**
 * Unit tests of the invitation guards of the walk: the link read and the card choice.
 *
 * The tests reach no stack. The module under test stays free of `@playwright/test`, so the Node
 * test runner loads it by type stripping.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

const PREVIOUS = 'https://review.example.org/invitation#previous-token';
const CREATED = 'https://review.example.org/invitation#created-token';

/** Load the guards of the walk. A missing module fails each test that needs it. */
async function guards() {
  return import('../walks/lib/invitation-target.ts');
}

test('the link read answers the new value when the field changes after a delay', async () => {
  const { readChangedLink } = await guards();
  let value = PREVIOUS;
  const field = {
    inputValue: async () => value,
    waitForChange: async (previous) => {
      assert.equal(previous, PREVIOUS);
      await new Promise((resolve) => setTimeout(resolve, 40));
      value = CREATED;
    },
  };
  assert.equal(
    await readChangedLink(field, PREVIOUS, 'Devices Reader'),
    CREATED,
  );
});

test('the link read waits for a link when the page shows no previous link', async () => {
  const { readChangedLink } = await guards();
  let value = '';
  const field = {
    inputValue: async () => value,
    waitForChange: async (previous) => {
      assert.equal(previous, '');
      await new Promise((resolve) => setTimeout(resolve, 20));
      value = CREATED;
    },
  };
  assert.equal(await readChangedLink(field, '', 'Devices Reader'), CREATED);
});

test('the link read refuses the previous link when the field did not change', async () => {
  const { readChangedLink } = await guards();
  const field = {
    inputValue: async () => PREVIOUS,
    waitForChange: () => Promise.resolve(),
  };
  await assert.rejects(
    () => readChangedLink(field, PREVIOUS, 'Devices Reader'),
    /still holds the previous link/,
  );
});

test('two cards with one recipient name stop the step before any action', async () => {
  const { assertOneInvitationCard } = await guards();
  assert.throws(
    () => assertOneInvitationCard('Devices Reader', 2),
    /shows 2 invitations for Devices Reader/,
  );
});

test('one card lets the step act, and a missing card fails with the count', async () => {
  const { assertOneInvitationCard } = await guards();
  assert.doesNotThrow(() => assertOneInvitationCard('Devices Reader', 1));
  assert.throws(
    () => assertOneInvitationCard('Devices Reader', 0),
    /shows 0 invitations for Devices Reader/,
  );
});
