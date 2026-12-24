import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { vi } from 'vitest';
import type {
  DeviceActionPreview,
  DeviceActionTarget,
  DeviceSelectionSpec,
  JobDetail,
  JobSchedule,
  JobScheduleBody,
} from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import { scheduleReceiptLine } from '../jobs/job-receipt-messages';
import { ConnectionStore } from '../google-connection/connection.store';
import { ACTION_CONFIRMATION_PREFIX } from './device-action-confirmation.store';
import { DeviceActionSheet } from './device-action-sheet';
import { DevicePreviewRefresh } from './device-preview-refresh';
import { LiveFeeds } from '../jobs/live-feeds';
import type { JobEventSource } from '../jobs/job-stream';
import { DevicesStore } from './devices.store';

const principal = '4f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10';
const tabId = '6f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10';
const commandPreviewId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const disablePreviewId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const reenablePreviewId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const selection = (
  selectedCount: number,
  expiredAt: string | null = null,
): DeviceSelectionSpec => ({
  terms: [],
  groups: [],
  added: selectedCount,
  excluded: 0,
  selectedCount,
  expiredAt,
});

function preview(
  previewId: string,
  action: DeviceActionPreview['action'],
  selected: number,
  eligible: number,
): DeviceActionPreview {
  return {
    previewId,
    displayId:
      action === 'reboot'
        ? 'PV-002'
        : action === 'disable'
          ? 'PV-003'
          : 'PV-004',
    action,
    commandType:
      action === 'reboot'
        ? 'REBOOT'
        : action === 'wipe-users'
          ? 'WIPE_USERS'
          : action === 'powerwash'
            ? 'REMOTE_POWERWASH'
            : null,
    statusAction:
      action === 'disable' || action === 'reenable' || action === 'deprovision'
        ? action
        : null,
    deprovisionReason: null,
    selected,
    eligible,
    excluded: selected - eligible,
    oldestObservedAt: '2026-10-20T10:00:00.000Z',
    stale: false,
    refreshJobId: null,
    preparedAt: '2026-10-20T19:02:00.000Z',
    expiresAt: '2026-10-20T19:17:00.000Z',
    manifestDigest: 'a'.repeat(64),
  };
}

const commandPreview = preview(commandPreviewId, 'reboot', 8, 6);
const disablePreview = preview(disablePreviewId, 'disable', 8, 6);
/** The mockup scenario of state 05: 1 of 8 devices is disabled. */
const reenablePreview = preview(reenablePreviewId, 'reenable', 8, 1);
/** The mockup scenario of state 07: 3 active devices, no target. */
const reenableNone = preview(reenablePreviewId, 'reenable', 3, 0);
const wipePreviewId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaac';
const powerwashPreviewId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaad';
const deprovisionPreviewId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaae';
const wipePreview: DeviceActionPreview = {
  ...preview(wipePreviewId, 'wipe-users', 8, 6),
  displayId: 'PV-010',
};
const powerwashPreview: DeviceActionPreview = {
  ...preview(powerwashPreviewId, 'powerwash', 8, 6),
  displayId: 'PV-011',
};
const deprovisionPreview: DeviceActionPreview = {
  ...preview(deprovisionPreviewId, 'deprovision', 8, 5),
  displayId: 'PV-012',
  deprovisionReason: 'DEPROVISION_REASON_RETIRING_DEVICE',
};

const target = (
  index: number,
  observedStatus: string,
  disposition: 'eligible' | 'excluded',
  exclusionReason: string | null,
): DeviceActionTarget => ({
  deviceId: `synthetic-device-${index}`,
  serialNumber: `C0A1-000${index}`,
  orgUnitPath: '/School A',
  observedStatus,
  observedAt: '2026-10-20T18:50:00.000Z',
  disposition,
  exclusionReason,
});

const commandTargets: DeviceActionTarget[] = [
  target(1, 'ACTIVE', 'eligible', null),
  target(2, 'ACTIVE', 'eligible', null),
  target(3, 'ACTIVE', 'eligible', null),
  target(4, 'ACTIVE', 'eligible', null),
  target(5, 'ACTIVE', 'eligible', null),
  target(6, 'ACTIVE', 'eligible', null),
  target(7, 'DISABLED', 'excluded', 'device-disabled'),
  target(8, 'DEPROVISIONED', 'excluded', 'device-deprovisioned'),
];

const reenableTargets: DeviceActionTarget[] = [
  target(1, 'ACTIVE', 'excluded', 'device-active'),
  target(2, 'ACTIVE', 'excluded', 'device-active'),
  target(3, 'ACTIVE', 'excluded', 'device-active'),
];

const receipt = {
  jobId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  displayId: 'CMD-001',
  status: 'accepted' as const,
  deviceCount: 6,
  updateCount: 6,
};

const statusReceipt = {
  jobId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
  displayId: 'STS-001',
  status: 'accepted' as const,
  deviceCount: 6,
  updateCount: 6,
};

function jobOf(
  displayId: string,
  action: JobDetail['action'],
  statusAction: JobDetail['statusAction'],
): JobDetail {
  return {
    jobId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    displayId,
    revision: 1,
    action,
    status: 'running',
    entityType: 'device',
    scope: { kind: 'devices', deviceCount: 6 },
    requestedBy: { id: principal, displayName: 'District operator' },
    createdAt: '2026-10-20T19:03:00.000Z',
    startedAt: '2026-10-20T19:03:00.000Z',
    finishedAt: null,
    progress: {
      total: 6,
      succeeded: 0,
      failed: 0,
      unknown: 0,
      skipped: 0,
      expired: 0,
      cancelled: 0,
      pending: 6,
    },
    failure: null,
    cancelRequest: null,
    confirmedBy: { id: principal, displayName: 'District operator' },
    previewDisplayId: 'PV-002',
    changes: null,
    commandType: action === 'reboot-devices' ? 'REBOOT' : null,
    statusAction,
    deprovisionReason: null,
    targetOrgUnitPaths: ['/School A'],
    canCancel: false,
    correlationId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    latestActivity: {
      at: '2026-10-20T19:03:00.000Z',
      failed: { count: 0, operations: [] },
      unknown: { count: 0, operations: [] },
    },
    phase: null,
    exportSummary: null,
    importSummary: null,
    exportFile: null,
    importSource: null,
    plan: null,
    importDisplayId: null,
    planJobs: null,
    executionCounts: null,
  };
}

const commandJob = jobOf('CMD-001', 'reboot-devices', null);
const statusJob = jobOf('STS-001', 'disable-devices', 'disable');

/** A second command preview, prepared after a selection change or an expiry. */
const replacementPreviewId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab';
const replacementPreview = {
  ...preview(replacementPreviewId, 'reboot', 8, 4),
  displayId: 'PV-007',
};
/** A second Disable preview, prepared after an expiry. */
const replacementDisableId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbc';
const replacementDisable = {
  ...preview(replacementDisableId, 'disable', 8, 4),
  displayId: 'PV-008',
};

/** A fake EventSource for the preview refresh helper. */
class FakeActionRefreshSource {
  readyState = 0;
  readonly listeners = new Map<string, ((event: Event) => void)[]>();
  readonly source = this as unknown as JobEventSource;

  addEventListener(name: string, listener: (event: Event) => void): void {
    const list = this.listeners.get(name) ?? [];
    list.push(listener);
    this.listeners.set(name, list);
  }

  close(): void {
    this.readyState = 2;
  }

  emit(name: string, data: unknown): void {
    const event = new MessageEvent(name, { data: JSON.stringify(data) });
    for (const listener of this.listeners.get(name) ?? []) listener(event);
  }
}

type RequestHandler = (
  path: string,
  body?: unknown,
) => Promise<Response> | Response;

/** The ordinary routes of both families. A test handler wraps this function. */
function standardRequest(
  reenablePreviewValue: DeviceActionPreview,
  reenableTargetValues: DeviceActionTarget[],
): RequestHandler {
  return (path, body) => {
    if (path === '/api/devices/commands/previews') {
      const commandType = (body as { commandType?: string } | undefined)
        ?.commandType;
      return Response.json(
        commandType === 'WIPE_USERS'
          ? wipePreview
          : commandType === 'REMOTE_POWERWASH'
            ? powerwashPreview
            : commandPreview,
        { status: 201 },
      );
    }
    if (path === '/api/devices/status-changes/previews') {
      const action = (body as { statusAction?: string } | undefined)
        ?.statusAction;
      return Response.json(
        action === 'reenable'
          ? reenablePreviewValue
          : action === 'deprovision'
            ? deprovisionPreview
            : disablePreview,
        { status: 201 },
      );
    }
    if (path === `/api/devices/commands/previews/${commandPreviewId}`)
      return Response.json(commandPreview);
    if (path === `/api/devices/commands/previews/${wipePreviewId}`)
      return Response.json(wipePreview);
    if (path === `/api/devices/commands/previews/${powerwashPreviewId}`)
      return Response.json(powerwashPreview);
    if (path === `/api/devices/status-changes/previews/${disablePreviewId}`)
      return Response.json(disablePreview);
    if (path === `/api/devices/status-changes/previews/${reenablePreviewId}`)
      return Response.json(reenablePreviewValue);
    if (path === `/api/devices/status-changes/previews/${deprovisionPreviewId}`)
      return Response.json(deprovisionPreview);
    if (path.includes(`${reenablePreviewId}/targets`))
      return Response.json({
        targets: reenableTargetValues,
        nextCursor: null,
      });
    if (path.includes('/targets'))
      return Response.json({ targets: commandTargets, nextCursor: null });
    if (path.endsWith('/confirm')) {
      return Response.json(
        path.includes('/api/devices/status-changes/') ? statusReceipt : receipt,
        { status: 201 },
      );
    }
    if (path === '/api/jobs/CMD-001') return Response.json(commandJob);
    if (path === '/api/jobs/STS-001') return Response.json(statusJob);
    return Response.json({}, { status: 404 });
  };
}

interface SetupOptions {
  family?: 'command' | 'status';
  count?: number;
  expired?: boolean;
  request?: RequestHandler;
  open?: boolean;
  /** The Re-enable preview that the Choose step reads. */
  reenable?: DeviceActionPreview;
  /** The Re-enable targets of that preview. */
  reenableTargets?: DeviceActionTarget[];
  /** The action permissions of the person. The default is the first build's set. */
  actions?: readonly string[];
  /** The asset coverage of the person. The default follows `actions`. */
  coverage?: readonly string[];
  /** The covered actions that leave out some of the domain. */
  scoped?: readonly string[];
}

const DISTRICT_CUSTOMER = 'C0123456';
const DEVICES_GRID = 'devices';
const DEFAULT_ACTIONS = [
  'devices:read',
  'devices:bulk-actions',
  'devices:commands',
  'devices:status',
];

