import { signal, type WritableSignal } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  userPasswordResetFailureText,
  userPasswordResetRequestSchema,
  type UserDetail,
  type UserPasswordReset,
} from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import { UserPasswordResetDialog } from './user-password-reset-dialog';
import {
  RESET_PASSWORD_ALPHABET,
  RESET_PASSWORD_CHARACTER_ERROR,
  RESET_PASSWORD_COPY_FAILED_TEXT,
  RESET_PASSWORD_COPIED_TEXT,
  RESET_PASSWORD_DONE_LINE,
  RESET_PASSWORD_DONE_LABEL,
  RESET_PASSWORD_FAILED_LEAD,
  RESET_PASSWORD_LENGTH_ERROR,
  RESET_PASSWORD_NEXT_SIGN_IN_NOTE,
  RESET_PASSWORD_REQUEST_TEXT,
  RESET_PASSWORD_REFUSAL_TEXT,
  RESET_PASSWORD_SAVING_TEXT,
  RESET_PASSWORD_UNKNOWN_LEAD,
  RESET_PASSWORD_UNKNOWN_NETWORK,
  RESET_PASSWORD_UNKNOWN_OTHER,
  RESET_PASSWORD_UNKNOWN_TIMEOUT,
  createResetPassword,
  passwordResetFailedText,
  passwordResetProblem,
  passwordResetUnknownText,
} from './user-password-reset-messages';

const person = {
  id: '4f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
  displayName: 'Lee Tran',
};
const otherPerson = {
  id: '9a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d',
  displayName: 'Dana Fox',
};
const USER_ID = '110000000000000000001';
const OTHER_USER_ID = '110000000000000000002';
const NAME = 'Amara Okafor';
const EMAIL = 'amara.okafor@example.org';
const minutes = (count: number) =>
  new Date(Date.now() + count * 60_000).toISOString();
const typedValue = (label = 'Typed') =>
  `${label} ${crypto.randomUUID().slice(0, 8)}`;

const user = (extra: Partial<UserDetail> = {}): UserDetail => ({
  userId: USER_ID,
  primaryEmail: EMAIL,
  orgUnitPath: '/Students/High School',
  givenName: 'Amara',
  familyName: 'Okafor',
  fullName: NAME,
  suspended: false,
  suspensionReason: null,
  archived: false,
  lastLoginTime: minutes(-120),
  creationTime: minutes(-100000),
  twoStepEnrolled: true,
  isAdmin: false,
  isDelegatedAdmin: false,
  department: null,
  title: null,
  aliases: [],
  customSchemas: {},
  lastEntitySync: minutes(-3),
  stale: false,
  removedAt: null,
  recordVersion: 1,
  ...extra,
});

const answer = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

const reset = (
  outcome: UserPasswordReset['outcome'],
  reason: string | null = null,
  refusal: UserPasswordReset['refusal'] = null,
): Response => answer(200, { outcome, reason, refusal });

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

type Handler = (
  url: string,
  body: unknown,
  index: number,
) => Response | Promise<Response>;

interface Call {
  readonly url: string;
  readonly body: unknown;
}

function setup() {
  const session = signal<{ identity: typeof person } | null>({
    identity: person,
  });
  const interruptedPrincipalId = signal<string | null>(null);
  const interrupted = signal(false);
  const calls: Call[] = [];
  let handler: Handler = () => reset('done');
  const request = vi.fn((url: string, body?: unknown) => {
    calls.push({ url, body });
    return Promise.resolve().then(() => handler(url, body, calls.length - 1));
  });
  TestBed.configureTestingModule({
    providers: [
      {
        provide: AuthStore,
        useValue: {
          session,
          interrupted,
          interruptedPrincipalId,
          request,
        },
      },
    ],
  });
  const publicApi = {
    session,
    interrupted,
    interruptedPrincipalId,
    request,
    calls,
    setHandler(next: Handler) {
      handler = next;
    },
    posts() {
      return calls.filter((call) => call.url === '/api/users/password-resets');
    },
    reads() {
      return calls.filter(
        (call) =>
          call.url.startsWith('/api/users/password-resets/') &&
          call.body === undefined,
      );
    },
    open(options: { userId?: string; user?: UserDetail } = {}) {
      const fixture = TestBed.createComponent(UserPasswordResetDialog);
      fixture.componentRef.setInput('userId', options.userId ?? USER_ID);
      fixture.componentRef.setInput('user', options.user ?? user());
      const closed = vi.fn();
      fixture.componentInstance.closed.subscribe(closed);
      fixture.detectChanges();
      return new View(fixture, closed);
    },
  };
  return publicApi;
}

class View {
  readonly root: HTMLElement;
  readonly closed: ReturnType<typeof vi.fn>;

  constructor(
    readonly fixture: ComponentFixture<UserPasswordResetDialog>,
    closed: ReturnType<typeof vi.fn>,
  ) {
    this.root = fixture.nativeElement as HTMLElement;
    this.closed = closed;
  }

  get component(): UserPasswordResetDialog {
    return this.fixture.componentInstance;
  }

  detect(): void {
    this.fixture.detectChanges();
  }

  public clean(element: Element | null | undefined): string {
    if (!element) return '';
    const parts: string[] = [];
    const walk = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    while (walk.nextNode())
      if (
        !walk.currentNode.parentElement?.closest('.material-symbols-outlined')
      )
        parts.push(walk.currentNode.textContent ?? '');
    return parts.join(' ').replace(/\s+/g, ' ').trim();
  }

  text(selector: string): string {
    return this.clean(this.root.querySelector(selector));
  }

  texts(selector: string): string[] {
    return [...this.root.querySelectorAll(selector)].map((element) =>
      this.clean(element),
    );
  }

  buttons(): HTMLButtonElement[] {
    return [...this.root.querySelectorAll<HTMLButtonElement>('button')];
  }

  button(name: string): HTMLButtonElement {
    const found =
      this.buttons().find((element) => this.clean(element) === name) ??
      this.buttons().find(
        (element) => element.getAttribute('aria-label') === name,
      );
    if (!found) throw new Error(`No button ${name}`);
    return found;
  }

  closeX(): HTMLButtonElement {
    const found = this.root.querySelector<HTMLButtonElement>(
      '.export-tools button[aria-label="Close"]',
    );
    if (!found) throw new Error('No X button');
    return found;
  }

  clickCloseX(): void {
    this.closeX().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    this.detect();
  }

  click(name: string, detail = 0): void {
    this.button(name).dispatchEvent(
      new MouseEvent('click', { bubbles: true, detail }),
    );
    this.detect();
  }

  input(): HTMLInputElement | null {
    return this.root.querySelector<HTMLInputElement>('input[matinput]');
  }

  type(value: string): void {
    const input = this.input();
    if (!input) throw new Error('No password input');
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    this.detect();
  }

  blur(): void {
    const input = this.input();
    if (!input) throw new Error('No password input');
    input.dispatchEvent(new Event('blur'));
    this.detect();
  }

  choose(option: 'auto' | 'typed'): void {
    const instance = this.component as unknown as {
      chooseOption(value: 'auto' | 'typed'): void;
    };
    instance.chooseOption(option);
    this.detect();
  }

  setNextSignIn(value: boolean): void {
    const instance = this.component as unknown as {
      changeAtNextSignIn: WritableSignal<boolean>;
    };
    instance.changeAtNextSignIn.set(value);
    this.detect();
  }

  secret(): string {
    const instance = this.component as unknown as { secret: () => string };
    return instance.secret();
  }

