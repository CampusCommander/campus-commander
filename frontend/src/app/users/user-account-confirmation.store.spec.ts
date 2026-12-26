import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { AuthStore } from '../auth.store';
import {
  ACCOUNT_CONFIRMATION_PREFIX,
  UserAccountConfirmationStore,
} from './user-account-confirmation.store';
import {
  UserAccountFlow,
  type AccountConfirmAnswer,
  type AccountPreview,
} from './user-account-flow';

const person = '4f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10';
const otherPerson = '9a1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a11';
const key = `${ACCOUNT_CONFIRMATION_PREFIX}${person}`;
const preview: AccountPreview = {
  previewId: '2f1c6a0e-6d3b-4a1f-9f0e-3c4ce0b6a910',
  source: 'selection',
  action: 'suspend',
  destination: null,
  preparedAt: '2026-11-01T13:12:00.000Z',
  expiresAt: '2026-11-01T13:27:00.000Z',
  digest: 'a'.repeat(64),
  selected: 25,
  proposed: 20,
  excluded: 5,
  outside: 2,
  googleAdministrators: 1,
};
const later: AccountPreview = {
  ...preview,
  previewId: '3f1c6a0e-6d3b-4a1f-9f0e-3c4ce0b6a911',
  action: 'sign-out',
};
const accepted: AccountConfirmAnswer = { ok: true, displayId: 'UAC-001' };
const unclear: AccountConfirmAnswer = {
  ok: false,
  refusal: null,
  final: false,
};

function setup(answer: AccountConfirmAnswer = accepted) {
  const session = signal<{ identity: { id: string } } | null>({
    identity: { id: person },
  });
  const interruptedPrincipalId = signal<string | null>(null);
  const confirm = vi.fn(
    async (
      sent: AccountPreview,
      word: string | null,
    ): Promise<AccountConfirmAnswer> => {
      void sent;
      void word;
      return answer;
    },
  );
  /** A page load: every service starts again, and the storage of the tab stays. */
  const load = () => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        { provide: AuthStore, useValue: { session, interruptedPrincipalId } },
        { provide: UserAccountFlow, useValue: { confirm } },
      ],
    });
    return TestBed.inject(UserAccountConfirmationStore);
  };
  return { store: load(), load, session, interruptedPrincipalId, confirm };
}

beforeEach(() => sessionStorage.clear());
afterEach(() => vi.restoreAllMocks());

describe('one confirm', () => {
  it('sends one request for two clicks', async () => {
    const { store, confirm } = setup();
    const first = store.confirm(preview, 'SUSPEND');
    const second = store.confirm(preview, 'SUSPEND');
    expect(store.pending()?.phase).toBe('sending');
    await Promise.all([first, second]);
    expect(confirm).toHaveBeenCalledOnce();
    expect(confirm).toHaveBeenCalledWith(preview, 'SUSPEND');
    expect(store.pending()).toEqual({
      preview,
      typedPhrase: 'SUSPEND',
      phase: 'accepted',
      displayId: 'UAC-001',
    });
  });

  it('starts no other confirm while a job can exist', async () => {
    const { store, confirm } = setup(unclear);
    await store.confirm(preview, 'SUSPEND');
    await store.confirm(later, 'SIGN OUT');
    expect(confirm).toHaveBeenCalledOnce();
    expect(store.pending()?.preview).toEqual(preview);
  });

  it.each([
    [{ ok: false, refusal: 'forbidden', final: false }],
    [{ ok: false, refusal: 'scope-changed', final: false }],
    [{ ok: false, refusal: 'preview-expired', final: true }],
  ] as const)(
    'leaves no stored record after the refusal %o',
    async (answer) => {
      const { store, load } = setup(answer);
      await store.confirm(preview, 'SUSPEND');
      expect(store.pending()).toMatchObject({
        phase: 'refused',
        refusal: answer.refusal,
      });
      expect(sessionStorage.length).toBe(0);
      expect(load().pending()).toBeNull();
      // The dialog that shows the refusal releases it.
      store.dismissRefusal();
      expect(store.pending()).toBeNull();
    },
  );

  it('sends nothing without a person', async () => {
    const { store, session, confirm } = setup();
    session.set(null);
    await store.confirm(preview, 'SUSPEND');
    expect(confirm).not.toHaveBeenCalled();
    expect(sessionStorage.length).toBe(0);
  });
});