async function setup(options: SetupOptions = {}) {
  sessionStorage.clear();
  const spec = signal<DeviceSelectionSpec | null>(
    selection(
      options.count ?? 8,
      options.expired ? '2026-10-20T19:20:00.000Z' : null,
    ),
  );
  const revision = signal(0);
  const getSpec = vi.fn(async () => {
    spec.set(
      selection(
        options.count ?? 8,
        options.expired ? '2026-10-20T19:20:00.000Z' : null,
      ),
    );
    return { terms: [], selectedCount: spec()?.selectedCount ?? 0 };
  });
  const devices = {
    selection: { getSpec, spec, revision },
    selectionTab: tabId,
    selectedView: signal(false),
    offline: signal(false),
    sync: signal({ customerId: DISTRICT_CUSTOMER }),
  };
  const reenablePreviewValue = options.reenable ?? reenablePreview;
  const reenableTargetValues = options.reenableTargets ?? reenableTargets;
  const ordinary = standardRequest(reenablePreviewValue, reenableTargetValues);
  const request = vi.fn(
    async (path: string, body?: unknown): Promise<Response> => {
      if (options.request) return options.request(path, body);
      return ordinary(path, body);
    },
  );
  const coveredActions = options.coverage ?? options.actions ?? DEFAULT_ACTIONS;
  const sessionOf = (scoped: readonly string[] = []) => ({
    identity: {
      id: principal,
      grants: [],
      assetCoverage: coveredActions.map((action) => ({
        action,
        coverage: scoped.includes(action) ? 'scoped' : 'all',
      })),
    },
    expiresAt: '2026-10-21T12:00:00.000Z',
    csrfToken: 'a'.repeat(64),
  });
  const session = signal(sessionOf(options.scoped));
  TestBed.configureTestingModule({
    imports: [DeviceActionSheet],
    providers: [
      provideRouter([]),
      { provide: DevicesStore, useValue: devices },
      { provide: ConnectionStore, useValue: { readable: signal(false) } },
      {
        provide: AuthStore,
        useValue: {
          session,
          metadata: signal({
            phase: 3,
            authenticationConfigured: true,
            version: 'test',
            build: 'client-review',
          }),
          // The coverage of this person, read by each Choose option.
          can: (action: string) =>
            (options.actions ?? DEFAULT_ACTIONS).includes(action),
          request,
        },
      },
    ],
  });
  const navigate = vi
    .spyOn(TestBed.inject(Router), 'navigate')
    .mockResolvedValue(true);
  const refreshSources: FakeActionRefreshSource[] = [];
  TestBed.inject(DevicePreviewRefresh).eventSource = () => {
    const source = new FakeActionRefreshSource();
    refreshSources.push(source);
    return source.source;
  };
  TestBed.inject(LiveFeeds).timeout = 0;
  const fixture = TestBed.createComponent(DeviceActionSheet);
  fixture.componentRef.setInput('family', options.family ?? 'command');
  fixture.componentRef.setInput('open', options.open ?? true);
  fixture.detectChanges();
  const closed = vi.fn();
  fixture.componentInstance.closed.subscribe(closed);
  const element: HTMLElement = fixture.nativeElement;
  const settle = async () => {
    fixture.detectChanges();
    await new Promise((resolve) => setTimeout(resolve));
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };
  await settle();
  /** Restore the session with another access, as an `access-changed` frame does. */
  const restoreAccess = async (scoped: readonly string[]) => {
    session.set(sessionOf(scoped));
    await settle();
  };
  /** Send one `job-changed` frame to every fake stream that the sheet opened. */
  const emitRefreshJob = async (
    jobId: string,
    displayId = 'REF-001',
  ): Promise<void> => {
    for (const source of refreshSources) {
      source.emit('job-changed', {
        type: 'job-changed',
        jobId,
        displayId,
        revision: 2,
        requestedBy: principal,
      });
    }
    await settle();
    await settle();
    await settle();
  };
  const button = (name: string) =>
    [...element.querySelectorAll('button')].find(
      (candidate) =>
        candidate.textContent?.replace(/\s+/g, ' ').trim() === name,
    );
  const radios = () => [
    ...element.querySelectorAll<HTMLInputElement>('mat-radio-button input'),
  ];
  const choose = async (index: number) => {
    radios()[index]?.click();
    await settle();
  };
  const acknowledge = async () => {
    const box = element.querySelector<HTMLInputElement>(
      'mat-checkbox input[type="checkbox"]',
    );
    if (!box) throw new Error('The acknowledgment checkbox is missing.');
    box.click();
    await settle();
  };
  const rows = () => [...element.querySelectorAll('tbody tr')];
  return {
    fixture,
    element,
    spec,
    request,
    navigate,
    closed,
    button,
    radios,
    choose,
    acknowledge,
    rows,
    settle,
    restoreAccess,
    emitRefreshJob,
    refreshSources,
  };
}

it('opens at Choose with the command and its target summary', async () => {
  const { element, button, radios } = await setup();
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Choose a device command',
  );
  expect(element.textContent).toContain('8 selected devices · Not submitted');
  expect(element.textContent).toContain('Command');
  expect(radios()).toHaveLength(3);
  expect(radios()[0].checked).toBe(true);
  expect(radios()[1].disabled).toBe(true);
  expect(radios()[2].disabled).toBe(true);
  expect(element.textContent).toContain(
    'Restarts the devices and interrupts active sessions.',
  );
  expect(element.textContent).toContain('6 of 8 selected devices are active.');
  expect(element.textContent).toContain(
    'Excluded devices stay out of the job.',
  );
  expect(element.textContent).not.toContain(
    'The review lists each excluded device with its reason.',
  );
  expect(button('Review Reboot')?.disabled).toBe(false);
});

/** The count line of each option in the first step. */
const countLines = (element: HTMLElement) =>
  [...element.querySelectorAll('.option-line')]
    .map((line) => line.textContent?.trim() ?? '')
    .filter((line) => line.includes(' selected device'));

const ACTIVE_LINE = '6 of 8 selected devices are active.';
const DISABLED_LINE = '1 of 8 selected devices is disabled.';
const EITHER_LINE = '5 of 8 selected devices are active or disabled.';
const actionLine = (count: number) =>
  `${count} of 8 selected devices can take this action.`;

// The API excludes a device outside the scope of Device Read, of Bulk Actions, or of the
// permission of the action. Each row limits one permission and lists the lines of the sheet.
it.each([
  ['command', 'devices:read', [actionLine(6), actionLine(6), actionLine(6)]],
  [
    'command',
    'devices:bulk-actions',
    [actionLine(6), actionLine(6), actionLine(6)],
  ],
  ['command', 'devices:commands', [actionLine(6), ACTIVE_LINE, ACTIVE_LINE]],
  ['command', 'devices:wipe', [ACTIVE_LINE, actionLine(6), actionLine(6)]],
  ['command', 'devices:status', [ACTIVE_LINE, ACTIVE_LINE, ACTIVE_LINE]],
  ['status', 'devices:read', [actionLine(6), actionLine(1), actionLine(5)]],
  [
    'status',
    'devices:bulk-actions',
    [actionLine(6), actionLine(1), actionLine(5)],
  ],
  ['status', 'devices:status', [actionLine(6), actionLine(1), EITHER_LINE]],
  [
    'status',
    'devices:deprovision',
    [ACTIVE_LINE, DISABLED_LINE, actionLine(5)],
  ],
  ['status', 'devices:commands', [ACTIVE_LINE, DISABLED_LINE, EITHER_LINE]],
] as const)(
  'counts the options of the %s sheet when %s leaves out some devices',
  async (family, permission, lines) => {
    const { element, choose, settle } = await setup({
      family,
      coverage: SIX_ACTION_COVERAGE,
      scoped: [permission],
    });
    if (family === 'status') {
      // Deprovision has no count before its reason (D12).
      await choose(2);
      (await openReasons(element, settle))[0].click();
      await settle();
    }
    expect(countLines(element)).toEqual(lines);
  },
);

// An administrator can change the access of the person while the sheet is open. The counts of
// the prepared preview stay, so the sentence claims no status under either access.
it.each([
  ['wider', ['devices:read'], actionLine(6), []],
  ['narrower', [], ACTIVE_LINE, ['devices:read']],
] as const)(
  'claims no status when a %s access replaces the access of the preview',
  async (_change, before, line, after) => {
    const { element, button, restoreAccess, settle } = await setup({
      scoped: before,
    });
    expect(countLines(element)).toEqual([line]);
    await restoreAccess(after);
    expect(countLines(element)).toEqual([actionLine(6)]);
    // Review reads the same preview again.
    button('Review Reboot')?.click();
    await settle();
    button('Back to command')?.click();
    await settle();
    expect(countLines(element)).toEqual([actionLine(6)]);
  },
);

const WHOLE_DOMAIN: readonly string[] = [];
const LIMITED: readonly string[] = ['devices:read'];

/** Hold each preparation answer. The API has counted already, so the answer keeps its counts. */
function heldPreparations(answer: RequestHandler) {
  let held: Promise<void> | undefined;
  let release: () => void = () => undefined;
  const request: RequestHandler = async (path, body) => {
    const response = await answer(path, body);
    if (path.endsWith('/previews')) await held;
    return response;
  };
  const hold = () => {
    held = new Promise((resolve) => (release = resolve));
  };
  return { request, hold, release: () => release() };
}

const preparationsOf = ({ request }: Awaited<ReturnType<typeof setup>>) =>
  request.mock.calls.filter(([path]) => path.endsWith('/previews')).length;

// The access can also change between a request and its answer. The answer does not name the access
// of its counts. Each row lists the access of the request, then each access before the answer and
// each access after it.
describe.each([
  ['command', [actionLine(6)]],
  ['status', [actionLine(6), actionLine(1)]],
] as const)('a held preview of the %s sheet', (family, lines) => {
  it.each([
    ['wider', LIMITED, [WHOLE_DOMAIN], []],
    ['narrower and wider', WHOLE_DOMAIN, [LIMITED, WHOLE_DOMAIN], []],
    ['wider after the answer', WHOLE_DOMAIN, [LIMITED], [WHOLE_DOMAIN]],
  ])(
    'claims no status when the access gets %s',
    async (_change, first, beforeAnswer, afterAnswer) => {
      const preparation = heldPreparations(
        standardRequest(reenablePreview, reenableTargets),
      );
      preparation.hold();
      const ui = await setup({
        family,
        scoped: first,
        request: preparation.request,
      });
      expect(preparationsOf(ui)).toBe(lines.length);
      for (const access of beforeAnswer) await ui.restoreAccess(access);
      expect(countLines(ui.element)).toEqual([]);
      preparation.release();
      await ui.settle();
      for (const access of afterAnswer) await ui.restoreAccess(access);
      expect(countLines(ui.element)).toEqual(lines);
    },
  );
});

it('starts Change status with no option and the target summaries', async () => {
  const { element, button, choose } = await setup({ family: 'status' });
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Change device status',
  );
  expect(element.textContent).toContain('Status change');
  expect(element.textContent).toContain(
    'Blocks user access while keeping devices enrolled.',
  );
  expect(element.textContent).toContain('Restores access to disabled devices.');
  expect(element.textContent).toContain('6 of 8 selected devices are active.');
  expect(element.textContent).toContain('1 of 8 selected devices is disabled.');
  expect(button('Review')?.disabled).toBe(true);
  await choose(0);
  expect(button('Review Disable')?.disabled).toBe(false);
  await choose(1);
  expect(button('Review Re-enable')?.disabled).toBe(false);
});

it('lists every frozen target with its status and exclusion reason', async () => {
  const { element, button, rows, settle } = await setup();
  button('Review Reboot')?.click();
  await settle();
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Review 6 Reboot commands',
  );
  expect(element.textContent).toContain('8 devices · 6 commands · 2 excluded');
  expect(element.textContent).toContain(
    'Targets are frozen. New matching devices will not join this job.',
  );
  expect(element.textContent).toContain('Reboot targets');
  expect(element.textContent).toContain('Frozen Reboot targets');
  expect(rows()).toHaveLength(8);
  expect(rows()[0].textContent).toContain('C0A1-0001');
  expect(rows()[0].textContent).toContain('Active');
  expect(rows()[0].textContent).toContain('Reboot');
  expect(rows()[6].textContent).toContain('Disabled');
  expect(rows()[6].textContent).toContain('Not sent');
  expect(rows()[6].textContent).toContain('Excluded · Device is disabled');
  expect(rows()[7].textContent).toContain('Deprovisioned');
  expect(rows()[7].textContent).toContain('Excluded · Device is deprovisioned');
  expect(button('Continue to confirmation')?.disabled).toBe(false);
  expect(button('Back to command')).toBeDefined();
});

it('keeps Send disabled until the acknowledgment is ticked', async () => {
  const { element, button, acknowledge, settle } = await setup();
  button('Review Reboot')?.click();
  await settle();
  button('Continue to confirmation')?.click();
  await settle();
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Reboot 6 devices',
  );
  expect(element.textContent).toContain('Reboot interrupts active sessions');
  expect(element.textContent).toContain(
    'I understand that restarting these devices interrupts users.',
  );
  expect(button('Send Reboot to 6 devices')?.disabled).toBe(true);
  await acknowledge();
  expect(button('Send Reboot to 6 devices')?.disabled).toBe(false);
});

