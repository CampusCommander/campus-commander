import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { afterEach, vi } from 'vitest';
import { AuthStore } from '../auth.store';
import { AccessAssignments } from './assignments';
import { AccessAssignmentEditor } from './assignment-editor';

afterEach(() => {
  document.body.replaceChildren();
});

const uuid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const row = (
  n: number,
  options: {
    source?: 'assignment' | 'platform-users';
    name?: string;
    role?: string;
    builtin?: 'platform-admin' | 'asset-super-admin' | null;
    collection?: string | null;
  } = {},
) => ({
  assignmentId: options.source === 'platform-users' ? null : uuid(n),
  principal: {
    id: uuid(1000 + n),
    displayName: options.name ?? `person-${n}@example.org`,
    enabled: true,
  },
  role: {
    roleId: uuid(options.role === 'Asset Super Admin' ? 2 : 1),
    name: options.role ?? 'Building Technician',
    builtin: options.builtin ?? null,
  },
  collection:
    options.collection === null
      ? null
      : {
          collectionId: uuid(2),
          name: options.collection ?? 'Jones Middle',
        },
  source: options.source ?? ('assignment' as const),
});

const page = (items: unknown[], total = items.length) =>
  Response.json({ total, items });

const baseRows = () => [
  row(1, {
    source: 'platform-users',
    name: 'admin@example.org',
    role: 'Platform Admin',
    builtin: 'platform-admin',
    collection: null,
  }),
  row(2, { name: 'tech@example.org' }),
  row(3, {
    name: 'lead@example.org',
    role: 'Asset Super Admin',
    builtin: 'asset-super-admin',
    collection: null,
  }),
];

function setup(
  answer: (path: string, body?: unknown) => Promise<Response> = async () =>
    page(baseRows()),
  canManage = true,
) {
  const request = vi.fn(answer);
  TestBed.configureTestingModule({
    imports: [AccessAssignments],
    providers: [
      {
        provide: AuthStore,
        useValue: {
          request,
          session: () => ({
            identity: {
              id: 'actor',
              permissionVersion: 1,
              grants: [],
              preferences: { theme: 'light', navigationCollapsed: false },
            },
            csrfToken: 'session',
          }),
          interrupted: () => false,
          metadata: () => ({ phase: 3 }),
          can: () => canManage,
        },
      },
    ],
  });
  return { request };
}

async function render(options: Parameters<typeof setup> = []) {
  const { request } = setup(...options);
  const fixture = TestBed.createComponent(AccessAssignments);
  document.body.append(fixture.nativeElement);
  fixture.detectChanges();
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(
      fixture.nativeElement.querySelectorAll('tbody tr').length,
    ).toBeGreaterThan(0);
  });
  return { fixture, element: fixture.nativeElement as HTMLElement, request };
}

function rowOf(element: HTMLElement, name: string): HTMLElement {
  const found = [...element.querySelectorAll('tbody tr')].find((item) =>
    item.textContent?.includes(name),
  );
  if (!found) throw new Error(`No row ${name}`);
  return found as HTMLElement;
}

function rowButton(rowElement: HTMLElement): HTMLButtonElement | null {
  return rowElement.querySelector<HTMLButtonElement>('button');
}

it('renders the Platform Admin row without a delete button and All assets', async () => {
  const { element } = await render();
  const platform = rowOf(element, 'admin@example.org');
  expect(rowButton(platform)).toBeNull();
  expect(platform.querySelectorAll('td')[2].textContent).toContain(
    'All assets',
  );
  expect(rowButton(rowOf(element, 'tech@example.org'))).not.toBeNull();
  expect(
    rowOf(element, 'lead@example.org').querySelectorAll('td')[2].textContent,
  ).toContain('All assets');
});

it('hides every write control without manage', async () => {
  const { element } = await render([undefined, false]);
  expect(element.querySelector('#create-assignment-toolbar')).toBeNull();
  expect(element.querySelectorAll('tbody button')).toHaveLength(0);
});

it('sends one delete with an empty body and focuses the next row button', async () => {
  let deleted = false;
  const { fixture, element, request } = await render([
    async (path: string, body?: unknown) => {
      if (body !== undefined) {
        deleted = true;
        return Response.json({
          receiptId: uuid(9),
          correlationId: uuid(9),
          affectedPrincipals: 1,
        });
      }
      return page(
        deleted
          ? baseRows().filter((item) => item.principal.id !== uuid(1002))
          : baseRows(),
      );
    },
  ]);
  rowButton(rowOf(element, 'tech@example.org'))?.click();
  TestBed.tick();
  fixture.detectChanges();
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(element.textContent).not.toContain('tech@example.org');
  });
  expect(request).toHaveBeenCalledWith(
    `/api/access/assignments/${uuid(2)}/delete`,
    {},
  );
  TestBed.tick();
  fixture.detectChanges();
  const focused = document.activeElement as HTMLElement | null;
  expect(focused?.getAttribute('aria-label')).toBe(
    'Remove access assignment of lead@example.org',
  );
  fixture.nativeElement.remove();
});

