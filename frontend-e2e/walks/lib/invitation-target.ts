/**
 * The invitation link read and the admin card choice of the walk.
 *
 * The create form keeps the previous invitation link until the create answer arrives, and the
 * page labels a card by its recipient name only. Either fact lets a read or a click act on the
 * wrong invitation, so this module holds the two guards.
 *
 * This module stays free of `@playwright/test` and of TypeScript-only syntax, so the Node unit
 * tests load it by type stripping.
 */

/** The "Invitation link" field, as the link read needs it. */
export interface LinkField {
  /** The value that the field holds now. */
  inputValue(): Promise<string>;
  /** Resolve when the field holds a value that differs from `previous`. */
  waitForChange(previous: string): Promise<void>;
}

/**
 * Read the link of the invitation that the create request just made.
 *
 * The field holds the previous invitation's link until the answer arrives. A read before that
 * change answers the old invitation, so the read waits for the change first. It refuses an
 * empty link and an unchanged link.
 */
export async function readChangedLink(
  field: LinkField,
  previous: string,
  recipient: string,
): Promise<string> {
  await field.waitForChange(previous);
  const link = await field.inputValue();
  if (!link)
    throw new Error(`The invitation for ${recipient} produced no link.`);
  if (link === previous)
    throw new Error(
      `The invitation for ${recipient} still holds the previous link. The read did not wait for a new value.`,
    );
  return link;
}

/**
 * Stop the step unless the page shows exactly one card for one recipient name.
 *
 * The card label holds the recipient name only. A second invitation for the same name could
 * answer the confirm or the status assertion for the created invitation, so the step refuses to
 * act when the name matches more than one card.
 */
export function assertOneInvitationCard(name: string, count: number): void {
  if (count === 1) return;
  throw new Error(
    `The invitations page shows ${count} invitations for ${name}. This step created one invitation, so it stops instead of acting on another invitation. Use a fresh review stack.`,
  );
}