it('sends the confirmation and shows the command receipt', async () => {
  const { element, button, acknowledge, settle, request, navigate } =
    await setup();
  button('Review Reboot')?.click();
  await settle();
  button('Continue to confirmation')?.click();
  await settle();
  await acknowledge();
  button('Send Reboot to 6 devices')?.click();
  await settle();
  expect(
    request.mock.calls.some(
      ([path]) =>
        path === `/api/devices/commands/previews/${commandPreviewId}/confirm`,
    ),
  ).toBe(true);
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Command job created',
  );
  expect(element.textContent).toContain('Job CMD-001 · Running');
  expect(element.textContent).toContain('Your job is saved');
  expect(element.textContent).toContain(
    '6 devices · 6 Reboot commands. Google changes have not completed.',
  );
  expect(element.textContent).toContain(
    'You can close this panel and follow progress in Jobs.',
  );
  button('View job')?.click();
  await settle();
  expect(navigate).toHaveBeenCalledWith(['/jobs', 'CMD-001']);
});

it('confirms Disable with the destructive button and no checkbox', async () => {
  const { element, button, choose, settle, request } = await setup({
    family: 'status',
  });
  await choose(0);
  button('Review Disable')?.click();
  await settle();
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Review 6 Disable status changes',
  );
  expect(element.textContent).toContain(
    '8 devices · 6 status changes · 2 excluded',
  );
  expect(element.textContent).toContain('Status change');
  button('Continue to confirmation')?.click();
  await settle();
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Disable 6 devices',
  );
  expect(element.textContent).toContain('Block user access on 6 devices');
  expect(element.textContent).toContain(
    'Disable blocks user access. These devices remain enrolled. Re-enable restores access.',
  );
  expect(element.textContent).toContain(
    '6 eligible · 2 excluded · Exact targets are recorded with the job.',
  );
  expect(element.querySelector('mat-checkbox')).toBeNull();
  const confirm = button('Disable 6 devices');
  expect(confirm?.classList.contains('destructive')).toBe(true);
  expect(confirm?.disabled).toBe(false);
  confirm?.click();
  await settle();
  expect(
    request.mock.calls.some(
      ([path]) =>
        path ===
        `/api/devices/status-changes/previews/${disablePreviewId}/confirm`,
    ),
  ).toBe(true);
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Status job created',
  );
  expect(element.textContent).toContain('6 devices · 6 status changes.');
});

it('shows the no-eligible state for Re-enable and lists each device', async () => {
  const { element, button, choose, settle, rows } = await setup({
    family: 'status',
    count: 3,
    reenable: reenableNone,
  });
  await choose(1);
  button('Review Re-enable')?.click();
  await settle();
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Nothing to re-enable',
  );
  expect(element.textContent).toContain('3 selected devices · No job created');
  expect(element.textContent).toContain('No devices can be re-enabled');
  expect(element.textContent).toContain('All 3 devices are already active.');
  expect(element.textContent).toContain(
    'Eligible: 0 · Already active: 3. No job will be created.',
  );
  expect(element.textContent).toContain(
    'Select disabled devices to re-enable access.',
  );
  expect(element.textContent).toContain('Selected devices');
  expect(element.textContent).not.toContain('Re-enable targets');
  expect(rows()).toHaveLength(3);
  expect(rows()[0].textContent).toContain('Not changed');
  expect(rows()[0].textContent).toContain('Excluded · Device is active');
  expect(button('Continue to confirmation')).toBeUndefined();
  button('Change action')?.click();
  await settle();
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Change device status',
  );
});

it('shows the expired preview problem when Review answers 410', async () => {
  const { element, button, settle } = await setup({
    request: (path) =>
      path.endsWith('/previews')
        ? Response.json(commandPreview, { status: 201 })
        : Response.json(
            {
              reason: 'preview-expired',
              expiresAt: '2026-10-20T19:17:00.000Z',
            },
            { status: 410 },
          ),
  });
  button('Review Reboot')?.click();
  await settle();
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Preview expired',
  );
  expect(element.textContent).toContain(
    'Prepare a new preview before confirming',
  );
});

it('shows the permission problem when Review answers 403', async () => {
  const { element, button, settle } = await setup({
    request: () => Response.json({}, { status: 403 }),
  });
  button('Review Reboot')?.click();
  await settle();
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Send command is unavailable',
  );
  expect(element.textContent).toContain(
    'You need the devices:read, devices:commands, and devices:bulk-actions permissions to send device commands. Ask your administrator for access.',
  );
});

it('shows the selection-expired state instead of the options', async () => {
  const { element, radios } = await setup({ expired: true });
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Selection expired',
  );
  expect(element.textContent).toContain(
    'The browsing selection expired. Return to Devices and select the devices again.',
  );
  expect(radios()).toHaveLength(0);
});

it('reports a changed selection only after the review freezes a preview', async () => {
  const note = 'The selection changed after this preview.';
  const { element, button, spec, settle } = await setup();
  expect(element.textContent).not.toContain(note);
  button('Review Reboot')?.click();
  await settle();
  expect(element.textContent).not.toContain(note);
  spec.set(selection(9));
  await settle();
  expect(element.textContent).toContain(note);
  expect(element.textContent).toContain(
    'Change action to preview the new selection.',
  );
});

it('shows the three step labels with the active step', async () => {
  const { element } = await setup();
  const steps = [...element.querySelectorAll('li.step')];
  expect(steps.map((step) => step.textContent?.trim())).toEqual([
    '1Choose',
    '2Review, not started',
    '3Confirm, not started',
  ]);
  expect(steps[0].getAttribute('aria-current')).toBe('step');
  expect(element.querySelector('ol.stepper')?.getAttribute('aria-label')).toBe(
    'Send command steps',
  );
});

it('replays a lost confirmation when the sheet reopens', async () => {
  const ordinary = standardRequest(reenablePreview, reenableTargets);
  let confirmations = 0;
  const { fixture, element, button, acknowledge, settle, request } =
    await setup({
      request: (path) => {
        if (path.endsWith('/confirm')) {
          confirmations++;
          return confirmations === 1
            ? Promise.reject(new TypeError('The connection closed.'))
            : Response.json(receipt, { status: 201 });
        }
        return ordinary(path);
      },
    });
  button('Review Reboot')?.click();
  await settle();
  button('Continue to confirmation')?.click();
  await settle();
  await acknowledge();
  button('Send Reboot to 6 devices')?.click();
  await settle();
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'The confirmation did not finish',
  );
  const confirmed = () =>
    request.mock.calls.filter(([path]) => path.endsWith('/confirm'));
  expect(confirmed()).toHaveLength(1);
  const previewPosts = request.mock.calls.filter(
    ([path]) => path === '/api/devices/commands/previews',
  ).length;

  // Close the sheet and open it again in the same tab.
  fixture.componentRef.setInput('open', false);
  fixture.detectChanges();
  fixture.componentRef.setInput('open', true);
  await settle();

  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Command job created',
  );
  expect(element.textContent).toContain('Job CMD-001 · Running');
  expect(confirmed()).toHaveLength(2);
  const [first, second] = confirmed();
  expect(second?.[0]).toBe(first?.[0]);
  expect(second?.[1]).toEqual(first?.[1]);
  expect(first?.[1]).toEqual({
    manifestDigest: commandPreview.manifestDigest,
    acknowledged: true,
  });
  // The replay answered before the sheet prepared another preview.
  expect(
    request.mock.calls.filter(
      ([path]) => path === '/api/devices/commands/previews',
    ),
  ).toHaveLength(previewPosts);
});

it('recovers a status receipt without a chosen option', async () => {
  const ordinary = standardRequest(reenablePreview, reenableTargets);
  const { fixture, element, settle } = await setup({
    family: 'status',
    open: false,
    request: (path) => {
      if (path.endsWith('/confirm'))
        return Response.json(statusReceipt, { status: 201 });
      return ordinary(path);
    },
  });
  sessionStorage.setItem(
    `${ACTION_CONFIRMATION_PREFIX}${principal}.status.${disablePreviewId}`,
    JSON.stringify({
      family: 'status',
      previewId: disablePreviewId,
      manifestDigest: disablePreview.manifestDigest,
    }),
  );
  fixture.componentRef.setInput('open', true);
  await settle();
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Status job created',
  );
  expect(element.textContent).toContain('Job STS-001 · Running');
  expect(element.textContent).toContain(
    '6 devices · 6 status changes. Google changes have not completed.',
  );
});

it('prepares a new preview when the selection changes under Choose', async () => {
  const ordinary = standardRequest(reenablePreview, reenableTargets);
  let rebootPosts = 0;
  const { element, button, spec, settle } = await setup({
    request: (path, body) => {
      if (path === '/api/devices/commands/previews') {
        if ((body as { commandType?: string }).commandType !== 'REBOOT')
          return ordinary(path, body);
        rebootPosts++;
        return Response.json(
          rebootPosts === 1 ? commandPreview : replacementPreview,
          { status: 201 },
        );
      }
      if (path === `/api/devices/commands/previews/${replacementPreviewId}`)
        return Response.json(replacementPreview);
      if (path.includes(`${replacementPreviewId}/targets`))
        return Response.json({
          targets: commandTargets.slice(0, 4),
          nextCursor: null,
        });
      return ordinary(path, body);
    },
  });
  // The same device count with another scope is still another selection.
  spec.set({ ...selection(8), added: 7, excluded: 1 });
  await settle();
  button('Review Reboot')?.click();
  await settle();
  expect(rebootPosts).toBe(2);
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Review 4 Reboot commands',
  );
  expect(element.textContent).not.toContain(
    'The selection changed after this preview.',
  );
});

it('keeps the frozen scope when Back to preview follows a selection change', async () => {
  const ordinary = standardRequest(reenablePreview, reenableTargets);
  let rebootPosts = 0;
  const { element, button, spec, settle } = await setup({
    request: (path, body) => {
      if (path === '/api/devices/commands/previews') {
        if ((body as { commandType?: string }).commandType !== 'REBOOT')
          return ordinary(path, body);
        rebootPosts++;
        return Response.json(
          rebootPosts === 1 ? commandPreview : replacementPreview,
          { status: 201 },
        );
      }
      if (path === `/api/devices/commands/previews/${replacementPreviewId}`)
        return Response.json(replacementPreview);
      if (path.includes(`${replacementPreviewId}/targets`))
        return Response.json({
          targets: commandTargets.slice(0, 4),
          nextCursor: null,
        });
      return ordinary(path, body);
    },
  });
  button('Review Reboot')?.click();
  await settle();
  button('Continue to confirmation')?.click();
  await settle();
  spec.set({ ...selection(8), added: 7, excluded: 1 });
  await settle();
  button('Back to preview')?.click();
  await settle();
  // The reviewed scope stays frozen; a new selection needs Change action.
  expect(rebootPosts).toBe(1);
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Review 6 Reboot commands',
  );
  expect(element.textContent).toContain(
    'The selection changed after this preview.',
  );
});

it('prepares a fresh command preview after the cached one expires', async () => {
  const ordinary = standardRequest(reenablePreview, reenableTargets);
  let rebootPosts = 0;
  let expiredReads = 0;
  const { element, button, settle } = await setup({
    request: (path, body) => {
      if (path === '/api/devices/commands/previews') {
        if ((body as { commandType?: string }).commandType !== 'REBOOT')
          return ordinary(path, body);
        rebootPosts++;
        return Response.json(
          rebootPosts === 1 ? commandPreview : replacementPreview,
          { status: 201 },
        );
      }
      if (path === `/api/devices/commands/previews/${commandPreviewId}`) {
        expiredReads++;
        return Response.json(
          { reason: 'preview-expired', expiresAt: '2026-10-20T19:17:00.000Z' },
          { status: 410 },
        );
      }
      if (path === `/api/devices/commands/previews/${replacementPreviewId}`)
        return Response.json(replacementPreview);
      if (path.includes(`${replacementPreviewId}/targets`))
        return Response.json({
          targets: commandTargets.slice(0, 4),
          nextCursor: null,
        });
      return ordinary(path, body);
    },
  });
  button('Review Reboot')?.click();
  await settle();
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Preview expired',
  );
  button('Change action')?.click();
  await settle();
  button('Review Reboot')?.click();
  await settle();
  expect(expiredReads).toBe(1);
  expect(rebootPosts).toBe(2);
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Review 4 Reboot commands',
  );
});