it('sends no second delete while one is pending', async () => {
  const gate: { resolve?: (response: Response) => void } = {};
  const { fixture, element, request } = await render([
    async (path: string, body?: unknown) => {
      if (body !== undefined)
        return new Promise<Response>((resolve) => {
          gate.resolve = resolve;
        });
      return page(baseRows());
    },
  ]);
  const buttonElement = rowButton(rowOf(element, 'tech@example.org'));
  buttonElement?.click();
  buttonElement?.click();
  expect(
    request.mock.calls.filter((call) => call[1] !== undefined),
  ).toHaveLength(1);
  gate.resolve?.(
    Response.json({
      receiptId: uuid(9),
      correlationId: uuid(9),
      affectedPrincipals: 1,
    }),
  );
  await fixture.whenStable();
  fixture.nativeElement.remove();
});

it('offers every role except Platform Admin in the assignment editor', async () => {
  const { fixture, element } = await render([
    async (path: string, body?: unknown) => {
      if (body !== undefined) return page(baseRows());
      if (path === '/api/access/roles')
        return Response.json({
          items: [
            {
              roleId: uuid(1),
              name: 'Platform Admin',
              builtin: 'platform-admin',
              permissionCount: 14,
              assignmentCount: 0,
              revision: 1,
            },
            {
              roleId: uuid(2),
              name: 'Asset Super Admin',
              builtin: 'asset-super-admin',
              permissionCount: 14,
              assignmentCount: 0,
              revision: 1,
            },
          ],
        });
      if (path === '/api/access/collections')
        return Response.json({ items: [] });
      if (path.startsWith('/api/platform-users'))
        return Response.json({ total: 0, offset: 0, limit: 100, items: [] });
      return page(baseRows());
    },
  ]);
  element.querySelector<HTMLElement>('#create-assignment-toolbar')?.click();
  fixture.detectChanges();
  await vi.waitFor(() => {
    fixture.detectChanges();
    const options = (
      fixture.componentInstance as unknown as {
        roleOptions(): readonly { name: string }[];
      }
    ).roleOptions();
    expect(options.map((option) => option.name)).toEqual(['Asset Super Admin']);
  });
});

it('reads the next page once at the end of the scroll', async () => {
  let reads = 0;
  const { fixture, element, request } = await render([
    async (path: string) => {
      reads += 1;
      const offset = Number(
        new URL(path, 'http://localhost').searchParams.get('offset'),
      );
      expect(new URL(path, 'http://localhost').searchParams.get('limit')).toBe(
        '100',
      );
      return page(
        Array.from({ length: offset === 0 ? 100 : 50 }, (_, index) =>
          row(offset + index + 10, {
            name: `person-${offset + index}@example.org`,
          }),
        ),
        150,
      );
    },
  ]);
  const region = element.querySelector('.scroll-region') as HTMLElement;
  region.dispatchEvent(new Event('scroll'));
  region.dispatchEvent(new Event('scroll'));
  expect(reads).toBe(2);
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(element.querySelectorAll('tbody tr')).toHaveLength(150);
  });
  expect(request).toHaveBeenCalledTimes(2);
  fixture.nativeElement.remove();
});

it('focuses the next removable row after a delete, not the row after next', async () => {
  const rows = [
    row(1, {
      source: 'platform-users',
      name: 'admin@example.org',
      role: 'Platform Admin',
      builtin: 'platform-admin',
      collection: null,
    }),
    row(2, { name: 'tech@example.org' }),
    row(3, { name: 'lead@example.org', collection: null }),
    row(4, { name: 'other@example.org' }),
  ];
  let deleted = false;
  const { fixture, element } = await render([
    async (path: string, body?: unknown) => {
      if (body !== undefined) {
        deleted = true;
        return Response.json({
          receiptId: uuid(9),
          correlationId: uuid(9),
          affectedPrincipals: 1,
        });
      }
      return page(
        deleted
          ? rows.filter((item) => item.principal.id !== uuid(1002))
          : rows,
      );
    },
  ]);
  rowButton(rowOf(element, 'tech@example.org'))?.click();
  TestBed.tick();
  fixture.detectChanges();
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(element.textContent).not.toContain('tech@example.org');
  });
  TestBed.tick();
  fixture.detectChanges();
  expect(
    (document.activeElement as HTMLElement | null)?.getAttribute('aria-label'),
  ).toBe('Remove access assignment of lead@example.org');
  fixture.nativeElement.remove();
});

it('moves focus to the create button after the last removable row leaves', async () => {
  const rows = [
    row(1, {
      source: 'platform-users',
      name: 'admin@example.org',
      role: 'Platform Admin',
      builtin: 'platform-admin',
      collection: null,
    }),
    row(2, { name: 'tech@example.org' }),
  ];
  let deleted = false;
  const { fixture, element } = await render([
    async (path: string, body?: unknown) => {
      if (body !== undefined) {
        deleted = true;
        return Response.json({
          receiptId: uuid(9),
          correlationId: uuid(9),
          affectedPrincipals: 1,
        });
      }
      return page(
        deleted
          ? rows.filter((item) => item.principal.id !== uuid(1002))
          : rows,
      );
    },
  ]);
  rowButton(rowOf(element, 'tech@example.org'))?.click();
  TestBed.tick();
  fixture.detectChanges();
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(element.textContent).not.toContain('tech@example.org');
  });
  TestBed.tick();
  fixture.detectChanges();
  expect(document.activeElement?.id).toBe('create-assignment-toolbar');
  fixture.nativeElement.remove();
});