  submit(): void {
    const instance = this.component as unknown as {
      submit(click?: MouseEvent): void;
    };
    instance.submit(new MouseEvent('click', { detail: 1 }));
    this.detect();
  }

  escape(): void {
    const section = this.root.querySelector('section')!;
    section.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
    this.detect();
  }

  scrim(detail = 0): void {
    this.root
      .querySelector('.picker-scrim')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true, detail }));
    this.detect();
  }

  async tick(rounds = 40): Promise<void> {
    for (let index = 0; index < rounds; index++) {
      await Promise.resolve();
      this.detect();
    }
  }
}

async function start(view: View): Promise<void> {
  view.click('Reset password');
  await view.tick();
}

let active: ReturnType<typeof setup>;
let clipboardDescriptor: PropertyDescriptor | undefined;
let clipboardWrite: ReturnType<typeof vi.fn> | undefined;

beforeEach(() => {
  freshHarness();
  clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  clipboardWrite = vi.fn(() => Promise.resolve());
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: clipboardWrite },
  });
});

afterEach(() => {
  vi.useRealTimers();
  if (clipboardDescriptor) {
    Object.defineProperty(navigator, 'clipboard', clipboardDescriptor);
  } else {
    Reflect.deleteProperty(navigator, 'clipboard');
  }
  active = undefined as unknown as ReturnType<typeof setup>;
});

function freshHarness(): void {
  TestBed.resetTestingModule();
  active = setup();
}

describe('password reset first step', () => {
  it('opens with the approved first-step texts and choices', () => {
    const view = active.open();
    expect(view.text('h2')).toBe('Reset password');
    expect(view.text('.export-sub')).toBe(`${NAME} · ${EMAIL}`);
    expect(view.text('.plain')).toBe(
      'The new password replaces the present password now.',
    );
    expect(view.text('.list-label')).toBe('New password');
    expect(view.texts('mat-radio-button')).toEqual([
      'Create a password automatically',
      'Enter a password',
    ]);
    expect(
      view.root
        .querySelector('mat-radio-button[value="auto"]')
        ?.classList.contains('mat-mdc-radio-checked'),
    ).toBe(true);
    expect(view.root.querySelector('mat-checkbox')?.className).toContain(
      'mat-mdc-checkbox-checked',
    );
    expect(view.buttons().map((button) => view.clean(button))).toEqual([
      '',
      '',
      'Cancel',
      'Reset password',
    ]);
    expect(view.button('Reset password').disabled).toBe(false);
    expect(view.input()).toBeNull();
    expect(view.root.querySelector('form')).toBeNull();
  });

  it('shows the Password field only for Enter a password, with safe attributes and no name', () => {
    const view = active.open();
    view.choose('typed');
    const input = view.input()!;
    expect(view.text('mat-label')).toBe('Password');
    expect(input.type).toBe('text');
    expect(input.getAttribute('autocomplete')).toBe('off');
    expect(input.getAttribute('autocapitalize')).toBe('off');
    expect(input.getAttribute('spellcheck')).toBe('false');
    expect(input.hasAttribute('name')).toBe(false);
    expect(view.root.querySelector('form')).toBeNull();
    expect(view.button('Reset password').disabled).toBe(true);
  });

  it('validates length first, then printable ASCII, and never trims the value', () => {
    const view = active.open();
    view.choose('typed');
    view.type('a'.repeat(7));
    view.blur();
    expect(view.text('.field-error')).toBe(RESET_PASSWORD_LENGTH_ERROR);
    expect(view.button('Reset password').disabled).toBe(true);

    view.type(String.fromCharCode(0xe9).repeat(8));
    expect(view.text('.field-error')).toBe(RESET_PASSWORD_CHARACTER_ERROR);
    expect(view.button('Reset password').disabled).toBe(true);

    view.type('a'.repeat(100));
    expect(view.root.querySelector('.field-error')).toBeNull();
    expect(view.button('Reset password').disabled).toBe(false);

    view.type('a'.repeat(101));
    view.blur();
    expect(view.text('.field-error')).toBe(RESET_PASSWORD_LENGTH_ERROR);
    expect(view.button('Reset password').disabled).toBe(true);

    view.type('a'.repeat(6) + String.fromCharCode(7));
    expect(view.text('.field-error')).toBe(RESET_PASSWORD_LENGTH_ERROR);
    view.type('a'.repeat(7) + String.fromCharCode(7));
    expect(view.text('.field-error')).toBe(RESET_PASSWORD_CHARACTER_ERROR);

    for (const valid of [
      'a'.repeat(8),
      'a'.repeat(100),
      ` ${crypto.randomUUID().slice(0, 6)} `,
      crypto.randomUUID().slice(0, 8),
    ]) {
      view.type(valid);
      expect(passwordResetProblem(valid)).toBeNull();
      expect(view.secret() === valid).toBe(true);
      expect(view.button('Reset password').disabled).toBe(false);
    }
    for (const invalid of [
      'a'.repeat(7),
      'a'.repeat(101),
      'abcd' + String.fromCharCode(0xe9) + '123',
      'abcd' + String.fromCharCode(9) + '123',
    ]) {
      expect(passwordResetProblem(invalid)).not.toBeNull();
    }
  });

  it('shows the length error only after blur, then follows the input', () => {
    const view = active.open();
    view.choose('typed');
    view.type('a'.repeat(5));
    expect(view.root.querySelector('.field-error')).toBeNull();
    expect(view.input()?.getAttribute('aria-invalid')).not.toBe('true');
    view.blur();
    expect(view.text('.field-error')).toBe(RESET_PASSWORD_LENGTH_ERROR);
    expect(view.input()?.getAttribute('aria-invalid')).toBe('true');
    expect(view.input()?.getAttribute('aria-describedby')).toBe(
      'reset-password-error',
    );
    view.type(String.fromCharCode(0xe9).repeat(8));
    expect(view.text('.field-error')).toBe(RESET_PASSWORD_CHARACTER_ERROR);
    view.type(typedValue());
    expect(view.root.querySelector('.field-error')).toBeNull();
    expect(view.input()?.getAttribute('aria-invalid')).not.toBe('true');
  });

  it('sends the typed value exactly, with spaces, and a new request ID for each select', async () => {
    const typed = `  ${typedValue()}  `;
    active.setHandler(() => reset('failed', 'request-failed'));
    const view = active.open();
    view.choose('typed');
    view.type(typed);
    expect(view.button('Reset password').disabled).toBe(false);
    await start(view);
    view.click('Reset again');
    await view.tick();
    expect(view.secret() === typed).toBe(true);
    expect(view.input()?.value === typed).toBe(true);
    await start(view);

    const posts = active.posts();
    expect(posts.length).toBe(2);
    const first = userPasswordResetRequestSchema.parse(posts[0].body);
    const second = userPasswordResetRequestSchema.parse(posts[1].body);
    expect(first['password'] === typed).toBe(true);
    expect(second['password'] === typed).toBe(true);
    expect(first.requestId === second.requestId).toBe(false);
    expect(first.userId).toBe(USER_ID);
    expect(first.changeAtNextSignIn).toBe(true);
  });

  it('turns the next-sign-in checkbox off in the request and hides the Done note', async () => {
    active.setHandler(() => reset('done'));
    const view = active.open();
    view.setNextSignIn(false);
    await start(view);
    const body = userPasswordResetRequestSchema.parse(active.posts()[0].body);
    expect(body.changeAtNextSignIn).toBe(false);
    expect(
      (view.root.textContent ?? '').includes(RESET_PASSWORD_NEXT_SIGN_IN_NOTE),
    ).toBe(false);
  });

  it('hides the Created password creation until the select', async () => {
    const spy = vi.spyOn(crypto, 'getRandomValues');
    active.setHandler(() => reset('done'));
    const view = active.open();
    view.choose('typed');
    view.type(typedValue());
    expect(spy).toBeDefined();
    expect(spy.mock.calls.length).toBe(0);
    view.choose('auto');
    expect(spy.mock.calls.length).toBe(0);
    await start(view);
    expect(spy.mock.calls.length).toBeGreaterThanOrEqual(1);
    const body = userPasswordResetRequestSchema.parse(active.posts()[0].body);
    expect(body.password.length).toBe(16);
    spy.mockRestore();
  });
});