it('prepares a fresh Disable preview after the cached one expires', async () => {
  const ordinary = standardRequest(reenablePreview, reenableTargets);
  let disablePosts = 0;
  let expiredReads = 0;
  const { element, button, choose, settle } = await setup({
    family: 'status',
    request: (path, body) => {
      if (path === '/api/devices/status-changes/previews') {
        const action = (body as { statusAction?: string } | undefined)
          ?.statusAction;
        if (action === 'disable') {
          disablePosts++;
          return Response.json(
            disablePosts === 1 ? disablePreview : replacementDisable,
            { status: 201 },
          );
        }
        return Response.json(reenablePreview, { status: 201 });
      }
      if (path === `/api/devices/status-changes/previews/${disablePreviewId}`) {
        expiredReads++;
        return Response.json({ reason: 'preview-expired' }, { status: 410 });
      }
      if (
        path === `/api/devices/status-changes/previews/${replacementDisableId}`
      )
        return Response.json(replacementDisable);
      if (path.includes(`${replacementDisableId}/targets`))
        return Response.json({
          targets: commandTargets.slice(0, 4),
          nextCursor: null,
        });
      return ordinary(path, body);
    },
  });
  await choose(0);
  button('Review Disable')?.click();
  await settle();
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Preview expired',
  );
  button('Change action')?.click();
  await settle();
  button('Review Disable')?.click();
  await settle();
  expect(expiredReads).toBe(1);
  expect(disablePosts).toBe(2);
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Review 4 Disable status changes',
  );
});

it('retries the preparation when Review has no preview', async () => {
  const ordinary = standardRequest(reenablePreview, reenableTargets);
  let commandPosts = 0;
  const { element, button, settle } = await setup({
    request: (path, body) => {
      if (path === '/api/devices/commands/previews') {
        commandPosts++;
        if (commandPosts < 3)
          return Response.json({ reason: 'unavailable' }, { status: 503 });
        const commandType = (body as { commandType?: string }).commandType;
        return Response.json(
          commandType === 'WIPE_USERS'
            ? wipePreview
            : commandType === 'REMOTE_POWERWASH'
              ? powerwashPreview
              : commandPreview,
          { status: 201 },
        );
      }
      return ordinary(path, body);
    },
  });
  button('Review Reboot')?.click();
  await settle();
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'The preview is unavailable',
  );
  expect(commandPosts).toBe(2);
  button('Retry')?.click();
  await settle();
  expect(commandPosts).toBe(3);
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Review 6 Reboot commands',
  );
});

it('keeps a lost command confirmation when a named replay answer may hide a job', async () => {
  const ordinary = standardRequest(reenablePreview, reenableTargets);
  let confirmations = 0;
  let replayForbidden = false;
  let commandPosts = 0;
  const { fixture, element, button, acknowledge, settle, request } =
    await setup({
      request: (path) => {
        if (path === '/api/devices/commands/previews') commandPosts++;
        if (path.endsWith('/confirm')) {
          confirmations++;
          if (confirmations === 1)
            return Promise.reject(new TypeError('The connection closed.'));
          if (confirmations === 2 && replayForbidden)
            return Response.json({}, { status: 403 });
          return Response.json(receipt, { status: 201 });
        }
        return ordinary(path);
      },
    });
  button('Review Reboot')?.click();
  await settle();
  button('Continue to confirmation')?.click();
  await settle();
  await acknowledge();
  button('Send Reboot to 6 devices')?.click();
  await settle();
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'The confirmation did not finish',
  );
  const confirmed = () =>
    request.mock.calls.filter(([path]) => path.endsWith('/confirm'));
  expect(confirmed()).toHaveLength(1);
  const postsAfterSubmit = commandPosts;

  // The replay answers 403, which the API returns before the receipt lookup.
  fixture.componentRef.setInput('open', false);
  fixture.detectChanges();
  replayForbidden = true;
  fixture.componentRef.setInput('open', true);
  await settle();

  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'The command job may exist',
  );
  expect(element.textContent).toContain('The receipt is unavailable');
  expect(element.textContent).toContain('Check Jobs for this job');
  expect(button('View jobs')).toBeDefined();
  expect(button('Change action')).toBeUndefined();
  expect(confirmed()).toHaveLength(2);
  expect(confirmed()[1]?.[0]).toBe(confirmed()[0]?.[0]);
  expect(confirmed()[1]?.[1]).toEqual(confirmed()[0]?.[1]);
  expect(commandPosts).toBe(postsAfterSubmit);

  // The identity survives another closure and settles on the receipt.
  fixture.componentRef.setInput('open', false);
  fixture.detectChanges();
  replayForbidden = false;
  fixture.componentRef.setInput('open', true);
  await settle();

  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Command job created',
  );
  expect(element.textContent).toContain('Job CMD-001 · Running');
  expect(confirmed()).toHaveLength(3);
  expect(confirmed()[2]?.[0]).toBe(confirmed()[0]?.[0]);
  expect(confirmed()[2]?.[1]).toEqual(confirmed()[0]?.[1]);
  expect(commandPosts).toBe(postsAfterSubmit);
});

it('keeps a lost status confirmation when a named replay answer may hide a job', async () => {
  const ordinary = standardRequest(reenablePreview, reenableTargets);
  let confirmations = 0;
  let statusPosts = 0;
  const { fixture, element, settle, request } = await setup({
    family: 'status',
    open: false,
    request: (path, body) => {
      if (path === '/api/devices/status-changes/previews') statusPosts++;
      if (path.endsWith('/confirm')) {
        confirmations++;
        return confirmations === 1
          ? Response.json({ reason: 'preview-changed' }, { status: 409 })
          : Response.json(statusReceipt, { status: 201 });
      }
      return ordinary(path, body);
    },
  });
  sessionStorage.setItem(
    `${ACTION_CONFIRMATION_PREFIX}${principal}.status.${disablePreviewId}`,
    JSON.stringify({
      family: 'status',
      previewId: disablePreviewId,
      manifestDigest: disablePreview.manifestDigest,
    }),
  );
  fixture.componentRef.setInput('open', true);
  await settle();

  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'The status job may exist',
  );
  expect(element.textContent).toContain('The receipt is unavailable');
  expect(element.textContent).toContain('Check Jobs for this job');
  expect(confirmations).toBe(1);
  expect(statusPosts).toBe(0);

  fixture.componentRef.setInput('open', false);
  fixture.detectChanges();
  fixture.componentRef.setInput('open', true);
  await settle();

  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Status job created',
  );
  expect(element.textContent).toContain('Job STS-001 · Running');
  expect(confirmations).toBe(2);
  expect(statusPosts).toBe(0);
  const confirmed = request.mock.calls.filter(([path]) =>
    path.endsWith('/confirm'),
  );
  expect(confirmed[1]?.[0]).toBe(confirmed[0]?.[0]);
  expect(confirmed[1]?.[1]).toEqual(confirmed[0]?.[1]);
});

for (const answer of [
  'forbidden',
  'permission-changed',
  'preview-changed',
  'connection-required',
] as const) {
  it(`keeps a command confirmation when its opening replay answers ${answer}`, async () => {
    const ordinary = standardRequest(reenablePreview, reenableTargets);
    let confirmations = 0;
    let previewPosts = 0;
    const { fixture, element, settle, request } = await setup({
      open: false,
      request: (path) => {
        if (path === '/api/devices/commands/previews') previewPosts++;
        if (path.endsWith('/confirm')) {
          confirmations++;
          if (confirmations === 1)
            return Response.json(
              answer === 'forbidden' ? {} : { reason: answer },
              { status: answer === 'forbidden' ? 403 : 409 },
            );
          return Response.json(receipt, { status: 201 });
        }
        return ordinary(path);
      },
    });
    sessionStorage.setItem(
      `${ACTION_CONFIRMATION_PREFIX}${principal}.command.${commandPreviewId}`,
      JSON.stringify({
        family: 'command',
        previewId: commandPreviewId,
        manifestDigest: commandPreview.manifestDigest,
      }),
    );
    fixture.componentRef.setInput('open', true);
    await settle();
    expect(element.querySelector('h1')?.textContent?.trim()).toBe(
      'The command job may exist',
    );
    expect(element.textContent).toContain('Check Jobs for this job');
    expect(confirmations).toBe(1);
    expect(previewPosts).toBe(0);

    fixture.componentRef.setInput('open', false);
    fixture.detectChanges();
    fixture.componentRef.setInput('open', true);
    await settle();
    expect(element.querySelector('h1')?.textContent?.trim()).toBe(
      'Command job created',
    );
    expect(confirmations).toBe(2);
    expect(previewPosts).toBe(0);
    const confirmed = request.mock.calls.filter(([path]) =>
      path.endsWith('/confirm'),
    );
    expect(confirmed[1]?.[0]).toBe(confirmed[0]?.[0]);
    expect(confirmed[1]?.[1]).toEqual(confirmed[0]?.[1]);
  });
}

for (const family of ['command', 'status'] as const) {
  it(`initializes Choose after a ${family} replay problem offers Change action`, async () => {
    const ordinary = standardRequest(reenablePreview, reenableTargets);
    const retainedPreviewId =
      family === 'command' ? commandPreviewId : disablePreviewId;
    const retainedDigest =
      family === 'command'
        ? commandPreview.manifestDigest
        : disablePreview.manifestDigest;
    let previewPosts = 0;
    const { fixture, element, button, choose, settle } = await setup({
      family,
      open: false,
      request: (path, body) => {
        if (
          path ===
          (family === 'command'
            ? '/api/devices/commands/previews'
            : '/api/devices/status-changes/previews')
        )
          previewPosts++;
        if (path.endsWith('/confirm'))
          return Response.json(
            { reason: 'preview-not-found' },
            { status: 404 },
          );
        return ordinary(path, body);
      },
    });
    sessionStorage.setItem(
      `${ACTION_CONFIRMATION_PREFIX}${principal}.${family}.${retainedPreviewId}`,
      JSON.stringify({
        family,
        previewId: retainedPreviewId,
        manifestDigest: retainedDigest,
      }),
    );
    fixture.componentRef.setInput('open', true);
    await settle();

    expect(element.querySelector('h1')?.textContent?.trim()).toBe(
      'Preview not found',
    );
    expect(element.textContent).toContain('This preview is unavailable');
    expect(previewPosts).toBe(0);

    button('Change action')?.click();
    await settle();
    expect(element.textContent).not.toContain('Loading the selection…');
    expect(
      element.querySelectorAll('mat-radio-button input').length,
    ).toBeGreaterThan(0);

    if (family === 'command') {
      button('Review Reboot')?.click();
    } else {
      await choose(0);
      button('Review Disable')?.click();
    }
    await settle();
    expect(element.querySelector('h1')?.textContent?.trim()).toBe(
      family === 'command'
        ? 'Review 6 Reboot commands'
        : 'Review 6 Disable status changes',
    );
    expect(previewPosts).toBe(family === 'command' ? 1 : 2);
  });
}

/** The four labels of the Deprovision reason select, in record order (D11). */
const REASON_LABELS = [
  'Retiring from fleet',
  'Different model replacement',
  'Same model replacement',
  'ChromeOS Flex upgrade transfer',
];

/** Open the reason select and return its options. */
async function openReasons(
  element: HTMLElement,
  settle: () => Promise<void>,
): Promise<HTMLElement[]> {
  const select = element.querySelector<HTMLElement>('mat-select');
  if (!select) throw new Error('The reason select is missing.');
  select.click();
  await settle();
  const panels = [
    ...document.querySelectorAll<HTMLElement>('.mat-mdc-select-panel'),
  ];
  return [
    ...(panels.at(-1)?.querySelectorAll<HTMLElement>('mat-option') ?? []),
  ];
}