describe('a confirm without a clear answer', () => {
  it('repeats the same preview, digest, and word', async () => {
    const { store, confirm } = setup(unclear);
    await store.confirm(preview, 'SUSPEND');
    expect(store.pending()).toEqual({
      preview,
      typedPhrase: 'SUSPEND',
      phase: 'unclear',
    });
    confirm.mockResolvedValue(accepted);
    // Two clicks on Retry send one request.
    await Promise.all([store.retry(), store.retry()]);
    expect(confirm.mock.calls).toEqual([
      [preview, 'SUSPEND'],
      [preview, 'SUSPEND'],
    ]);
    expect(store.pending()).toMatchObject({
      phase: 'accepted',
      displayId: 'UAC-001',
    });
  });

  it('survives a reload', async () => {
    const { store, load, confirm } = setup(unclear);
    await store.confirm(preview, 'SUSPEND');
    const reloaded = load();
    expect(reloaded.pending()).toEqual({
      preview,
      typedPhrase: 'SUSPEND',
      phase: 'unclear',
    });
    await reloaded.confirm(later, 'SIGN OUT');
    expect(confirm).toHaveBeenCalledOnce();
    confirm.mockResolvedValue(accepted);
    await reloaded.retry();
    expect(confirm).toHaveBeenLastCalledWith(preview, 'SUSPEND');
    expect(reloaded.pending()?.phase).toBe('accepted');
  });

  it('reads a request that the reload cut off as unclear', async () => {
    const { store, load, confirm } = setup();
    confirm.mockReturnValue(new Promise(() => undefined));
    void store.confirm(preview, 'SUSPEND');
    expect(load().pending()?.phase).toBe('unclear');
  });

  it.each(['forbidden', 'unavailable', 'scope-changed'] as const)(
    'stays when the repeated confirm answers %s',
    async (refusal) => {
      const { store, load, confirm } = setup(unclear);
      await store.confirm(preview, 'SUSPEND');
      confirm.mockResolvedValue({ ok: false, refusal, final: false });
      await store.retry();
      expect(store.pending()?.phase).toBe('unclear');
      expect(load().pending()?.phase).toBe('unclear');
    },
  );

  it('ends when the repeated confirm answers a final refusal', async () => {
    const { store, load, confirm } = setup(unclear);
    await store.confirm(preview, 'SUSPEND');
    confirm.mockResolvedValue({
      ok: false,
      refusal: 'preview-expired',
      final: true,
    });
    await store.retry();
    expect(store.pending()).toMatchObject({ phase: 'refused' });
    expect(load().pending()).toBeNull();
  });
});

describe('an accepted job', () => {
  it('stays through a reload until it ends', async () => {
    const { store, load } = setup();
    await store.confirm(preview, 'SUSPEND');
    const reloaded = load();
    expect(reloaded.pending()).toMatchObject({
      phase: 'accepted',
      displayId: 'UAC-001',
    });
    reloaded.settle('UAC-002');
    expect(reloaded.pending()?.phase).toBe('accepted');
    reloaded.settle('UAC-001');
    expect(reloaded.pending()).toBeNull();
    expect(load().pending()).toBeNull();
  });

  it('takes no Retry', async () => {
    const { store, confirm } = setup();
    await store.confirm(preview, 'SUSPEND');
    await store.retry();
    expect(confirm).toHaveBeenCalledOnce();
  });

  it('replaces the record of a running job', async () => {
    const { store, load, confirm } = setup();
    await store.confirm(preview, 'SUSPEND');
    let answer: (value: AccountConfirmAnswer) => void = () => undefined;
    confirm.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const second = store.confirm(later, 'SIGN OUT');
    expect(confirm.mock.calls).toEqual([
      [preview, 'SUSPEND'],
      [later, 'SIGN OUT'],
    ]);

    // The first job ends during the second confirm. The record of the second one stays.
    store.settle('UAC-001');
    expect(store.pending()).toEqual({
      preview: later,
      typedPhrase: 'SIGN OUT',
      phase: 'sending',
    });
    answer({ ok: true, displayId: 'UAC-002' });
    await second;
    store.settle('UAC-001');
    const kept = { preview: later, phase: 'accepted', displayId: 'UAC-002' };
    expect(store.pending()).toMatchObject(kept);
    expect(load().pending()).toMatchObject(kept);
  });
});

describe('the owner of the record', () => {
  it('hides the record from another person of the tab', async () => {
    const { store, session, confirm } = setup(unclear);
    await store.confirm(preview, 'SUSPEND');
    session.set({ identity: { id: otherPerson } });
    expect(store.pending()).toBeNull();
    await store.retry();
    store.settle('UAC-001');
    store.dismissRefusal();
    expect(confirm).toHaveBeenCalledOnce();
    session.set({ identity: { id: person } });
    expect(store.pending()?.phase).toBe('unclear');
  });

  it('gives a late answer to the person who sent the confirm', async () => {
    const { store, session, confirm } = setup();
    let release: (answer: AccountConfirmAnswer) => void = () => undefined;
    confirm.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    const sent = store.confirm(preview, 'SUSPEND');
    session.set({ identity: { id: otherPerson } });
    release(accepted);
    await sent;
    expect(store.pending()).toBeNull();
    session.set({ identity: { id: person } });
    expect(store.pending()).toMatchObject({ displayId: 'UAC-001' });
  });

  it('keeps the record of an ended session', async () => {
    const { store, session, interruptedPrincipalId } = setup(unclear);
    await store.confirm(preview, 'SUSPEND');
    session.set(null);
    interruptedPrincipalId.set(person);
    expect(store.pending()?.phase).toBe('unclear');
  });
});

describe('the stored record', () => {
  const record = { preview, typedPhrase: 'SUSPEND', displayId: null };

  it.each([
    ['no JSON', '{'],
    ['an extra key', JSON.stringify({ ...record, userIds: ['1'] })],
    ['a missing word', JSON.stringify({ preview, displayId: null })],
    [
      'a preview of one user',
      JSON.stringify({
        ...record,
        preview: { ...preview, source: 'one-user' },
      }),
    ],
    [
      'counts that do not add up',
      JSON.stringify({ ...record, preview: { ...preview, selected: 1 } }),
    ],
  ])('holds nothing to repeat with %s', (_name, value) => {
    sessionStorage.setItem(key, value);
    expect(setup().store.pending()).toBeNull();
  });

  it('works for this page when the storage is blocked', async () => {
    const { store } = setup(unclear);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    await store.confirm(preview, 'SUSPEND');
    expect(store.pending()?.phase).toBe('unclear');
  });
});