describe('created password', () => {
  it('creates 1000 passwords of 16 permitted characters each', () => {
    for (let index = 0; index < 1000; index++) {
      const value = createResetPassword();
      expect(value.length).toBe(16);
      expect(
        [...value].every((char) => RESET_PASSWORD_ALPHABET.includes(char)),
      ).toBe(true);
    }
    expect(RESET_PASSWORD_ALPHABET.length).toBe(57);
    for (const missing of ['0', 'O', '1', 'l', 'I']) {
      expect(RESET_PASSWORD_ALPHABET.includes(missing)).toBe(false);
    }
  });

  it('uses crypto.getRandomValues and discards each uneven byte', () => {
    const spy = vi.spyOn(crypto, 'getRandomValues');
    const value = createResetPassword();
    expect(value.length).toBe(16);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();

    // 229 is above 227, so it is discarded. The next byte 0 gives 'A'.
    const source = (target: Uint8Array<ArrayBuffer>) => {
      target.fill(0);
      target[0] = 229;
    };
    const generated = createResetPassword(source);
    expect(generated === 'A'.repeat(16)).toBe(true);
    expect(RESET_PASSWORD_ALPHABET[229 % 57]).toBe('B');

    const allDiscarded = (target: Uint8Array<ArrayBuffer>) => {
      target.fill(228);
    };
    expect(() => createResetPassword(allDiscarded)).toThrow(
      'The byte source returned no usable byte.',
    );
  });
});