/** Type one value into the typed phrase field. */
async function typePhrase(
  element: HTMLElement,
  settle: () => Promise<void>,
  value: string,
): Promise<void> {
  const input = element.querySelector<HTMLInputElement>('.field-block input');
  if (!input) throw new Error('The typed phrase field is missing.');
  input.value = value;
  input.dispatchEvent(new Event('input'));
  await settle();
}

it('keeps Wipe and Powerwash visible and disabled without devices:wipe', async () => {
  const { element, radios } = await setup();
  expect(radios()).toHaveLength(3);
  expect(radios()[1].disabled).toBe(true);
  expect(radios()[2].disabled).toBe(true);
  expect(element.textContent).toContain(
    'You need the devices:read, devices:wipe, and devices:bulk-actions permissions to wipe user data or powerwash devices. Ask your administrator for access.',
  );
  // The one command that this person can send starts selected (state 11).
  expect(radios()[0].checked).toBe(true);
});

it('keeps Deprovision visible and disabled without devices:deprovision', async () => {
  const { element, radios } = await setup({
    family: 'status',
    actions: ['devices:read', 'devices:bulk-actions', 'devices:status'],
  });
  expect(radios()).toHaveLength(3);
  expect(radios()[0].disabled).toBe(false);
  expect(radios()[1].disabled).toBe(false);
  expect(radios()[2].disabled).toBe(true);
  expect(element.textContent).toContain(
    'You need the devices:read, devices:deprovision, and devices:bulk-actions permissions to deprovision devices. Ask your administrator for access.',
  );
});

it('collects the Deprovision reason and freezes it into the preview (D12)', async () => {
  const ordinary = standardRequest(reenablePreview, reenableTargets);
  const { element, button, choose, radios, settle, request } = await setup({
    family: 'status',
    actions: [...DEFAULT_ACTIONS, 'devices:deprovision'],
    request: (path, body) => ordinary(path, body),
  });
  await choose(2);
  expect(radios()[2].checked).toBe(true);
  expect(button('Review Deprovision')?.disabled).toBe(true);

  const options = await openReasons(element, settle);
  expect(options.map((option) => option.textContent?.trim())).toEqual(
    REASON_LABELS,
  );
  options[0].click();
  await settle();

  expect(request).toHaveBeenCalledWith('/api/devices/status-changes/previews', {
    gridId: DEVICES_GRID,
    tabId,
    statusAction: 'deprovision',
    deprovisionReason: 'DEPROVISION_REASON_RETIRING_DEVICE',
  });
  expect(element.textContent).toContain(
    '5 of 8 selected devices are active or disabled.',
  );
  expect(button('Review Deprovision')?.disabled).toBe(false);

  button('Review Deprovision')?.click();
  await settle();
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Review 5 Deprovision status changes',
  );
  expect(element.textContent).toContain(
    'Deprovision reason: Retiring from fleet',
  );
  expect(element.textContent).toContain(
    'Deprovision does not erase local data. Send Powerwash first to erase a device that leaves the district.',
  );
});

it('requires a new preview when the Deprovision reason changes (D12)', async () => {
  const ordinary = standardRequest(reenablePreview, reenableTargets);
  const posts: (string | undefined)[] = [];
  let currentReason: string | undefined;
  const { element, button, choose, settle } = await setup({
    family: 'status',
    actions: [...DEFAULT_ACTIONS, 'devices:deprovision'],
    request: (path, body) => {
      const parsed = body as
        | { statusAction?: string; deprovisionReason?: string }
        | undefined;
      if (
        path === '/api/devices/status-changes/previews' &&
        parsed?.statusAction === 'deprovision'
      ) {
        posts.push(parsed.deprovisionReason);
        currentReason = parsed.deprovisionReason;
        return Response.json({
          ...deprovisionPreview,
          deprovisionReason: parsed.deprovisionReason,
        });
      }
      if (
        path ===
          `/api/devices/status-changes/previews/${deprovisionPreviewId}` &&
        currentReason
      )
        return Response.json({
          ...deprovisionPreview,
          deprovisionReason: currentReason,
        });
      return ordinary(path, body);
    },
  });
  await choose(2);
  let options = await openReasons(element, settle);
  options[0].click();
  await settle();
  expect(posts).toEqual(['DEPROVISION_REASON_RETIRING_DEVICE']);

  // A second reason drops the frozen preview and prepares another one.
  options = await openReasons(element, settle);
  options[1].click();
  await settle();
  expect(posts).toEqual([
    'DEPROVISION_REASON_RETIRING_DEVICE',
    'DEPROVISION_REASON_DIFFERENT_MODEL_REPLACEMENT',
  ]);

  button('Review Deprovision')?.click();
  await settle();
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Review 5 Deprovision status changes',
  );
  expect(element.textContent).toContain(
    'Deprovision reason: Different model replacement',
  );
});

it('enables Deprovision only when DEPROVISION is typed exactly (D7)', async () => {
  const ordinary = standardRequest(reenablePreview, reenableTargets);
  let confirmBody: unknown = null;
  const { element, button, choose, settle } = await setup({
    family: 'status',
    actions: [...DEFAULT_ACTIONS, 'devices:deprovision'],
    request: (path, body) => {
      if (path.endsWith('/confirm')) {
        confirmBody = body;
        return Response.json(statusReceipt, { status: 201 });
      }
      return ordinary(path, body);
    },
  });
  await choose(2);
  const options = await openReasons(element, settle);
  options[0].click();
  await settle();
  button('Review Deprovision')?.click();
  await settle();
  button('Continue to confirmation')?.click();
  await settle();

  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Deprovision 5 devices',
  );
  // Deprovision carries no acknowledgment box (D8).
  expect(element.querySelectorAll('mat-checkbox')).toHaveLength(0);
  const create = () => button('Deprovision 5 devices');
  expect(create()?.disabled).toBe(true);
  expect(element.textContent).not.toContain('The phrase does not match.');

  await typePhrase(element, settle, 'deprovision');
  expect(create()?.disabled).toBe(true);
  expect(element.textContent).toContain(
    'The phrase does not match. Type DEPROVISION.',
  );

  await typePhrase(element, settle, ' DEPROVISION ');
  expect(create()?.disabled).toBe(false);
  create()?.click();
  await settle();
  expect(confirmBody).toEqual({
    manifestDigest: deprovisionPreview.manifestDigest,
    acknowledged: true,
    typedPhrase: 'DEPROVISION',
  });
});

it('requires the acknowledgment and the phrase of Wipe and Powerwash (D8)', async () => {
  const { element, button, choose, acknowledge, settle } = await setup({
    actions: [...DEFAULT_ACTIONS, 'devices:wipe'],
  });
  await choose(1);
  expect(element.textContent).toContain(
    'Removes local user profiles. Device policy and enrollment remain.',
  );
  button('Review Wipe user data')?.click();
  await settle();
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Review 6 Wipe user data commands',
  );
  expect(element.textContent).toContain(
    'An offline device runs Wipe user data when it next connects, unless the command expires first. The job shows the expiry that Google returns.',
  );
  button('Continue to confirmation')?.click();
  await settle();
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Wipe user data on 6 devices',
  );
  expect(element.textContent).toContain(
    'I understand that all local user profile data will be removed.',
  );
  expect(button('Send Wipe to 6 devices')?.disabled).toBe(true);
  await typePhrase(element, settle, 'WIPE');
  expect(button('Send Wipe to 6 devices')?.disabled).toBe(true);
  await acknowledge();
  expect(button('Send Wipe to 6 devices')?.disabled).toBe(false);

  // POWERWASH is not WIPE (completion step 3).
  await typePhrase(element, settle, 'POWERWASH');
  expect(button('Send Wipe to 6 devices')?.disabled).toBe(true);

  button('Back to preview')?.click();
  await settle();
  button('Back to command')?.click();
  await settle();
  await choose(2);
  button('Review Powerwash')?.click();
  await settle();
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Review 6 Powerwash commands',
  );
  button('Continue to confirmation')?.click();
  await settle();
  await typePhrase(element, settle, 'WIPE');
  await acknowledge();
  expect(button('Send Powerwash to 6 devices')?.disabled).toBe(true);
  await typePhrase(element, settle, 'POWERWASH');
  expect(button('Send Powerwash to 6 devices')?.disabled).toBe(false);
});

/** The refresh job that a stale action preview started (design section 8). */
const actionRefreshJobId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const actionSecondRefreshJobId = '99999999-9999-4999-8999-999999999999';
const actionRefreshDisplayId = 'REF-001';
const actionSecondRefreshDisplayId = 'REF-002';
const refreshedCommandPreviewId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const refreshedDisablePreviewId = 'dddddddd-dddd-4ddd-8ddd-dddddddddd01';

const actionRefreshJob = (
  status: JobDetail['status'] = 'completed',
  overrides: Partial<JobDetail> = {},
): JobDetail => ({
  ...commandJob,
  jobId: actionRefreshJobId,
  displayId: actionRefreshDisplayId,
  action: 'refresh-inventory',
  status,
  finishedAt: status === 'running' ? null : '2026-10-20T19:04:00.000Z',
  confirmedBy: null,
  previewDisplayId: null,
  changes: null,
  commandType: null,
  statusAction: null,
  deprovisionReason: null,
  targetOrgUnitPaths: null,
  canCancel: false,
  ...overrides,
});

const staleCommandPreview: DeviceActionPreview = {
  ...commandPreview,
  stale: true,
  refreshJobId: actionRefreshJobId,
};

const freshCommandPreview: DeviceActionPreview = {
  ...preview(refreshedCommandPreviewId, 'reboot', 8, 5),
  displayId: 'PV-007',
  stale: false,
  refreshJobId: null,
};

const freshCommandTargets: DeviceActionTarget[] = commandTargets.map((item) =>
  item.deviceId === 'synthetic-device-6'
    ? {
        ...item,
        disposition: 'excluded' as const,
        exclusionReason: 'removed',
      }
    : item,
);

const staleDisablePreview: DeviceActionPreview = {
  ...disablePreview,
  stale: true,
  refreshJobId: actionRefreshJobId,
};

const freshDisablePreview: DeviceActionPreview = {
  ...preview(refreshedDisablePreviewId, 'disable', 8, 5),
  displayId: 'PV-008',
  stale: false,
  refreshJobId: null,
};

const freshDisableTargets: DeviceActionTarget[] = commandTargets.map((item) =>
  item.deviceId === 'synthetic-device-6'
    ? {
        ...item,
        disposition: 'excluded' as const,
        exclusionReason: 'removed',
      }
    : item,
);

const staleZeroCommandPreview: DeviceActionPreview = {
  ...commandPreview,
  eligible: 0,
  excluded: 8,
  stale: true,
  refreshJobId: actionRefreshJobId,
};

const zeroCommandTargets: DeviceActionTarget[] = commandTargets.map((item) => ({
  ...item,
  disposition: 'excluded' as const,
  exclusionReason: 'removed',
}));

interface ActionRefreshAnswers {
  family?: 'command' | 'status';
  previews: readonly DeviceActionPreview[];
  bodies: unknown[];
  jobReads: string[];
  job: (displayId: string) => JobDetail;
  targetFor?: (previewId: string) => DeviceActionTarget[];
  /** The first watched preview request answers a server problem. */
  failFirst?: boolean;
  /** The second watched preview request waits for this answer. */
  heldSecond?: () => Promise<DeviceActionPreview>;
  confirm?: () => Promise<Response> | Response;
}

