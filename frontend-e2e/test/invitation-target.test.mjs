/**
 * Unit tests of the FS-09 invitation flow of the walk.
 *
 * The tests import the production `createInvitation` and `confirmInvitation` entrypoints and
 * run them against a page double over an isolated document model. No stack and no browser
 * binary is needed. `@playwright/test` is redirected to the double for this process only, so
 * `people.ts` keeps its production assertions and waits.
 */
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@playwright/test') {
      return {
        url: new URL('./support/playwright-double.mjs', import.meta.url).href,
        shortCircuit: true,
      };
    }
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (
        error.code === 'ERR_MODULE_NOT_FOUND' &&
        specifier.startsWith('.') &&
        context.parentURL?.includes('/frontend-e2e/walks/')
      ) {
        return nextResolve(`${specifier}.ts`, context);
      }
      throw error;
    }
  },
});

const { createInvitation, confirmInvitation } = await import(
  '../walks/lib/people.ts'
);
const { createInvitationScreen } = await import(
  './support/invitation-screen.mjs'
);

const PREVIOUS = 'https://review.example.org/invitation#previous-token';
const CREATED = 'https://review.example.org/invitation#created-token';
const PERSON = { name: 'Devices Reader', signInId: 'review-observer' };
const ENVIRONMENT = {};

test('the link read answers the new value when the field changes after a delay', async () => {
  const screen = createInvitationScreen({
    previousLink: PREVIOUS,
    createdLink: CREATED,
    linkDelayMs: 40,
  });
  assert.equal(
    await createInvitation(screen.page, ENVIRONMENT, PERSON, 'View devices'),
    CREATED,
  );
});

test('the link read waits for the first link when the page shows none before the click', async () => {
  const screen = createInvitationScreen({
    previousLink: null,
    createdLink: CREATED,
    linkDelayMs: 30,
  });
  assert.equal(
    await createInvitation(screen.page, ENVIRONMENT, PERSON, 'View devices'),
    CREATED,
  );
});

test('two cards with one recipient name stop the step before any action', async () => {
  const screen = createInvitationScreen({
    cards: [
      {
        name: PERSON.name,
        status: 'pending',
        subject: PERSON.signInId,
        reviewable: true,
      },
      { name: PERSON.name, status: 'accepted', reviewable: false },
    ],
  });
  await assert.rejects(
    () => confirmInvitation(screen.page, PERSON),
    /shows 2 invitations for Devices Reader/,
  );
  assert.deepEqual(screen.events, []);
  assert.equal(screen.cards[0].status, 'pending');
});

test('a second card that appears after Review identity stops the step before checking or confirming', async () => {
  const screen = createInvitationScreen({
    cards: [
      {
        name: PERSON.name,
        status: 'pending',
        subject: PERSON.signInId,
        reviewable: true,
      },
    ],
    hooks: {
      onReview: (_card, { addCard }) => {
        addCard({ name: PERSON.name, status: 'accepted' });
      },
    },
  });
  await assert.rejects(
    () => confirmInvitation(screen.page, PERSON),
    /shows 2 invitations for Devices Reader/,
  );
  assert.deepEqual(screen.events, ['review']);
  assert.equal(screen.cards[0].status, 'pending');
});

test('one matching card lets the step confirm its identity', async () => {
  const screen = createInvitationScreen({
    cards: [
      {
        name: PERSON.name,
        status: 'pending',
        subject: PERSON.signInId,
        reviewable: true,
      },
    ],
    hooks: {
      onConfirm: (card, { statusNode }) => {
        card.status = 'confirmed';
        statusNode.text = 'Status: confirmed';
      },
    },
  });
  await confirmInvitation(screen.page, PERSON);
  assert.deepEqual(screen.events, ['review', 'check', 'confirm']);
  assert.equal(screen.cards[0].status, 'confirmed');
});