describe('reset request outcomes', () => {
  it('shows Done only for done, with the dialog password, Copy password, warning, and Done', async () => {
    active.setHandler(() => reset('done'));
    const view = active.open();
    await start(view);
    const body = userPasswordResetRequestSchema.parse(active.posts()[0].body);
    expect(view.text('.result-line')).toBe(RESET_PASSWORD_DONE_LINE);
    expect(view.text('.secret dt')).toBe('New password');
    expect(view.text('.secret dd') === body.password).toBe(true);
    expect(view.text('.warn-block')).toBe(
      'Copy this password now. Campus Commander cannot show it again.',
    );
    expect(view.texts('.step p')).toContain(RESET_PASSWORD_NEXT_SIGN_IN_NOTE);
    expect(view.button('Copy password')).toBeTruthy();
    expect(view.button('Done')).toBeTruthy();
    expect(/\bS4-/.test(view.root.textContent ?? '')).toBe(false);
    expect(view.root.querySelector('a') === null).toBe(true);
    expect(view.root.querySelector('input') === null).toBe(true);
    expect(view.root.innerHTML.includes('data-password')).toBe(false);
    for (const attribute of view.root.querySelectorAll('*')) {
      for (const name of attribute.getAttributeNames()) {
        expect(attribute.getAttribute(name) === body.password).toBe(false);
      }
    }
    expect(view.secret() === body.password).toBe(true);
  });

  it('keeps the Done password selectable and copies it exactly, then shows Password copied.', async () => {
    active.setHandler(() => reset('done'));
    const view = active.open();
    await start(view);
    const shown = view.secret();
    const copy = view.button('Copy password');
    copy.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    await view.tick();
    expect(clipboardWrite).toHaveBeenCalledTimes(1);
    expect(clipboardWrite?.mock.calls[0][0] === shown).toBe(true);
    expect(view.text('.export-state')).toBe(RESET_PASSWORD_COPIED_TEXT);
    expect(view.text('.secret dd') === shown).toBe(true);
    expect(view.secret() === shown).toBe(true);
  });

  it('shows the copy refused text and keeps the value selectable when the clipboard fails', async () => {
    clipboardWrite?.mockRejectedValueOnce(new Error('denied'));
    active.setHandler(() => reset('done'));
    const view = active.open();
    await start(view);
    const shown = view.secret();
    view.click('Copy password');
    await view.tick();
    expect(view.text('.export-state')).toBe(RESET_PASSWORD_COPY_FAILED_TEXT);
    expect(view.text('.secret dd') === shown).toBe(true);
    const dd = view.root.querySelector('.secret dd')!;
    expect(dd.textContent === shown).toBe(true);
    expect(
      view.root.querySelector('.secret dd')?.getAttribute('style'),
    ).toBeNull();
  });

  it('shows Unknown with the approved network-failure text, Close and Reset again, and no password', async () => {
    active.setHandler(() => reset('unknown', 'network-failure'));
    const view = active.open();
    await start(view);
    const sent = userPasswordResetRequestSchema.parse(
      active.posts()[0].body,
    ).password;
    expect(view.text('.warn-block .lead')).toBe(RESET_PASSWORD_UNKNOWN_LEAD);
    expect(view.texts('.warn-block p')[1]).toBe(RESET_PASSWORD_UNKNOWN_NETWORK);
    expect(view.button('Close')).toBeTruthy();
    expect(view.button('Reset again')).toBeTruthy();
    expect(view.root.querySelector('.secret') === null).toBe(true);
    expect(view.root.innerHTML.includes(sent)).toBe(false);
    expect(
      (view.root.textContent ?? '').includes('The password did not change'),
    ).toBe(false);
    expect(view.secret() === '').toBe(true);
  });

  it('shows Unknown for request-failed and permission-denied with the dialog text, never the Failed text', async () => {
    for (const reason of ['request-failed', 'permission-denied']) {
      active.setHandler(() => reset('unknown', reason));
      const view = active.open();
      await start(view);
      expect(view.text('.warn-block .lead')).toBe(RESET_PASSWORD_UNKNOWN_LEAD);
      expect(view.texts('.warn-block p')[1]).toBe(RESET_PASSWORD_UNKNOWN_OTHER);
      expect(userPasswordResetFailureText('unknown', reason)).toBe(
        'Google did not confirm the new password.',
      );
      expect(
        (view.root.textContent ?? '').includes(passwordResetFailedText(reason)),
      ).toBe(false);
      view.fixture.destroy();
      freshHarness();
    }
  });

  it('shows Failed for request-failed and permission-denied with the contract failure text, Close and Reset again, and no password', async () => {
    for (const reason of ['request-failed', 'permission-denied']) {
      active.setHandler(() => reset('failed', reason));
      const view = active.open();
      await start(view);
      expect(view.text('.warn-block .lead')).toBe(RESET_PASSWORD_FAILED_LEAD);
      expect(view.texts('.warn-block p')[1]).toBe(
        userPasswordResetFailureText('failed', reason),
      );
      expect(view.button('Close')).toBeTruthy();
      expect(view.button('Reset again')).toBeTruthy();
      expect(view.root.querySelector('.secret') === null).toBe(true);
      expect(view.secret() === '').toBe(true);
      expect(
        (view.root.textContent ?? '').includes(
          'The new password is not confirmed',
        ),
      ).toBe(false);
      view.fixture.destroy();
      freshHarness();
    }
  });

  it('shows each failed refusal text with Close alone', async () => {
    for (const refusal of [
      'google-administrator',
      'connection-account',
      'campus-commander-account',
    ] as const) {
      active.setHandler(() => reset('failed', 'account-protected', refusal));
      const view = active.open();
      await start(view);
      expect(view.text('.warn-block .lead')).toBe(RESET_PASSWORD_FAILED_LEAD);
      expect(view.texts('.warn-block p')[1]).toBe(
        RESET_PASSWORD_REFUSAL_TEXT[refusal],
      );
      expect(view.button('Close')).toBeTruthy();
      expect(
        view.buttons().some((button) => view.clean(button) === 'Reset again'),
      ).toBe(false);
      expect(view.secret() === '').toBe(true);
      view.fixture.destroy();
      freshHarness();
    }
  });

  it('reads GET each 2 seconds on running and shows Unknown after 45 seconds', async () => {
    vi.useFakeTimers();
    active.setHandler((url) =>
      url === '/api/users/password-resets'
        ? reset('running')
        : reset('running'),
    );
    const view = active.open();
    await start(view);
    expect(view.text('.wait')).toBe(RESET_PASSWORD_SAVING_TEXT);
    expect(view.root.querySelector('mat-progress-bar')).toBeTruthy();
    expect(active.reads().length).toBe(0);

    await vi.advanceTimersByTimeAsync(2_000);
    await view.tick();
    expect(active.reads().length).toBe(1);
    expect(active.reads()[0].url).toBe(
      `/api/users/password-resets/${userPasswordResetRequestSchema.parse(active.posts()[0].body).requestId}`,
    );

    await vi.advanceTimersByTimeAsync(2_000);
    await view.tick();
    expect(active.reads().length).toBe(2);

    await vi.advanceTimersByTimeAsync(41_000);
    await view.tick();
    expect(view.text('.warn-block .lead')).toBe(RESET_PASSWORD_UNKNOWN_LEAD);
    expect(view.texts('.warn-block p')[1]).toBe(RESET_PASSWORD_UNKNOWN_TIMEOUT);
    expect(view.secret() === '').toBe(true);
    const readsAtTimeout = active.reads().length;
    await vi.advanceTimersByTimeAsync(10_000);
    await view.tick();
    expect(active.reads().length).toBe(readsAtTimeout);
  });

  it('repeats the same POST once for the first 404 password-reset-not-found read', async () => {
    vi.useFakeTimers();
    let postCount = 0;
    let readCount = 0;
    active.setHandler((url) => {
      if (url === '/api/users/password-resets') {
        postCount++;
        return postCount === 1 ? reset('running') : reset('running');
      }
      readCount++;
      if (readCount === 1) {
        return answer(404, { reason: 'password-reset-not-found' });
      }
      return reset('done');
    });
    const view = active.open();
    await start(view);
    await view.tick();
    expect(active.posts().length).toBe(1);
    expect(active.reads().length).toBe(0);
    await vi.advanceTimersByTimeAsync(2_000);
    await view.tick();
    const posts = active.posts();
    expect(posts.length).toBe(2);
    expect(
      JSON.stringify(posts[1].body) === JSON.stringify(posts[0].body),
    ).toBe(true);
    expect(active.reads().length).toBe(1);
    expect(view.text('.result-line')).toBe('');
    await vi.advanceTimersByTimeAsync(2_000);
    await view.tick();
    expect(active.reads().length).toBe(2);
    expect(view.text('.result-line')).toBe(RESET_PASSWORD_DONE_LINE);
    expect(active.posts().length).toBe(2);
  });

  it('keeps reading after a 403 to the repeat and ends with the outcome of the read', async () => {
    vi.useFakeTimers();
    let postCount = 0;
    let readCount = 0;
    active.setHandler((url) => {
      if (url === '/api/users/password-resets') {
        postCount++;
        if (postCount === 1) return reset('running');
        return answer(403, { reason: 'forbidden' });
      }
      readCount++;
      if (readCount === 1) {
        return answer(404, { reason: 'password-reset-not-found' });
      }
      return reset('done');
    });
    const view = active.open();
    await start(view);
    await view.tick();
    expect(active.posts().length).toBe(1);
    expect(active.reads().length).toBe(0);
    await vi.advanceTimersByTimeAsync(2_000);
    await view.tick();
    expect(active.posts().length).toBe(2);
    expect(view.text('.warn-block') === '').toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    await view.tick();
    expect(view.text('.result-line')).toBe(RESET_PASSWORD_DONE_LINE);
    expect(
      (view.root.textContent ?? '').includes(RESET_PASSWORD_FAILED_LEAD),
    ).toBe(false);
  });

  it('keeps the repeat result when a delayed first POST 409 arrives after the repeat starts', async () => {
    vi.useFakeTimers();
    const firstPost = deferred<Response>();
    const repeatPost = deferred<Response>();
    let postCount = 0;
    let readCount = 0;
    active.setHandler((url) => {
      if (url === '/api/users/password-resets') {
        postCount += 1;
        return postCount === 1 ? firstPost.promise : repeatPost.promise;
      }
      readCount += 1;
      return readCount === 1
        ? answer(404, { reason: 'password-reset-not-found' })
        : reset('running');
    });
    const view = active.open();
    await start(view);
    await view.tick();
    expect(active.posts().length).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000);
    await view.tick();
    expect(active.posts().length).toBe(2);
    expect(
      JSON.stringify(active.posts()[1].body) ===
        JSON.stringify(active.posts()[0].body),
    ).toBe(true);
    firstPost.resolve(answer(409, { reason: 'reset-running' }));
    await view.tick();
    expect(view.root.querySelector('.warn-block') === null).toBe(true);
    expect(view.text('.wait')).toBe(RESET_PASSWORD_SAVING_TEXT);
    repeatPost.resolve(reset('done'));
    await view.tick();
    expect(view.text('.result-line')).toBe(RESET_PASSWORD_DONE_LINE);
    expect(active.posts().length).toBe(2);
    view.fixture.destroy();
  });

  it('keeps the repeat done when the delayed first POST 409 arrives after that done', async () => {
    vi.useFakeTimers();
    const firstPost = deferred<Response>();
    let postCount = 0;
    let readCount = 0;
    active.setHandler((url) => {
      if (url === '/api/users/password-resets') {
        postCount += 1;
        return postCount === 1 ? firstPost.promise : reset('done');
      }
      readCount += 1;
      return readCount === 1
        ? answer(404, { reason: 'password-reset-not-found' })
        : reset('running');
    });
    const view = active.open();
    await start(view);
    await view.tick();
    await vi.advanceTimersByTimeAsync(2_000);
    await view.tick();
    expect(active.posts().length).toBe(2);
    expect(view.text('.result-line')).toBe(RESET_PASSWORD_DONE_LINE);
    firstPost.resolve(answer(409, { reason: 'reset-running' }));
    await view.tick();
    expect(view.text('.result-line')).toBe(RESET_PASSWORD_DONE_LINE);
    expect(view.root.querySelector('.warn-block .lead') === null).toBe(true);
    expect(active.posts().length).toBe(2);
    view.fixture.destroy();
  });

  it('keeps the immediate 409 Failed result when no repeat starts', async () => {
    vi.useFakeTimers();
    active.setHandler((url, _body, index) =>
      index === 0 ? answer(409, { reason: 'reset-running' }) : reset('running'),
    );
    const view = active.open();
    await start(view);
    await view.tick();
    expect(view.text('.warn-block .lead')).toBe(RESET_PASSWORD_FAILED_LEAD);
    expect(view.texts('.warn-block p')[1]).toBe(
      RESET_PASSWORD_REQUEST_TEXT.resetRunning,
    );
    await vi.advanceTimersByTimeAsync(2_000);
    await view.tick();
    expect(active.posts().length).toBe(1);
    expect(active.reads().length).toBe(0);
    view.fixture.destroy();
  });

  it('does not fail when a delayed first 409 meets a refused repeat and reads never confirm', async () => {
    vi.useFakeTimers();
    const firstPost = deferred<Response>();
    let postCount = 0;
    let readCount = 0;
    active.setHandler((url) => {
      if (url === '/api/users/password-resets') {
        postCount += 1;
        return postCount === 1
          ? firstPost.promise
          : answer(403, { reason: 'forbidden' });
      }
      readCount += 1;
      return readCount === 1
        ? answer(404, { reason: 'password-reset-not-found' })
        : reset('running');
    });
    const view = active.open();
    await start(view);
    await view.tick();
    await vi.advanceTimersByTimeAsync(2_000);
    await view.tick();
    expect(active.posts().length).toBe(2);
    expect(view.root.querySelector('.warn-block') === null).toBe(true);
    firstPost.resolve(answer(409, { reason: 'reset-running' }));
    await view.tick();
    expect(view.root.querySelector('.warn-block') === null).toBe(true);
    await vi.advanceTimersByTimeAsync(43_000);
    await view.tick();
    expect(view.text('.warn-block .lead')).toBe(RESET_PASSWORD_UNKNOWN_LEAD);
    expect(view.texts('.warn-block p')[1]).toBe(RESET_PASSWORD_UNKNOWN_TIMEOUT);
    expect(view.secret() === '').toBe(true);
    view.fixture.destroy();
  });

  it('keeps reading while the repeat POST stays pending and shows a ready done', async () => {
    vi.useFakeTimers();
    const repeatHeld = deferred<Response>();
    let postCount = 0;
    let readCount = 0;
    active.setHandler((url) => {
      if (url === '/api/users/password-resets') {
        postCount += 1;
        return postCount === 1
          ? answer(503, { reason: 'user-store-unavailable' })
          : repeatHeld.promise;
      }
      readCount += 1;
      return readCount === 1
        ? answer(404, { reason: 'password-reset-not-found' })
        : reset('done');
    });
    const view = active.open();
    await start(view);
    await view.tick();
    await vi.advanceTimersByTimeAsync(2_000);
    await view.tick();
    expect(active.posts().length).toBe(2);
    expect(view.text('.result-line') === '').toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    await view.tick();
    expect(readCount).toBe(2);
    expect(view.text('.result-line')).toBe(RESET_PASSWORD_DONE_LINE);
    repeatHeld.resolve(answer(403, { reason: 'forbidden' }));
    await view.tick();
    expect(view.text('.result-line')).toBe(RESET_PASSWORD_DONE_LINE);
    expect(view.root.querySelector('.warn-block .lead') === null).toBe(true);
    expect(active.posts().length).toBe(2);
    view.fixture.destroy();
  });

  it('shows Unknown after 45 seconds when the repeat stays pending and no read confirms', async () => {
    vi.useFakeTimers();
    const repeatHeld = deferred<Response>();
    let postCount = 0;
    let readCount = 0;
    active.setHandler((url) => {
      if (url === '/api/users/password-resets') {
        postCount += 1;
        return postCount === 1
          ? answer(503, { reason: 'user-store-unavailable' })
          : repeatHeld.promise;
      }
      readCount += 1;
      return readCount === 1
        ? answer(404, { reason: 'password-reset-not-found' })
        : reset('running');
    });
    const view = active.open();
    await start(view);
    await view.tick();
    await vi.advanceTimersByTimeAsync(2_000);
    await view.tick();
    expect(active.posts().length).toBe(2);
    await vi.advanceTimersByTimeAsync(43_000);
    await view.tick();
    expect(view.text('.warn-block .lead')).toBe(RESET_PASSWORD_UNKNOWN_LEAD);
    expect(view.texts('.warn-block p')[1]).toBe(RESET_PASSWORD_UNKNOWN_TIMEOUT);
    const readsAtTimeout = active.reads().length;
    await vi.advanceTimersByTimeAsync(5_000);
    await view.tick();
    expect(active.reads().length).toBe(readsAtTimeout);
    repeatHeld.resolve(reset('done'));
    await view.tick();
    expect(view.text('.warn-block .lead')).toBe(RESET_PASSWORD_UNKNOWN_LEAD);
    expect(view.root.querySelector('.secret') === null).toBe(true);
    expect(view.secret() === '').toBe(true);
    view.fixture.destroy();
  });

  it('keeps reading while a status read stays pending and accepts a later ready done', async () => {
    vi.useFakeTimers();
    const firstRead = deferred<Response>();
    let readCount = 0;
    active.setHandler((url) => {
      if (url === '/api/users/password-resets') return reset('running');
      readCount += 1;
      if (readCount === 1) return firstRead.promise;
      return reset('done');
    });
    const view = active.open();
    await start(view);
    await view.tick();
    await vi.advanceTimersByTimeAsync(2_000);
    await view.tick();
    expect(readCount).toBe(1);
    expect(view.text('.result-line') === '').toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    await view.tick();
    expect(readCount).toBe(2);
    expect(view.text('.result-line')).toBe(RESET_PASSWORD_DONE_LINE);
    firstRead.resolve(reset('unknown', 'network-failure'));
    await view.tick();
    expect(view.text('.result-line')).toBe(RESET_PASSWORD_DONE_LINE);
    expect(view.root.querySelector('.warn-block .lead') === null).toBe(true);
    view.fixture.destroy();
  });

  it('shows Unknown after 45 seconds while the first read stays pending and ignores a late done', async () => {
    vi.useFakeTimers();
    const firstRead = deferred<Response>();
    let readCount = 0;
    active.setHandler((url) => {
      if (url === '/api/users/password-resets') return reset('running');
      readCount += 1;
      return readCount === 1 ? firstRead.promise : reset('running');
    });
    const view = active.open();
    await start(view);
    await view.tick();
    await vi.advanceTimersByTimeAsync(2_000);
    await view.tick();
    expect(readCount).toBe(1);
    await vi.advanceTimersByTimeAsync(43_000);
    await view.tick();
    expect(view.text('.warn-block .lead')).toBe(RESET_PASSWORD_UNKNOWN_LEAD);
    expect(view.texts('.warn-block p')[1]).toBe(RESET_PASSWORD_UNKNOWN_TIMEOUT);
    expect(readCount).toBeGreaterThan(1);
    firstRead.resolve(reset('done'));
    await view.tick();
    expect(view.text('.warn-block .lead')).toBe(RESET_PASSWORD_UNKNOWN_LEAD);
    expect(view.root.querySelector('.secret') === null).toBe(true);
    expect(view.secret() === '').toBe(true);
    view.fixture.destroy();
  });

  it('does not repeat a second 404 password-reset-not-found read', async () => {
    vi.useFakeTimers();
    active.setHandler((url) => {
      if (url === '/api/users/password-resets') return reset('running');
      return answer(404, { reason: 'password-reset-not-found' });
    });
    const view = active.open();
    await start(view);
    await view.tick();
    expect(active.posts().length).toBe(1);
    expect(active.reads().length).toBe(0);
    await vi.advanceTimersByTimeAsync(2_000);
    await view.tick();
    expect(active.posts().length).toBe(2);
    await vi.advanceTimersByTimeAsync(2_000);
    await view.tick();
    expect(active.posts().length).toBe(2);
    await vi.advanceTimersByTimeAsync(2_000);
    await view.tick();
    expect(active.posts().length).toBe(2);
    expect(view.text('.warn-block .lead') === '').toBe(true);
    await vi.advanceTimersByTimeAsync(39_000);
    await view.tick();
    expect(active.posts().length).toBe(2);
    expect(view.text('.warn-block .lead')).toBe(RESET_PASSWORD_UNKNOWN_LEAD);
  });

  it('polls after a lost POST connection, 5xx, and a schema-refused 200 answer', async () => {
    for (const first of [
      () => Promise.reject(new TypeError('Failed to fetch')),
      () => answer(503, { reason: 'user-store-unavailable' }),
      () => answer(200, { outcome: 'running', reason: null, refusal: null }),
      () => answer(200, { wrong: true }),
      () => new Response('not json', { status: 200 }),
    ]) {
      vi.useFakeTimers();
      active.setHandler((url, _body, index) =>
        index === 0 ? first() : reset('done'),
      );
      const view = active.open();
      await start(view);
      await view.tick();
      expect(active.reads().length).toBe(0);
      await vi.advanceTimersByTimeAsync(2_000);
      await view.tick();
      expect(active.reads().length).toBeGreaterThanOrEqual(1);
      expect(view.text('.result-line')).toBe(RESET_PASSWORD_DONE_LINE);
      expect(active.posts().length).toBe(1);
      view.fixture.destroy();
      vi.useRealTimers();
      freshHarness();
    }
  });

  it('reads the result while the first POST stays pending, with and without a ready result', async () => {
    vi.useFakeTimers();
    const heldPost = deferred<Response>();
    active.setHandler((url) => {
      if (url === '/api/users/password-resets') return heldPost.promise;
      return reset('done');
    });
    const view = active.open();
    await start(view);
    expect(active.posts().length).toBe(1);
    expect(active.reads().length).toBe(0);
    await vi.advanceTimersByTimeAsync(2_000);
    await view.tick();
    expect(active.reads().length).toBe(1);
    expect(view.text('.result-line')).toBe(RESET_PASSWORD_DONE_LINE);
    heldPost.resolve(reset('failed', 'request-failed'));
    await view.tick();
    expect(view.text('.result-line')).toBe(RESET_PASSWORD_DONE_LINE);
    expect(view.text('.warn-block .lead') === RESET_PASSWORD_FAILED_LEAD).toBe(
      false,
    );
    expect(active.posts().length).toBe(1);

    view.fixture.destroy();
    freshHarness();
    const heldForever = deferred<Response>();
    active.setHandler((url) => {
      if (url === '/api/users/password-resets') return heldForever.promise;
      return reset('running');
    });
    const waiting = active.open();
    await start(waiting);
    await vi.advanceTimersByTimeAsync(2_000);
    await waiting.tick();
    expect(active.reads().length).toBeGreaterThanOrEqual(1);
    expect(waiting.text('.wait')).toBe(RESET_PASSWORD_SAVING_TEXT);
    await vi.advanceTimersByTimeAsync(43_000);
    await waiting.tick();
    expect(waiting.text('.warn-block .lead')).toBe(RESET_PASSWORD_UNKNOWN_LEAD);
    expect(waiting.texts('.warn-block p')[1]).toBe(
      RESET_PASSWORD_UNKNOWN_TIMEOUT,
    );
    expect(waiting.secret() === '').toBe(true);
    const readsAtTimeout = active.reads().length;
    await vi.advanceTimersByTimeAsync(5_000);
    await waiting.tick();
    expect(active.reads().length).toBe(readsAtTimeout);
    heldForever.resolve(reset('done'));
    await waiting.tick();
    expect(waiting.root.querySelector('.secret') === null).toBe(true);
  });

  it('shows Failed for each first POST 4xx answer', async () => {
    const cases = [
      {
        status: 403,
        body: { reason: 'forbidden' },
        text: RESET_PASSWORD_REQUEST_TEXT.forbidden,
        closeOnly: true,
      },
      {
        status: 404,
        body: { reason: 'user-not-found' },
        text: RESET_PASSWORD_REQUEST_TEXT.notFound,
        closeOnly: true,
      },
      {
        status: 409,
        body: { reason: 'reset-running' },
        text: RESET_PASSWORD_REQUEST_TEXT.resetRunning,
        closeOnly: false,
      },
      {
        status: 409,
        body: { reason: 'connection-changed' },
        text: RESET_PASSWORD_REQUEST_TEXT.connectionChanged,
        closeOnly: false,
      },
      {
        status: 409,
        body: { reason: 'other' },
        text: RESET_PASSWORD_REQUEST_TEXT.generic,
        closeOnly: false,
      },
      {
        status: 400,
        body: { reason: 'bad' },
        text: RESET_PASSWORD_REQUEST_TEXT.generic,
        closeOnly: false,
      },
      {
        status: 422,
        body: { reason: 'bad' },
        text: RESET_PASSWORD_REQUEST_TEXT.generic,
        closeOnly: false,
      },
    ];
    for (const item of cases) {
      active.setHandler(() => answer(item.status, item.body));
      const view = active.open();
      await start(view);
      expect(view.text('.warn-block .lead')).toBe(RESET_PASSWORD_FAILED_LEAD);
      expect(view.texts('.warn-block p')[1]).toBe(item.text);
      expect(
        view.buttons().some((button) => view.clean(button) === 'Reset again'),
      ).toBe(!item.closeOnly);
      expect(view.root.querySelector('.secret') === null).toBe(true);
      expect(view.secret() === '').toBe(true);
      view.fixture.destroy();
      freshHarness();
    }
  });

  it('shows the 409 account-protected refusal with Close alone', async () => {
    for (const refusal of [
      'google-administrator',
      'connection-account',
      'campus-commander-account',
    ] as const) {
      active.setHandler(() =>
        answer(409, { reason: 'account-protected', refusal }),
      );
      const view = active.open();
      await start(view);
      expect(view.text('.warn-block .lead')).toBe(RESET_PASSWORD_FAILED_LEAD);
      expect(view.texts('.warn-block p')[1]).toBe(
        RESET_PASSWORD_REFUSAL_TEXT[refusal],
      );
      expect(view.button('Close')).toBeTruthy();
      expect(
        view.buttons().some((button) => view.clean(button) === 'Reset again'),
      ).toBe(false);
      view.fixture.destroy();
      freshHarness();
    }
  });

  it('clears the dialog for a 401 answer instead of showing Failed', async () => {
    active.setHandler(() => answer(401, { reason: 'interrupted' }));
    const view = active.open();
    await start(view);
    expect(view.closed).toHaveBeenCalledTimes(1);
    expect(view.secret() === '').toBe(true);
    expect(view.root.querySelector('.warn-block') === null).toBe(true);
  });

  it('does not send a second request for a double click on Reset password', async () => {
    const held = deferred<Response>();
    active.setHandler((url) =>
      url === '/api/users/password-resets' ? held.promise : reset('done'),
    );
    const view = active.open();
    view
      .button('Reset password')
      .dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    view.detect();
    const buttonsAfterFirst = view.buttons();
    const stillReset = buttonsAfterFirst.find(
      (button) => view.clean(button) === 'Reset password',
    );
    expect(stillReset).toBeUndefined();
    const closeButton = view.button('Close');
    closeButton.dispatchEvent(
      new MouseEvent('click', { bubbles: true, detail: 2 }),
    );
    view.detect();
    expect(active.posts().length).toBe(1);
    expect(view.closed).not.toHaveBeenCalled();
    expect(view.text('.wait')).toBe(RESET_PASSWORD_SAVING_TEXT);
    held.resolve(reset('done'));
    await view.tick();
    expect(view.text('.result-line')).toBe(RESET_PASSWORD_DONE_LINE);
  });

  it('sends nothing for a second click detail of 2 on Reset password', async () => {
    active.setHandler(() => reset('done'));
    const view = active.open();
    view.click('Reset password', 2);
    await view.tick();
    expect(active.posts().length).toBe(0);
    expect(view.root.querySelector('section')?.getAttribute('role')).toBe(
      'dialog',
    );
  });

  it('ignores Reset again with a click detail of 2', async () => {
    active.setHandler(() => reset('failed', 'request-failed'));
    const view = active.open();
    await start(view);
    const before = active.posts().length;
    view.click('Reset again', 2);
    expect(view.text('.warn-block .lead')).toBe(RESET_PASSWORD_FAILED_LEAD);
    view.click('Close', 2);
    expect(view.closed).not.toHaveBeenCalled();
    expect(active.posts().length).toBe(before);
  });

  it('Reset again opens the first step with the same choices, drops a created password, and keeps a typed one', async () => {
    active.setHandler(() => reset('failed', 'request-failed'));
    const view = active.open();
    await start(view);
    expect(view.secret() === '').toBe(true);
    view.click('Reset again');
    expect(
      view.root
        .querySelector('mat-radio-button[value="auto"]')
        ?.classList.contains('mat-mdc-radio-checked'),
    ).toBe(true);
    await start(view);
    const firstBody = userPasswordResetRequestSchema.parse(
      active.posts()[0].body,
    );
    const secondBody = userPasswordResetRequestSchema.parse(
      active.posts()[1].body,
    );
    expect(secondBody.password.length).toBe(16);
    expect(secondBody['password'] === firstBody['password']).toBe(false);
    expect(
      userPasswordResetRequestSchema.parse(active.posts()[0].body).requestId ===
        userPasswordResetRequestSchema.parse(active.posts()[1].body).requestId,
    ).toBe(false);

    view.fixture.destroy();
    active.setHandler(() => reset('unknown', 'network-failure'));
    const typedView = active.open();
    const kept = typedValue();
    typedView.choose('typed');
    typedView.type(kept);
    await start(typedView);
    typedView.click('Reset again');
    await typedView.tick();
    expect(typedView.secret() === kept).toBe(true);
    expect(typedView.input()?.value === kept).toBe(true);
    expect(typedView.button('Reset password').disabled).toBe(false);
  });
});