it('queues the post-delete reset while an append is held', async () => {
  const held: { resolve?: (response: Response) => void } = {};
  let deleted = false;
  const pageRows = Array.from({ length: 100 }, (_, index) =>
    row(index + 10, { name: `person-${index}@example.org` }),
  );
  const { fixture, element } = await render([
    async (path: string, body?: unknown) => {
      if (body !== undefined) {
        deleted = true;
        return Response.json({
          receiptId: uuid(9),
          correlationId: uuid(9),
          affectedPrincipals: 1,
        });
      }
      const offset = Number(
        new URL(path, 'http://localhost').searchParams.get('offset'),
      );
      if (offset === 100)
        return new Promise<Response>((resolve) => {
          held.resolve = resolve;
        });
      const items = deleted
        ? pageRows.filter((item) => item.principal.id !== uuid(1010))
        : pageRows;
      return page(items, deleted ? 149 : 150);
    },
  ]);
  const region = element.querySelector('.scroll-region') as HTMLElement;
  region.dispatchEvent(new Event('scroll'));
  expect(held.resolve).toBeDefined();

  rowButton(rowOf(element, 'person-0@example.org'))?.click();
  fixture.detectChanges();
  await vi.waitFor(() => expect(deleted).toBe(true));

  held.resolve?.(
    page(
      Array.from({ length: 50 }, (_, index) =>
        row(110 + index, { name: `person-${100 + index}@example.org` }),
      ),
      150,
    ),
  );
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(element.textContent).not.toContain('person-0@example.org');
    expect(element.querySelectorAll('tbody tr')).toHaveLength(99);
  });
  expect(element.textContent).not.toContain('person-100@example.org');
  fixture.nativeElement.remove();
});

it('shows the unavailable state for a failed select read and retries it', async () => {
  const kinds = ['roles', 'collections', 'platform-users'] as const;
  for (const kind of kinds) {
    TestBed.resetTestingModule();
    let failing = true;
    const { fixture, element } = await render([
      async (path: string, body?: unknown) => {
        if (body !== undefined) return page(baseRows());
        if (kind === 'roles' && path === '/api/access/roles')
          return failing
            ? Response.json({ reason: 'unavailable' }, { status: 503 })
            : Response.json({
                items: [
                  {
                    roleId: uuid(2),
                    name: 'Asset Super Admin',
                    builtin: 'asset-super-admin',
                    permissionCount: 14,
                    assignmentCount: 0,
                    revision: 1,
                  },
                ],
              });
        if (kind === 'collections' && path === '/api/access/collections')
          return failing
            ? Response.json({ reason: 'unavailable' }, { status: 503 })
            : Response.json({ items: [] });
        if (kind === 'platform-users' && path.startsWith('/api/platform-users'))
          return failing
            ? Response.json({ reason: 'unavailable' }, { status: 503 })
            : Response.json({ total: 0, offset: 0, limit: 100, items: [] });
        if (path === '/api/access/roles')
          return Response.json({
            items: [
              {
                roleId: uuid(2),
                name: 'Asset Super Admin',
                builtin: 'asset-super-admin',
                permissionCount: 14,
                assignmentCount: 0,
                revision: 1,
              },
            ],
          });
        if (path === '/api/access/collections')
          return Response.json({ items: [] });
        if (path.startsWith('/api/platform-users'))
          return Response.json({ total: 0, offset: 0, limit: 100, items: [] });
        return page(baseRows());
      },
    ]);
    element.querySelector<HTMLElement>('#create-assignment-toolbar')?.click();
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(element.querySelector('.editor-error')?.textContent).toContain(
        'Access settings are unavailable. Try again.',
      );
    });
    const create = [...element.querySelectorAll('button')].find(
      (item) => item.textContent?.trim() === 'Create access assignment',
    ) as HTMLButtonElement;
    expect(create.disabled, kind).toBe(true);
    const editor = fixture.debugElement.query(
      By.directive(AccessAssignmentEditor),
    ).componentInstance as AccessAssignmentEditor;
    editor.setPrincipal(uuid(1001));
    fixture.detectChanges();
    failing = false;
    (
      [...element.querySelectorAll('button')].find(
        (item) => item.textContent?.trim() === 'Try again',
      ) as HTMLButtonElement
    ).click();
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(element.querySelector('.editor-error'), kind).toBeNull();
    });
    expect(
      (
        editor as unknown as {
          principalId: () => string;
        }
      ).principalId(),
      kind,
    ).toBe(uuid(1001));
    fixture.nativeElement.remove();
  }
});