/** The routes of a command or status preview whose refresh job the sheet follows. */
function actionRefreshAnswers(state: ActionRefreshAnswers): RequestHandler {
  const family = state.family ?? 'command';
  const base =
    family === 'status'
      ? '/api/devices/status-changes/previews'
      : '/api/devices/commands/previews';
  let watchedPosts = 0;
  let answerIndex = 0;
  return (path, body) => {
    if (path === base) {
      const request = body as
        | { commandType?: string; statusAction?: string }
        | undefined;
      const key =
        family === 'status' ? request?.statusAction : request?.commandType;
      if (key !== (family === 'status' ? 'disable' : 'REBOOT'))
        return Response.json(
          family === 'status' ? reenablePreview : commandPreview,
          { status: 201 },
        );
      watchedPosts++;
      state.bodies.push(body);
      if (state.failFirst && watchedPosts === 1)
        return Response.json({ reason: 'unavailable' }, { status: 503 });
      if (watchedPosts === 2 && state.heldSecond)
        return state
          .heldSecond()
          .then((answer) => Response.json(answer, { status: 201 }));
      const answer =
        state.previews[Math.min(answerIndex, state.previews.length - 1)];
      answerIndex++;
      return Response.json(answer, { status: 201 });
    }
    if (path.includes('/targets')) {
      if (!path.startsWith(`${base}/`))
        return Response.json({}, { status: 404 });
      const id = path.slice(base.length + 1, path.indexOf('/targets'));
      return Response.json({
        targets: state.targetFor ? state.targetFor(id) : commandTargets,
        nextCursor: null,
      });
    }
    if (path.startsWith('/api/jobs/')) {
      state.jobReads.push(path);
      return Response.json(state.job(path.slice('/api/jobs/'.length)));
    }
    if (path.endsWith('/confirm')) {
      if (state.confirm) return state.confirm();
      return Response.json(family === 'status' ? statusReceipt : receipt, {
        status: 201,
      });
    }
    if (path.startsWith(`${base}/`)) {
      const id = path.slice(base.length + 1);
      const found =
        state.previews.find((item) => item.previewId === id) ??
        state.previews[0];
      return Response.json(found);
    }
    return Response.json({}, { status: 404 });
  };
}

/** Deliver one refresh event and wait for the resulting reads without rendering. */
async function deliverActionRefreshJob(
  sources: readonly FakeActionRefreshSource[],
  jobId: string,
  displayId: string,
): Promise<void> {
  for (const source of sources) {
    source.emit('job-changed', {
      type: 'job-changed',
      jobId,
      displayId,
      revision: 2,
      requestedBy: principal,
    });
  }
  for (let index = 0; index < 4; index++)
    await new Promise((resolve) => setTimeout(resolve));
}

it('replaces a stale command preview once when its refresh job completes', async () => {
  const state: ActionRefreshAnswers = {
    previews: [staleCommandPreview, freshCommandPreview],
    bodies: [],
    jobReads: [],
    job: () => actionRefreshJob('completed'),
    targetFor: (id) =>
      id === refreshedCommandPreviewId ? freshCommandTargets : commandTargets,
  };
  const ui = await setup({ request: actionRefreshAnswers(state) });
  const { element, button, settle, emitRefreshJob, refreshSources } = ui;
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Choose a device command',
  );
  expect(state.bodies).toHaveLength(1);
  button('Review Reboot')?.click();
  await settle();
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Review 6 Reboot commands',
  );
  expect(element.textContent).toContain(
    'Some observed statuses are more than 24 hours old',
  );
  expect(refreshSources).toHaveLength(1);

  await emitRefreshJob(actionRefreshJobId, actionRefreshDisplayId);
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Review 5 Reboot commands',
  );
  expect(element.querySelector('.stale')).toBeNull();
  expect(state.bodies).toHaveLength(2);
  expect(JSON.parse(JSON.stringify(state.bodies[1]))).toEqual(
    JSON.parse(JSON.stringify(state.bodies[0])),
  );
  expect(state.jobReads).toEqual([`/api/jobs/${actionRefreshDisplayId}`]);
});

it('stops following the replacement action preview refresh job (ruling 1)', async () => {
  const staleReplacement: DeviceActionPreview = {
    ...freshCommandPreview,
    stale: true,
    refreshJobId: actionSecondRefreshJobId,
  };
  const state: ActionRefreshAnswers = {
    previews: [staleCommandPreview, staleReplacement],
    bodies: [],
    jobReads: [],
    job: (displayId) =>
      displayId === actionSecondRefreshDisplayId
        ? actionRefreshJob('completed', {
            jobId: actionSecondRefreshJobId,
            displayId: actionSecondRefreshDisplayId,
          })
        : actionRefreshJob('completed'),
    targetFor: (id) =>
      id === refreshedCommandPreviewId ? freshCommandTargets : commandTargets,
  };
  const ui = await setup({ request: actionRefreshAnswers(state) });
  const { element, button, settle, emitRefreshJob, refreshSources } = ui;
  button('Review Reboot')?.click();
  await settle();
  await emitRefreshJob(actionRefreshJobId, actionRefreshDisplayId);
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Review 5 Reboot commands',
  );
  expect(element.querySelector('.stale')).not.toBeNull();
  expect(state.bodies).toHaveLength(2);
  expect(refreshSources).toHaveLength(1);

  await emitRefreshJob(actionSecondRefreshJobId, actionSecondRefreshDisplayId);
  expect(state.jobReads).toEqual([`/api/jobs/${actionRefreshDisplayId}`]);
  expect(state.bodies).toHaveLength(2);
  expect(refreshSources).toHaveLength(1);
});

it('keeps the confirm step when the refresh job completes after Continue (ruling 2)', async () => {
  const state: ActionRefreshAnswers = {
    previews: [staleCommandPreview, freshCommandPreview],
    bodies: [],
    jobReads: [],
    job: () => actionRefreshJob('completed'),
  };
  const ui = await setup({ request: actionRefreshAnswers(state) });
  const { element, button, settle, emitRefreshJob } = ui;
  button('Review Reboot')?.click();
  await settle();
  button('Continue to confirmation')?.click();
  await settle();
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Reboot 6 devices',
  );

  await emitRefreshJob(actionRefreshJobId, actionRefreshDisplayId);
  expect(state.jobReads).toHaveLength(1);
  expect(state.bodies).toHaveLength(1);
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Reboot 6 devices',
  );
});

it('opens no action subscription when the preview has no refresh job (ruling 5)', async () => {
  const ui = await setup();
  const { element, button, settle, refreshSources } = ui;
  button('Review Reboot')?.click();
  await settle();
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Review 6 Reboot commands',
  );
  expect(refreshSources).toHaveLength(0);
});

it('replaces a stale Disable status preview once when its refresh job completes', async () => {
  const state: ActionRefreshAnswers = {
    family: 'status',
    previews: [staleDisablePreview, freshDisablePreview],
    bodies: [],
    jobReads: [],
    job: () => actionRefreshJob('completed'),
    targetFor: (id) =>
      id === refreshedDisablePreviewId ? freshDisableTargets : commandTargets,
  };
  const ui = await setup({
    family: 'status',
    request: actionRefreshAnswers(state),
  });
  const { element, button, choose, settle, emitRefreshJob, refreshSources } =
    ui;
  await choose(0);
  button('Review Disable')?.click();
  await settle();
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Review 6 Disable status changes',
  );
  expect(element.textContent).toContain(
    '8 devices · 6 status changes · 2 excluded',
  );
  expect(element.textContent).toContain(
    'Some observed statuses are more than 24 hours old',
  );
  expect(state.bodies).toHaveLength(1);
  expect(refreshSources).toHaveLength(1);

  await emitRefreshJob(actionRefreshJobId, actionRefreshDisplayId);
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Review 5 Disable status changes',
  );
  expect(element.textContent).toContain(
    '8 devices · 5 status changes · 3 excluded',
  );
  expect(element.querySelector('.stale')).toBeNull();
  expect(state.bodies).toHaveLength(2);
  expect(JSON.parse(JSON.stringify(state.bodies[1]))).toEqual(
    JSON.parse(JSON.stringify(state.bodies[0])),
  );
  expect(state.jobReads).toEqual([`/api/jobs/${actionRefreshDisplayId}`]);
});

it('stops following the replacement Disable status preview refresh job (ruling 1)', async () => {
  const staleStatusReplacement: DeviceActionPreview = {
    ...freshDisablePreview,
    stale: true,
    refreshJobId: actionSecondRefreshJobId,
  };
  const state: ActionRefreshAnswers = {
    family: 'status',
    previews: [staleDisablePreview, staleStatusReplacement],
    bodies: [],
    jobReads: [],
    job: (displayId) =>
      displayId === actionSecondRefreshDisplayId
        ? actionRefreshJob('completed', {
            jobId: actionSecondRefreshJobId,
            displayId: actionSecondRefreshDisplayId,
          })
        : actionRefreshJob('completed'),
    targetFor: (id) =>
      id === refreshedDisablePreviewId ? freshDisableTargets : commandTargets,
  };
  const ui = await setup({
    family: 'status',
    request: actionRefreshAnswers(state),
  });
  const { element, button, choose, settle, emitRefreshJob, refreshSources } =
    ui;
  await choose(0);
  button('Review Disable')?.click();
  await settle();
  await emitRefreshJob(actionRefreshJobId, actionRefreshDisplayId);
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Review 5 Disable status changes',
  );
  expect(element.querySelector('.stale')).not.toBeNull();
  expect(state.bodies).toHaveLength(2);
  expect(refreshSources).toHaveLength(1);

  await emitRefreshJob(actionSecondRefreshJobId, actionSecondRefreshDisplayId);
  expect(state.jobReads).toEqual([`/api/jobs/${actionRefreshDisplayId}`]);
  expect(state.bodies).toHaveLength(2);
  expect(refreshSources).toHaveLength(1);
});

it('keeps the confirm step when the Disable status refresh job completes after Continue (ruling 2)', async () => {
  const state: ActionRefreshAnswers = {
    family: 'status',
    previews: [staleDisablePreview, freshDisablePreview],
    bodies: [],
    jobReads: [],
    job: () => actionRefreshJob('completed'),
    targetFor: (id) =>
      id === refreshedDisablePreviewId ? freshDisableTargets : commandTargets,
  };
  const ui = await setup({
    family: 'status',
    request: actionRefreshAnswers(state),
  });
  const { element, button, choose, settle, emitRefreshJob } = ui;
  await choose(0);
  button('Review Disable')?.click();
  await settle();
  button('Continue to confirmation')?.click();
  await settle();
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Disable 6 devices',
  );

  await emitRefreshJob(actionRefreshJobId, actionRefreshDisplayId);
  expect(state.jobReads).toHaveLength(1);
  expect(state.bodies).toHaveLength(1);
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Disable 6 devices',
  );
});

it('keeps the first Disable confirmation identity after the first confirm request (ruling 2)', async () => {
  let confirmations = 0;
  const state: ActionRefreshAnswers = {
    family: 'status',
    previews: [staleDisablePreview, freshDisablePreview],
    bodies: [],
    jobReads: [],
    job: () => actionRefreshJob('completed'),
    targetFor: (id) =>
      id === refreshedDisablePreviewId ? freshDisableTargets : commandTargets,
    confirm: () => {
      confirmations++;
      throw new TypeError('offline');
    },
  };
  const ui = await setup({
    family: 'status',
    request: actionRefreshAnswers(state),
  });
  const { element, button, choose, settle, emitRefreshJob } = ui;
  await choose(0);
  button('Review Disable')?.click();
  await settle();
  button('Continue to confirmation')?.click();
  await settle();
  button('Disable 6 devices')?.click();
  await settle();
  expect(confirmations).toBe(1);
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'The confirmation did not finish',
  );
  const key = `${ACTION_CONFIRMATION_PREFIX}${principal}.status.${disablePreviewId}`;
  const stored = JSON.parse(sessionStorage.getItem(key) ?? '{}') as {
    previewId?: string;
  };
  expect(stored.previewId).toBe(disablePreviewId);

  await emitRefreshJob(actionRefreshJobId, actionRefreshDisplayId);
  expect(state.bodies).toHaveLength(1);
  expect(state.jobReads).toHaveLength(0);
  expect(
    (
      JSON.parse(sessionStorage.getItem(key) ?? '{}') as {
        previewId?: string;
      }
    ).previewId,
  ).toBe(disablePreviewId);
});

