/**
 * An isolated model of the platform invitations page for the walk unit tests.
 *
 * The model mirrors the parts of the page that FS-09 uses: the create form, the link field,
 * the invitation cards, and the identity review. It reaches no stack. A scenario sets the
 * initial cards, the link delay, and the hooks that the page runs on review and confirm.
 */
import { createPage, element } from './playwright-double.mjs';

/** The identity checkbox label of the review region. */
export const IDENTITY_CHECKBOX =
  'I checked the recipient’s identity and permissions.';

/**
 * Build one invitations page.
 *
 * `previousLink` starts in the link field and `null` hides the field until the create answer.
 * `cards` lists the initial invitations. `hooks.onReview` and `hooks.onConfirm` run inside the
 * page handlers, as the application does.
 */
export function createInvitationScreen(options = {}) {
  const events = [];
  const cards = [];
  const linkField = element({
    role: 'textbox',
    label: 'Invitation link',
    value: options.previousLink ?? '',
    visible: options.previousLink != null,
  });
  const cardsNode = element({ role: 'list' });

  function addCard(spec) {
    const card = {
      name: spec.name,
      status: spec.status ?? 'pending',
      subject: spec.subject ?? 'review-observer',
      reviewable: spec.reviewable ?? true,
      reviewOpen: false,
      checked: false,
    };
    const statusNode = element({
      role: 'text',
      text: `Status: ${card.status}`,
    });
    const article = element({
      role: 'article',
      name: `Invitation for ${card.name}`,
      children: [statusNode],
    });
    let confirmButton;
    if (card.reviewable && card.status === 'pending') {
      article.children.push(
        element({
          role: 'button',
          name: 'Review identity',
          onClick: () => {
            events.push('review');
            if (!card.reviewOpen) {
              card.reviewOpen = true;
              const checkbox = element({
                role: 'checkbox',
                name: IDENTITY_CHECKBOX,
                onCheck: () => {
                  card.checked = true;
                  confirmButton.disabled = false;
                  events.push('check');
                },
              });
              confirmButton = element({
                role: 'button',
                name: 'Confirm identity and grant access',
                disabled: true,
                onClick: () => {
                  events.push('confirm');
                  options.hooks?.onConfirm?.(card, { statusNode });
                },
              });
              article.children.push(
                element({
                  role: 'region',
                  name: 'Confirm invited identity',
                  children: [
                    element({ role: 'text', text: card.subject }),
                    checkbox,
                    confirmButton,
                  ],
                }),
              );
            }
            options.hooks?.onReview?.(card, { addCard, statusNode });
          },
        }),
      );
    }
    cardsNode.children.push(article);
    cards.push(card);
    return { card, article, statusNode };
  }

  for (const spec of options.cards ?? []) addCard(spec);

  const recipient = element({ role: 'textbox', label: 'Recipient name' });
  const signInId = element({ role: 'textbox', label: 'Sign-in ID' });
  const permission = element({ role: 'checkbox', name: 'View devices' });
  const createButton = element({
    role: 'button',
    name: 'Create invitation',
    onClick: () => {
      events.push('create');
      setTimeout(() => {
        linkField.value =
          options.createdLink ??
          'https://review.example.org/invitation#created-token';
        linkField.visible = true;
      }, options.linkDelayMs ?? 0);
    },
  });

  const root = element({
    role: 'document',
    children: [
      element({ role: 'link', name: 'Platform invitations' }),
      element({ role: 'heading', name: 'Platform invitations', level: 1 }),
      element({
        role: 'form',
        children: [recipient, signInId, permission, createButton],
      }),
      linkField,
      element({ role: 'button', name: 'Refresh invitations' }),
      cardsNode,
    ],
  });

  return { page: createPage(root), events, cards, addCard };
}