describe('identity guards and closing', () => {
  it('ignores an answer for a closed attempt after reopening, after a new attempt, and after a user change', async () => {
    const held = deferred<Response>();
    let first = true;
    active.setHandler((url) => {
      if (url === '/api/users/password-resets' && first) {
        first = false;
        return held.promise;
      }
      return reset('running');
    });
    const view = active.open();
    view.choose('typed');
    view.type(typedValue());
    view.submit();
    await view.tick();
    expect(active.posts().length).toBe(1);
    view.click('Close');
    expect(view.closed).toHaveBeenCalledTimes(1);
    expect(view.secret() === '').toBe(true);

    view.fixture.destroy();
    const reopened = active.open();
    held.resolve(reset('done'));
    await reopened.tick();
    expect(reopened.root.querySelector('.secret') === null).toBe(true);
    expect(reopened.text('.plain')).toBe(
      'The new password replaces the present password now.',
    );
    expect(reopened.secret() === '').toBe(true);

    const secondHeld = deferred<Response>();
    active.setHandler((url) =>
      url === '/api/users/password-resets' ? secondHeld.promise : reset('done'),
    );
    reopened.choose('typed');
    reopened.type(typedValue());
    reopened.submit();
    await reopened.tick();
    expect(active.posts().length).toBe(2);
    secondHeld.resolve(reset('unknown', 'network-failure'));
    await reopened.tick();
    expect(reopened.text('.warn-block .lead')).toBe(
      RESET_PASSWORD_UNKNOWN_LEAD,
    );
  });

  it('ignores an old answer after close, reopen, new attempt, and an identity change', async () => {
    const first = deferred<Response>();
    active.setHandler((url, _body, index) =>
      index === 0 ? first.promise : reset('running'),
    );
    const view = active.open();
    await start(view);
    view.escape();
    view.fixture.destroy();

    const reopened = active.open();
    await start(reopened);
    first.resolve(reset('done'));
    await reopened.tick();
    expect(reopened.text('.wait')).toBe(RESET_PASSWORD_SAVING_TEXT);
    expect(reopened.root.querySelector('.secret') === null).toBe(true);

    active.session.set({ identity: otherPerson });
    reopened.detect();
    await reopened.tick();
    expect(reopened.closed).toHaveBeenCalledTimes(1);
    expect(reopened.secret() === '').toBe(true);
  });

  it('ignores an old read during a new attempt on the same open dialog after timeout', async () => {
    vi.useFakeTimers();
    const oldRead = deferred<Response>();
    let postCount = 0;
    let readCount = 0;
    active.setHandler((url) => {
      if (url === '/api/users/password-resets') {
        postCount++;
        return reset('running');
      }
      readCount++;
      return readCount === 1 ? oldRead.promise : reset('running');
    });
    const view = active.open();
    await start(view);
    await view.tick();
    await vi.advanceTimersByTimeAsync(2_000);
    await view.tick();
    expect(readCount).toBe(1);
    await vi.advanceTimersByTimeAsync(43_000);
    await view.tick();
    expect(view.text('.warn-block .lead')).toBe(RESET_PASSWORD_UNKNOWN_LEAD);
    const readsBeforeRetry = readCount;

    view.click('Reset again');
    await start(view);
    await view.tick();
    expect(postCount).toBe(2);
    await vi.advanceTimersByTimeAsync(2_000);
    await view.tick();
    expect(readCount).toBeGreaterThan(readsBeforeRetry);
    oldRead.resolve(reset('done'));
    await view.tick();
    expect(view.root.querySelector('.secret') === null).toBe(true);
    expect(view.text('.wait')).toBe(RESET_PASSWORD_SAVING_TEXT);
    expect(view.text('.result-line') === '').toBe(true);
    view.fixture.destroy();
  });

  it('clears the field and closes on each close path in each step', async () => {
    // First step, typed value.
    for (const how of ['Cancel', 'X', 'escape', 'scrim'] as const) {
      freshHarness();
      const view = active.open();
      view.choose('typed');
      view.type(typedValue());
      if (how === 'escape') view.escape();
      else if (how === 'scrim') view.scrim();
      else if (how === 'X') view.clickCloseX();
      else view.click(how);
      expect(view.secret() === '').toBe(true);
      expect((view.input()?.value ?? '') === '').toBe(true);
      expect(view.closed).toHaveBeenCalledTimes(1);
      view.fixture.destroy();
    }

    // During the request.
    for (const how of ['Close', 'X', 'escape'] as const) {
      freshHarness();
      const held = deferred<Response>();
      active.setHandler(() => held.promise);
      const view = active.open();
      await start(view);
      const before = view.secret();
      view.scrim();
      expect(view.closed).not.toHaveBeenCalled();
      expect(view.secret() === before).toBe(true);
      if (how === 'escape') view.escape();
      else if (how === 'X') view.clickCloseX();
      else view.click(how);
      expect(view.closed).toHaveBeenCalledTimes(1);
      expect(view.secret() === '').toBe(true);
      expect(before.length).toBeGreaterThanOrEqual(16);
      held.resolve(reset('done'));
      await view.tick();
      expect(view.root.querySelector('.secret') === null).toBe(true);
      view.fixture.destroy();
    }

    // Done state keeps its password on screen until a close, and a scrim click does nothing.
    freshHarness();
    active.setHandler(() => reset('done'));
    let view = active.open();
    await start(view);
    const shown = view.secret();
    view.scrim();
    view.click('Done', 2);
    expect(view.closed).not.toHaveBeenCalled();
    expect(view.text('.secret dd') === shown).toBe(true);
    view.click('Done');
    expect(view.closed).toHaveBeenCalledTimes(1);
    expect(view.secret() === '').toBe(true);
    view.fixture.destroy();

    for (const how of ['X', 'escape'] as const) {
      freshHarness();
      active.setHandler(() => reset('done'));
      view = active.open();
      await start(view);
      expect(view.secret().length).toBe(16);
      if (how === 'escape') view.escape();
      else view.clickCloseX();
      expect(view.closed).toHaveBeenCalledTimes(1);
      expect(view.secret() === '').toBe(true);
      view.fixture.destroy();
    }

    // Unknown and Failed states, with a created password and with a retained typed value.
    for (const outcome of ['unknown', 'failed'] as const) {
      for (const typedOption of [false, true]) {
        for (const how of ['Close', 'X', 'escape', 'scrim'] as const) {
          freshHarness();
          active.setHandler(() =>
            outcome === 'unknown'
              ? reset('unknown', 'network-failure')
              : reset('failed', 'request-failed'),
          );
          view = active.open();
          if (typedOption) {
            const retained = typedValue();
            view.choose('typed');
            view.type(retained);
            await start(view);
            expect(view.secret() === retained).toBe(true);
            expect(view.root.querySelector('.secret') === null).toBe(true);
            expect(view.root.innerHTML.includes(retained)).toBe(false);
          } else {
            await start(view);
          }
          if (how === 'escape') view.escape();
          else if (how === 'scrim') view.scrim();
          else if (how === 'X') view.clickCloseX();
          else view.click(how);
          expect(view.closed).toHaveBeenCalledTimes(1);
          expect(view.secret() === '').toBe(true);
          view.fixture.destroy();
        }
      }
    }

    // A thrown request error leads to reads, and closing after it clears the field.
    freshHarness();
    active.setHandler(() => Promise.reject(new TypeError('Failed to fetch')));
    view = active.open();
    await start(view);
    expect(view.text('.wait')).toBe(RESET_PASSWORD_SAVING_TEXT);
    view.escape();
    expect(view.secret() === '').toBe(true);
    expect(view.closed).toHaveBeenCalledTimes(1);
    view.fixture.destroy();
  });

  it('clears the field on session interruption, person change, and destroy, ignoring a late done', async () => {
    const held = deferred<Response>();
    active.setHandler(() => held.promise);
    let view = active.open();
    await start(view);
    active.interrupted.set(true);
    view.detect();
    await view.tick();
    expect(view.closed).toHaveBeenCalledTimes(1);
    expect(view.secret() === '').toBe(true);
    held.resolve(reset('done'));
    await view.tick();
    expect(view.root.querySelector('.secret') === null).toBe(true);
    expect(view.secret() === '').toBe(true);
    view.fixture.destroy();

    freshHarness();
    const heldOther = deferred<Response>();
    active.setHandler(() => heldOther.promise);
    view = active.open();
    await start(view);
    active.session.set({ identity: otherPerson });
    view.detect();
    await view.tick();
    expect(view.closed).toHaveBeenCalledTimes(1);
    expect(view.secret() === '').toBe(true);
    heldOther.resolve(reset('done'));
    await view.tick();
    expect(view.root.querySelector('.secret') === null).toBe(true);
    expect(view.secret() === '').toBe(true);
    view.fixture.destroy();

    freshHarness();
    const heldDestroy = deferred<Response>();
    active.setHandler(() => heldDestroy.promise);
    view = active.open();
    await start(view);
    const secretBefore = view.secret();
    expect(secretBefore.length).toBe(16);
    view.fixture.destroy();
    expect(view.secret() === '').toBe(true);
    heldDestroy.resolve(reset('done'));
    await Promise.resolve();
    expect(view.closed).not.toHaveBeenCalled();
    expect(view.secret() === '').toBe(true);
  });

  it('ends and clears when the target user input changes, ignoring a late answer', async () => {
    const held = deferred<Response>();
    active.setHandler((url, _body, index) =>
      index === 0 ? held.promise : reset('done'),
    );
    const view = active.open();
    await start(view);
    const before = view.secret();
    expect(before.length).toBe(16);
    // Another user takes over the route while the answer is in flight.
    view.fixture.componentRef.setInput('userId', OTHER_USER_ID);
    view.fixture.componentRef.setInput('user', user({ userId: OTHER_USER_ID }));
    view.detect();
    await view.tick();
    expect(view.closed).toHaveBeenCalledTimes(1);
    expect(view.secret() === '').toBe(true);
    held.resolve(reset('done'));
    await view.tick();
    expect(view.root.querySelector('.secret') === null).toBe(true);
    expect(view.text('.result-line') === '').toBe(true);
    view.fixture.destroy();
    expect(view.secret() === '').toBe(true);
  });

  it('accepts the answer after a same-person access refresh', async () => {
    const held = deferred<Response>();
    active.setHandler((url, _body, index) =>
      index === 0 ? held.promise : reset('done'),
    );
    const view = active.open();
    await start(view);
    active.session.set({ identity: person });
    view.detect();
    held.resolve(reset('done'));
    await view.tick();
    expect(view.text('.result-line')).toBe(RESET_PASSWORD_DONE_LINE);
    expect(view.closed).not.toHaveBeenCalled();
  });

  it('keeps a failed state without a reason on the generic fallback text', () => {
    expect(passwordResetFailedText(null)).toBe(
      RESET_PASSWORD_REQUEST_TEXT.generic,
    );
    expect(passwordResetFailedText('network-failure')).toBe(
      userPasswordResetFailureText('failed', 'network-failure'),
    );
    expect(passwordResetUnknownText('network-failure', false)).toBe(
      RESET_PASSWORD_UNKNOWN_NETWORK,
    );
    expect(passwordResetUnknownText('request-failed', false)).toBe(
      RESET_PASSWORD_UNKNOWN_OTHER,
    );
    expect(passwordResetUnknownText(null, true)).toBe(
      RESET_PASSWORD_UNKNOWN_TIMEOUT,
    );
  });

  it('shows the progress step with Saving to Google… and Close only', async () => {
    const held = deferred<Response>();
    active.setHandler(() => held.promise);
    const view = active.open();
    await start(view);
    expect(view.text('.wait')).toBe(RESET_PASSWORD_SAVING_TEXT);
    expect(view.buttons().map((button) => view.clean(button))).toEqual([
      '',
      '',
      'Close',
    ]);
    expect(view.button('Close')).toBeTruthy();
    expect(view.closed).not.toHaveBeenCalled();
    held.resolve(reset('done'));
    await view.tick();
  });

  it('keeps Done label and title texts constant', () => {
    expect(RESET_PASSWORD_DONE_LABEL).toBe('Done');
    expect(RESET_PASSWORD_COPIED_TEXT).toBe('Password copied.');
  });
});