it('follows a stale no-eligible command preview through the frozen review (ruling 1)', async () => {
  const state: ActionRefreshAnswers = {
    previews: [staleZeroCommandPreview, freshCommandPreview],
    bodies: [],
    jobReads: [],
    job: () => actionRefreshJob('completed'),
    targetFor: (id) =>
      id === refreshedCommandPreviewId
        ? freshCommandTargets
        : zeroCommandTargets,
  };
  const ui = await setup({ request: actionRefreshAnswers(state) });
  const { element, button, settle, emitRefreshJob, refreshSources } = ui;
  button('Review Reboot')?.click();
  await settle();
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Nothing to reboot',
  );
  expect(state.bodies).toHaveLength(1);
  expect(refreshSources).toHaveLength(1);
  expect(state.jobReads).toHaveLength(0);

  await emitRefreshJob(actionRefreshJobId, actionRefreshDisplayId);
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Review 5 Reboot commands',
  );
  expect(element.textContent).toContain('8 devices · 5 commands · 3 excluded');
  expect(element.querySelector('.stale')).toBeNull();
  expect(state.jobReads).toEqual([`/api/jobs/${actionRefreshDisplayId}`]);
  expect(state.bodies).toHaveLength(2);
  expect(JSON.parse(JSON.stringify(state.bodies[1]))).toEqual(
    JSON.parse(JSON.stringify(state.bodies[0])),
  );
  expect(refreshSources).toHaveLength(1);
});

it('follows a stale no-eligible command preview through the prepared review (ruling 1)', async () => {
  const state: ActionRefreshAnswers = {
    failFirst: true,
    previews: [staleZeroCommandPreview, freshCommandPreview],
    bodies: [],
    jobReads: [],
    job: () => actionRefreshJob('completed'),
    targetFor: (id) =>
      id === refreshedCommandPreviewId
        ? freshCommandTargets
        : zeroCommandTargets,
  };
  const ui = await setup({ request: actionRefreshAnswers(state) });
  const { element, button, settle, emitRefreshJob, refreshSources } = ui;
  button('Review Reboot')?.click();
  await settle();
  expect(state.bodies).toHaveLength(2);
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Nothing to reboot',
  );
  expect(refreshSources).toHaveLength(1);

  await emitRefreshJob(actionRefreshJobId, actionRefreshDisplayId);
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Review 5 Reboot commands',
  );
  expect(element.textContent).toContain('8 devices · 5 commands · 3 excluded');
  expect(element.querySelector('.stale')).toBeNull();
  expect(state.bodies).toHaveLength(3);
  expect(state.jobReads).toEqual([`/api/jobs/${actionRefreshDisplayId}`]);
  expect(refreshSources).toHaveLength(1);
});

it('stops following the action refresh job when the sheet is destroyed (ruling 2)', async () => {
  const state: ActionRefreshAnswers = {
    previews: [staleCommandPreview, freshCommandPreview],
    bodies: [],
    jobReads: [],
    job: () => actionRefreshJob('completed'),
    targetFor: (id) =>
      id === refreshedCommandPreviewId ? freshCommandTargets : commandTargets,
  };
  const ui = await setup({ request: actionRefreshAnswers(state) });
  const { element, button, settle, refreshSources, fixture } = ui;
  button('Review Reboot')?.click();
  await settle();
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Review 6 Reboot commands',
  );
  expect(refreshSources).toHaveLength(1);
  expect(state.bodies).toHaveLength(1);

  fixture.destroy();
  await deliverActionRefreshJob(
    refreshSources,
    actionRefreshJobId,
    actionRefreshDisplayId,
  );
  expect(state.jobReads).toHaveLength(0);
  expect(state.bodies).toHaveLength(1);
});

it('drops a held replacement action preview when the sheet is destroyed (ruling 2)', async () => {
  let release: (preview: DeviceActionPreview) => void = () => undefined;
  let freshTargetReads = 0;
  const state: ActionRefreshAnswers = {
    previews: [staleCommandPreview, freshCommandPreview],
    bodies: [],
    jobReads: [],
    job: () => actionRefreshJob('completed'),
    heldSecond: () =>
      new Promise<DeviceActionPreview>((resolve) => {
        release = resolve;
      }),
    targetFor: (id) => {
      if (id === refreshedCommandPreviewId) freshTargetReads++;
      return id === refreshedCommandPreviewId
        ? freshCommandTargets
        : commandTargets;
    },
  };
  const ui = await setup({ request: actionRefreshAnswers(state) });
  const { element, button, settle, refreshSources, fixture } = ui;
  button('Review Reboot')?.click();
  await settle();
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Review 6 Reboot commands',
  );

  await deliverActionRefreshJob(
    refreshSources,
    actionRefreshJobId,
    actionRefreshDisplayId,
  );
  expect(state.jobReads).toEqual([`/api/jobs/${actionRefreshDisplayId}`]);
  expect(state.bodies).toHaveLength(2);
  const component = fixture.componentInstance as unknown as {
    preview: () => DeviceActionPreview | null;
  };
  expect(component.preview()?.previewId).toBe(commandPreviewId);

  fixture.destroy();
  release(freshCommandPreview);
  for (let index = 0; index < 4; index++)
    await new Promise((resolve) => setTimeout(resolve));
  expect(component.preview()?.previewId).toBe(commandPreviewId);
  expect(freshTargetReads).toBe(0);
});

/**
 * Send one preparation under a limited access, answer it under the whole domain, and read the
 * count lines of the first step.
 */
async function linesAcrossAccessChange(
  ui: Awaited<ReturnType<typeof setup>>,
  preparation: ReturnType<typeof heldPreparations>,
  send: () => unknown,
): Promise<string[]> {
  const sent = preparationsOf(ui);
  await ui.restoreAccess(LIMITED);
  preparation.hold();
  await send();
  await ui.settle();
  expect(preparationsOf(ui)).toBe(sent + 1);
  await ui.restoreAccess(WHOLE_DOMAIN);
  preparation.release();
  await ui.settle();
  ui.button('Back to command')?.click();
  await ui.settle();
  return countLines(ui.element);
}

/** The answers of two Reboot previews, one after the other. */
const twoCommandPreviews = (...previews: DeviceActionPreview[]) =>
  heldPreparations(
    actionRefreshAnswers({
      previews,
      bodies: [],
      jobReads: [],
      job: () => actionRefreshJob('completed'),
    }),
  );

it('claims no status for a Deprovision reason when the access gets wider before the answer', async () => {
  const preparation = heldPreparations(
    standardRequest(reenablePreview, reenableTargets),
  );
  const ui = await setup({
    family: 'status',
    coverage: SIX_ACTION_COVERAGE,
    request: preparation.request,
  });
  await ui.choose(2);
  const [reason] = await openReasons(ui.element, ui.settle);
  // The API counted the first two options with the whole domain, so they keep their status.
  expect(
    await linesAcrossAccessChange(ui, preparation, () => reason.click()),
  ).toEqual([ACTIVE_LINE, DISABLED_LINE, actionLine(5)]);
});

it('claims no status for a changed selection when the access gets wider before the answer', async () => {
  const preparation = twoCommandPreviews(commandPreview, replacementPreview);
  const ui = await setup({ request: preparation.request });
  ui.spec.set({ ...selection(8), added: 7, excluded: 1 });
  expect(
    await linesAcrossAccessChange(ui, preparation, () =>
      ui.button('Review Reboot')?.click(),
    ),
  ).toEqual([actionLine(4)]);
});

it('claims no status for a refreshed preview when the access gets wider before the answer', async () => {
  const preparation = twoCommandPreviews(
    staleCommandPreview,
    freshCommandPreview,
  );
  const ui = await setup({ request: preparation.request });
  ui.button('Review Reboot')?.click();
  await ui.settle();
  expect(
    await linesAcrossAccessChange(ui, preparation, () =>
      ui.emitRefreshJob(actionRefreshJobId, actionRefreshDisplayId),
    ),
  ).toEqual([actionLine(5)]);
});

it('names the status of a refreshed preview that the API counted with the whole domain', async () => {
  const { request } = twoCommandPreviews(
    staleCommandPreview,
    freshCommandPreview,
  );
  const ui = await setup({ scoped: LIMITED, request });
  ui.button('Review Reboot')?.click();
  await ui.settle();
  await ui.restoreAccess(WHOLE_DOMAIN);
  await ui.emitRefreshJob(actionRefreshJobId, actionRefreshDisplayId);
  ui.button('Back to command')?.click();
  await ui.settle();
  expect(countLines(ui.element)).toEqual([
    '5 of 8 selected devices are active.',
  ]);
});

/** The built-in default time zone answer of GET api/customer/time-zone. */
function timeZoneAnswer() {
  return {
    timeZone: {
      customerId: DISTRICT_CUSTOMER,
      timeZone: 'America/New_York',
      isDefault: true,
      revision: 0,
      lastRequestId: null,
      savedAt: null,
    },
  };
}

/** The schedule answer that a scheduled confirm returns. */
function scheduleAnswer(
  body: JobScheduleBody,
  person: string,
  displayId = 'SCH-004',
): JobSchedule {
  const now = new Date();
  const next = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + 2,
    6,
    0,
    0,
  );
  return {
    scheduleId: '5f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
    frequency: body.frequency,
    weekdays: body.weekdays ?? null,
    weekInterval: body.weekInterval ?? null,
    monthEdge: body.monthEdge ?? null,
    monthWeekday: body.monthWeekday ?? null,
    monthWeekdayPosition: body.monthWeekdayPosition ?? null,
    runTime: body.runTime,
    timeZone: body.timeZone ?? 'America/New_York',
    startDate: body.startDate,
    endDate: body.endDate ?? null,
    enabled: true,
    pausedReason: null,
    lastSkip: null,
    createdAt: now.toISOString(),
    changedAt: now.toISOString(),
    nextRunAt: next.toISOString(),
    displayId,
    system: false,
    status: 'active',
    job: {
      displayId: 'CMD-001',
      action: 'reboot-devices',
      entityType: 'device',
      targetCount: 6,
    },
    createdBy: { id: person, displayName: 'Maya Chen' },
    changedBy: null,
    pausedBy: null,
    pausedAt: null,
    canManage: false,
    lastRun: null,
  };
}

/** The default schedule body relative to the test clock. */
function defaultScheduleBody(): JobScheduleBody {
  const tomorrow = new Date();
  tomorrow.setHours(12, 0, 0, 0);
  tomorrow.setDate(tomorrow.getDate() + 1);
  const pad = (value: number) => String(value).padStart(2, '0');
  const weekday = ((tomorrow.getDay() + 6) % 7) + 1;
  return {
    frequency: 'weekly',
    runTime: '06:00',
    timeZone: 'America/New_York',
    startDate: `${tomorrow.getFullYear()}-${pad(tomorrow.getMonth() + 1)}-${pad(tomorrow.getDate())}`,
    weekdays: [weekday],
    weekInterval: 1,
  };
}

it('shows When to run only for Reboot among the command flows', async () => {
  const { element, button, choose, settle } = await setup({
    actions: [...DEFAULT_ACTIONS, 'devices:wipe'],
  });

  await choose(1);
  button('Review Wipe user data')?.click();
  await settle();
  button('Continue to confirmation')?.click();
  await settle();
  expect(element.querySelector('app-when-to-run')).toBeNull();
  expect(element.textContent).not.toContain('When to run');

  button('Back to preview')?.click();
  await settle();
  button('Back to command')?.click();
  await settle();
  await choose(2);
  button('Review Powerwash')?.click();
  await settle();
  button('Continue to confirmation')?.click();
  await settle();
  expect(element.querySelector('app-when-to-run')).toBeNull();
  expect(element.textContent).not.toContain('When to run');

  button('Back to preview')?.click();
  await settle();
  button('Back to command')?.click();
  await settle();
  await choose(0);
  button('Review Reboot')?.click();
  await settle();
  button('Continue to confirmation')?.click();
  await settle();
  expect(element.querySelector('app-when-to-run')).not.toBeNull();
  expect(element.textContent).toContain('When to run');
  expect(element.textContent).toContain('Each run starts this job again.');
});

it('shows no When to run block in Change status', async () => {
  const { element, button, choose, settle } = await setup({
    family: 'status',
  });

  await choose(0);
  button('Review Disable')?.click();
  await settle();
  button('Continue to confirmation')?.click();
  await settle();

  expect(element.querySelector('app-when-to-run')).toBeNull();
  expect(element.textContent).not.toContain('When to run');
});

it('sends Run now with the built label and no schedule key', async () => {
  const { element, button, acknowledge, settle, request } = await setup();

  button('Review Reboot')?.click();
  await settle();
  button('Continue to confirmation')?.click();
  await settle();
  expect(element.querySelector('app-when-to-run')).not.toBeNull();
  expect(button('Send Reboot to 6 devices')?.disabled).toBe(true);
  await acknowledge();
  expect(button('Send Reboot to 6 devices')?.disabled).toBe(false);
  button('Send Reboot to 6 devices')?.click();
  await settle();

  const call = request.mock.calls.find(
    ([path]) =>
      path === `/api/devices/commands/previews/${commandPreviewId}/confirm`,
  );
  expect(call).toBeDefined();
  expect(call?.[1]).toEqual({
    manifestDigest: commandPreview.manifestDigest,
    acknowledged: true,
  });
  expect(call?.[1]).not.toHaveProperty('schedule');
});

it('creates a schedule from Reboot and shows the Schedule created receipt', async () => {
  const ordinary = standardRequest(reenablePreview, reenableTargets);
  let captured: JobScheduleBody | null = null;
  let answer: JobSchedule | null = null;
  const { element, button, radios, acknowledge, settle, request } = await setup(
    {
      request: (path, body) => {
        if (path === '/api/customer/time-zone')
          return Response.json(timeZoneAnswer());
        if (
          path === `/api/devices/commands/previews/${commandPreviewId}/confirm`
        ) {
          captured = (body as { schedule?: JobScheduleBody }).schedule ?? null;
          answer = captured ? scheduleAnswer(captured, principal) : null;
          return Response.json(
            { ...receipt, ...(answer ? { schedule: answer } : {}) },
            { status: 201 },
          );
        }
        return ordinary(path, body);
      },
    },
  );

  button('Review Reboot')?.click();
  await settle();
  button('Continue to confirmation')?.click();
  await settle();
  expect(radios()).toHaveLength(2);
  expect(element.textContent).toContain('When to run');
  expect(radios()[0].checked).toBe(true);

  radios()[1].click();
  await settle();
  expect(element.querySelector('app-schedule-form')).not.toBeNull();
  expect(button('Send Reboot to 6 devices')).toBeUndefined();
  expect(button('Create schedule')?.disabled).toBe(true);

  // G10: an empty weekday list blocks Create schedule and shows the field error.
  const days = [
    ...element.querySelectorAll<HTMLButtonElement>(
      'app-schedule-form .days .day',
    ),
  ];
  const chosen = days.find(
    (day) => day.getAttribute('aria-pressed') === 'true',
  );
  expect(chosen).toBeDefined();
  chosen?.click();
  await settle();
  expect(element.textContent).toContain('Select at least one weekday.');
  expect(button('Create schedule')?.disabled).toBe(true);
  chosen?.click();
  await settle();
  expect(element.querySelector('.field-error[role="alert"]')).toBeNull();

  // G8: the Reboot acknowledgment still gates Create schedule.
  expect(button('Create schedule')?.disabled).toBe(true);
  expect(element.textContent).toContain(
    'Each run checks these 6 devices and your permissions again before it starts.',
  );
  const note = element.querySelector('.run-note');
  const acknowledgment = element.querySelector('mat-checkbox');
  expect(note).not.toBeNull();
  expect(acknowledgment).not.toBeNull();
  expect(
    acknowledgment!.compareDocumentPosition(note!) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  await acknowledge();
  expect(button('Create schedule')?.disabled).toBe(false);

  chosen?.click();
  await settle();
  expect(element.textContent).toContain('Select at least one weekday.');
  expect(button('Create schedule')?.disabled).toBe(true);
  chosen?.click();
  await settle();
  expect(element.querySelector('.field-error[role="alert"]')).toBeNull();
  expect(button('Create schedule')?.disabled).toBe(false);

  button('Create schedule')?.click();
  await settle();

  expect(
    request.mock.calls.some(([path]) => path === '/api/customer/time-zone'),
  ).toBe(true);
  expect(captured).toEqual(defaultScheduleBody());
  expect(captured).not.toHaveProperty('endDate');
  expect(answer).not.toBeNull();
  expect(element.querySelector('h2')?.textContent?.trim()).toBe(
    'Schedule created',
  );
  expect(element.textContent).toContain(scheduleReceiptLine(answer!));
  expect(element.textContent).not.toContain('Your job is saved');
  expect(button('View schedule')).toBeDefined();
  expect(button('Done')).toBeDefined();
  const router = TestBed.inject(Router);
  const navigate = vi.spyOn(router, 'navigate').mockResolvedValue(true);
  button('View schedule')?.click();
  await settle();
  expect(navigate).toHaveBeenCalledWith(['/jobs/schedules', answer!.displayId]);
});

it('retains the schedule body and replays one identical scheduled confirm', async () => {
  const ordinary = standardRequest(reenablePreview, reenableTargets);
  let confirmations = 0;
  let answer: JobSchedule | null = null;
  const { fixture, element, button, radios, acknowledge, settle, request } =
    await setup({
      request: (path, body) => {
        if (path === '/api/customer/time-zone')
          return Response.json(timeZoneAnswer());
        if (path.endsWith('/confirm')) {
          confirmations++;
          if (confirmations === 1)
            return Promise.reject(new TypeError('The connection closed.'));
          const captured = (body as { schedule: JobScheduleBody }).schedule;
          answer = scheduleAnswer(captured, principal);
          return Response.json(
            { ...receipt, schedule: answer },
            { status: 201 },
          );
        }
        return ordinary(path, body);
      },
    });

  button('Review Reboot')?.click();
  await settle();
  button('Continue to confirmation')?.click();
  await settle();
  radios()[1].click();
  await settle();
  await acknowledge();
  button('Create schedule')?.click();
  await settle();
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'The confirmation did not finish',
  );
  const key = `${ACTION_CONFIRMATION_PREFIX}${principal}.command.${commandPreviewId}`;
  const stored = JSON.parse(sessionStorage.getItem(key) ?? '{}') as {
    schedule?: JobScheduleBody;
  };
  expect(stored.schedule).toEqual(defaultScheduleBody());
  const confirmed = () =>
    request.mock.calls.filter(([path]) => path.endsWith('/confirm'));
  expect(confirmed()).toHaveLength(1);
  const previewPosts = request.mock.calls.filter(
    ([path]) => path === '/api/devices/commands/previews',
  ).length;

  fixture.componentRef.setInput('open', false);
  fixture.detectChanges();
  fixture.componentRef.setInput('open', true);
  await settle();

  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Command job created',
  );
  expect(element.querySelector('h2')?.textContent?.trim()).toBe(
    'Schedule created',
  );
  expect(answer).not.toBeNull();
  expect(element.textContent).toContain(scheduleReceiptLine(answer!));
  expect(confirmed()).toHaveLength(2);
  const [first, second] = confirmed();
  expect(second?.[0]).toBe(first?.[0]);
  expect(second?.[1]).toEqual(first?.[1]);
  expect(second?.[1]).toHaveProperty('schedule');
  expect(
    request.mock.calls.filter(
      ([path]) => path === '/api/devices/commands/previews',
    ),
  ).toHaveLength(previewPosts);
});

const SIX_ACTION_COVERAGE = [
  'devices:read',
  'devices:bulk-actions',
  'devices:commands',
  'devices:wipe',
  'devices:status',
  'devices:deprovision',
] as const;

for (const { name, coverageAction, family, index } of [
  {
    name: 'reboot',
    coverageAction: 'devices:commands',
    family: 'command',
    index: 0,
  },
  {
    name: 'wipe-users',
    coverageAction: 'devices:wipe',
    family: 'command',
    index: 1,
  },
  {
    name: 'powerwash',
    coverageAction: 'devices:wipe',
    family: 'command',
    index: 2,
  },
  {
    name: 'disable',
    coverageAction: 'devices:status',
    family: 'status',
    index: 0,
  },
  {
    name: 'reenable',
    coverageAction: 'devices:status',
    family: 'status',
    index: 1,
  },
  {
    name: 'deprovision',
    coverageAction: 'devices:deprovision',
    family: 'status',
    index: 2,
  },
] as const) {
  it(`enables ${name} with its coverage and no grant (S2-F1)`, async () => {
    const { radios } = await setup({
      family,
      coverage: SIX_ACTION_COVERAGE,
    });
    expect(radios()[index].disabled).toBe(false);
  });

  it(`disables ${name} without its ${coverageAction} coverage (S2-F1)`, async () => {
    const { radios } = await setup({
      family,
      coverage: SIX_ACTION_COVERAGE.filter((entry) => entry !== coverageAction),
    });
    expect(radios()[index].disabled).toBe(true);
  });
}

it('reads the preview selected and excluded counts on the no-eligible card when rows omit devices outside access (M2)', async () => {
  const { element, button, choose, settle, rows } = await setup({
    family: 'status',
    reenable: { ...reenableNone, selected: 5, excluded: 5 },
    reenableTargets: [],
  });
  await choose(1);
  button('Review Re-enable')?.click();
  await settle();
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Nothing to re-enable',
  );
  expect(element.textContent).toContain('5 selected devices · No job created');
  expect(element.textContent).toContain(
    '5 selected devices cannot take this action.',
  );
  expect(element.textContent).toContain(
    'Eligible: 0 · 5 excluded. No job will be created.',
  );
  expect(element.textContent).not.toContain('Already active');
  expect(rows()).toHaveLength(0);
});

it('shows scope-changed at the confirm and prepares a new preview from Change action (S2-F1)', async () => {
  const ordinary = standardRequest(reenablePreview, reenableTargets);
  let previewOpens = 0;
  let confirmations = 0;
  const { element, button, acknowledge, settle } = await setup({
    request: (path, body) => {
      if (path === '/api/devices/commands/previews') previewOpens++;
      if (path.endsWith('/confirm')) {
        confirmations++;
        return confirmations === 1
          ? Response.json({ reason: 'scope-changed' }, { status: 409 })
          : Response.json(receipt, { status: 201 });
      }
      return ordinary(path, body);
    },
  });
  button('Review Reboot')?.click();
  await settle();
  button('Continue to confirmation')?.click();
  await settle();
  await acknowledge();
  button('Send Reboot to 6 devices')?.click();
  await settle();
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Your access changed',
  );
  expect(element.textContent).toContain(
    'Your access changed after this preview was prepared. Prepare a new preview.',
  );
  expect(button('Back to devices')).toBeDefined();
  expect(button('Change action')).toBeDefined();
  const opensBefore = previewOpens;
  button('Change action')?.click();
  await settle();
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Choose a device command',
  );
  button('Review Reboot')?.click();
  await settle();
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Review 6 Reboot commands',
  );
  expect(previewOpens).toBeGreaterThan(opensBefore);
});

it('drops the dead preview when Review answers 409 scope-changed and prepares a new one (S2-F1)', async () => {
  const ordinary = standardRequest(reenablePreview, reenableTargets);
  let previewOpens = 0;
  let deadReads = 0;
  const { element, button, settle } = await setup({
    request: (path, body) => {
      if (path === '/api/devices/commands/previews') previewOpens++;
      if (
        path === `/api/devices/commands/previews/${commandPreviewId}` &&
        deadReads++ === 0
      )
        return Response.json({ reason: 'scope-changed' }, { status: 409 });
      return ordinary(path, body);
    },
  });
  button('Review Reboot')?.click();
  await settle();
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Your access changed',
  );
  expect(element.textContent).toContain(
    'Your access changed after this preview was prepared. Prepare a new preview.',
  );
  expect(button('Back to devices')).toBeDefined();
  expect(button('Change action')).toBeDefined();
  const opensBefore = previewOpens;
  button('Change action')?.click();
  await settle();
  button('Review Reboot')?.click();
  await settle();
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Review 6 Reboot commands',
  );
  expect(deadReads).toBe(1);
  expect(previewOpens).toBeGreaterThan(opensBefore);
});
