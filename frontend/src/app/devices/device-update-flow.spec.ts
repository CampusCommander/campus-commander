import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import type {
  DeviceUpdatePreview,
  DeviceUpdateSelectionChange,
  DeviceUpdateTarget,
} from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import { ConnectionStore } from '../google-connection/connection.store';
import { DevicesStore } from './devices.store';
import { DeviceUpdateDraftStore } from './device-update-draft.store';
import {
  changeSentence,
  changeSentences,
  confirmationHeading,
  confirmationMayExist,
  confirmationMetaLine,
  duplicateTagNotes,
  exclusionReasonText,
  previewCountLine,
  sentenceText,
  targetGroups,
  unchangedSentence,
  DeviceUpdateFlow,
  flowAnswer,
  flowProblem,
} from './device-update-flow';

const preview = (
  fields: Partial<DeviceUpdatePreview>,
): DeviceUpdatePreview => ({
  previewId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  displayId: 'PV-006',
  changes: [
    { field: 'annotatedLocation', mode: 'replace', value: 'North lab' },
  ],
  fieldChanges: 6,
  selected: 6,
  eligible: 6,
  unchanged: 0,
  excluded: 0,
  conflicts: 0,
  oldestObservedAt: null,
  stale: false,
  refreshJobId: null,
  preparedAt: '2026-10-19T12:00:00.000Z',
  expiresAt: '2026-10-19T12:15:00.000Z',
  manifestDigest: 'a'.repeat(64),
  ...fields,
});

it('counts the eligible device-field rows, not the eligible devices', () => {
  expect(
    previewCountLine(
      preview({
        changes: [
          { field: 'annotatedUser', mode: 'replace', value: 'New user' },
          { field: 'notes', mode: 'replace', value: 'Room 12' },
        ],
        fieldChanges: 11,
        unchanged: 1,
        excluded: 2,
      }),
    ),
  ).toBe('6 devices · 11 field changes · 2 excluded');
});

it('counts the frozen rows of an edit list, including a conflict row', () => {
  const target: DeviceUpdateTarget = {
    deviceId: 'd0',
    serialNumber: 'S1',
    field: 'annotatedAssetId',
    observedValue: 'B',
    baselineValue: 'A',
    approvedValue: 'B',
    duplicateSerialNumber: null,
    duplicateOutsideAccess: false,
    disposition: 'conflict',
    exclusionReason: null,
  };
  expect(
    previewCountLine(
      preview({ changes: null, fieldChanges: 0, conflicts: 1, selected: 1 }),
      [target],
    ),
  ).toBe('1 device · 1 field change · 0 excluded · 1 conflict');
});

it('keeps one field change singular', () => {
  expect(previewCountLine(preview({ fieldChanges: 1 }))).toBe(
    '6 devices · 1 field change · 0 excluded',
  );
});

it('counts the changed fields and the eligible devices in the heading', () => {
  expect(
    confirmationHeading(
      preview({
        changes: [
          { field: 'annotatedLocation', mode: 'replace', value: 'North lab' },
          {
            field: 'annotatedUser',
            mode: 'replace',
            value: 'maya@example.org',
          },
          { field: 'notes', mode: 'clear' },
        ],
        eligible: 5,
      }),
    ),
  ).toBe('Update 3 fields on 5 devices');
  expect(
    confirmationHeading(
      preview({
        changes: [{ field: 'notes', mode: 'clear' }],
        eligible: 1,
      }),
    ),
  ).toBe('Update 1 field on 1 device');
});

it('counts the distinct fields of an edit list', () => {
  // An edit list answers null changes, because each of its rows carries its own request. Its
  // heading counts the distinct fields across devices (mockup state 11: 5 rows, 4 fields).
  const rows = targetRows([
    { field: 'annotatedAssetId', devices: 2, approvedValue: 'CB415508' },
    { field: 'orgUnitPath', devices: 1, approvedValue: '/Cart' },
    { field: 'annotatedLocation', devices: 1, approvedValue: 'Library' },
    { field: 'notes', devices: 1, approvedValue: 'Hinge repaired' },
  ]);
  const editList = preview({ changes: null, fieldChanges: 5, eligible: 5 });
  expect(confirmationHeading(editList, rows)).toBe(
    'Update 4 fields on 5 devices',
  );
  expect(confirmationHeading(editList)).toBe('Update 5 fields on 5 devices');
  expect(changeSentences(editList, [])).toEqual([]);
  // Every field that the rows leave alone keeps its value.
  expect(unchangedSentence(editList, rows)).toBe(
    'Annotated user remains unchanged.',
  );
  expect(unchangedSentence(editList)).toBe(
    'Annotated location, asset tag, annotated user, notes, and organization unit remain unchanged.',
  );
});

it('maps an unknown 503 to the generic preview problem (ruling 7)', () => {
  expect(flowAnswer(503, { reason: 'unavailable' })).toBeNull();
  const problem = flowProblem('preview-unavailable', {});
  expect(problem.title).toBe('The preview is unavailable');
  expect(problem.heading).toBe('Campus Commander could not read the preview');
});

it('requests a replacement preview with the same changes (ruling 1)', async () => {
  const tabId = '6f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10';
  const changes: DeviceUpdateSelectionChange[] = [
    { field: 'annotatedLocation', mode: 'replace', value: 'North lab' },
  ];
  const request = vi.fn(async () =>
    Response.json(preview({}), { status: 201 }),
  );
  TestBed.configureTestingModule({
    providers: [
      { provide: AuthStore, useValue: { request } },
      { provide: ConnectionStore, useValue: { readable: signal(false) } },
      { provide: DevicesStore, useValue: { selectionTab: tabId } },
      {
        provide: DeviceUpdateDraftStore,
        useValue: { changes: signal(changes) },
      },
    ],
  });
  const flow = TestBed.inject(DeviceUpdateFlow);
  await expect(flow.prepareFromDraft(changes)).resolves.toEqual({
    ok: true,
    value: preview({}),
  });
  expect(request).toHaveBeenCalledWith(
    '/api/devices/updates/previews',
    expect.objectContaining({ tabId, changes }),
  );
  // The default keeps the draft changes so the expired page still prepares a new preview.
  await flow.prepareFromDraft();
  expect(request).toHaveBeenLastCalledWith(
    '/api/devices/updates/previews',
    expect.objectContaining({ changes }),
  );
  TestBed.resetTestingModule();
});

/**
 * Frozen target rows for the confirmation tests. Each entry lists its rows per device in
 * contract order, one row per device and field.
 */
function targetRows(
  fields: readonly {
    field: DeviceUpdateTarget['field'];
    devices: number;
    disposition?: 'eligible' | 'unchanged' | 'excluded';
    exclusionReason?: string | null;
    approvedValue?: string | null;
  }[],
): DeviceUpdateTarget[] {
  return fields.flatMap(
    ({
      field,
      devices,
      disposition = 'eligible',
      exclusionReason = null,
      approvedValue = null,
    }) =>
      Array.from({ length: devices }, (_, index) => ({
        deviceId: `device-${field}-${index + 1}`,
        serialNumber: `S-${field}-${index + 1}`,
        field,
        observedValue: null,
        baselineValue: null,
        approvedValue: disposition === 'excluded' ? null : approvedValue,
        duplicateSerialNumber: null,
        duplicateOutsideAccess: false,
        disposition,
        exclusionReason,
      })),
  );
}

/** Five eligible rows per changed field, the control case. */
const allEligible = targetRows([
  { field: 'annotatedLocation', devices: 5, approvedValue: 'North lab' },
  {
    field: 'annotatedUser',
    devices: 5,
    approvedValue: 'maya.chen@example.org',
  },
  { field: 'notes', devices: 5 },
]);

it('writes one confirmation sentence per changed field', () => {
  expect(
    changeSentences(
      preview({
        changes: [
          { field: 'annotatedLocation', mode: 'replace', value: 'North lab' },
          {
            field: 'annotatedUser',
            mode: 'replace',
            value: 'maya.chen@example.org',
          },
          { field: 'notes', mode: 'clear' },
        ],
        eligible: 5,
      }),
      allEligible,
    ).map(sentenceText),
  ).toEqual([
    'Set the annotated location to North lab on 5 devices.',
    'Set the annotated user to maya.chen@example.org on 5 devices.',
    'Clear the notes on 5 devices.',
  ]);
});

it('counts each field from its own eligible frozen rows', () => {
  // Five eligible devices change the location. One of them already holds the requested
  // notes, so the notes sentence names four devices, not the five eligible devices.
  const mixed = targetRows([
    { field: 'annotatedLocation', devices: 5, approvedValue: 'North lab' },
    { field: 'notes', devices: 4, approvedValue: 'Cart 7 loaner pool' },
    {
      field: 'notes',
      devices: 1,
      disposition: 'unchanged',
      approvedValue: 'Cart 7 loaner pool',
    },
    {
      field: 'notes',
      devices: 1,
      disposition: 'excluded',
      exclusionReason: 'removed',
    },
  ]);
  expect(
    changeSentences(
      preview({
        changes: [
          { field: 'annotatedLocation', mode: 'replace', value: 'North lab' },
          { field: 'notes', mode: 'replace', value: 'Cart 7 loaner pool' },
        ],
        selected: 6,
        eligible: 5,
        unchanged: 0,
        excluded: 1,
        fieldChanges: 9,
      }),
      mixed,
    ).map(sentenceText),
  ).toEqual([
    'Set the annotated location to North lab on 5 devices.',
    'Set the notes to Cart 7 loaner pool on 4 devices.',
  ]);
});

it('counts a clear from its own eligible frozen rows and keeps singular counts', () => {
  const targets = targetRows([
    { field: 'annotatedLocation', devices: 1 },
    { field: 'notes', devices: 2 },
    { field: 'notes', devices: 3, disposition: 'unchanged' },
  ]);
  expect(
    changeSentences(
      preview({
        changes: [
          { field: 'annotatedLocation', mode: 'clear' },
          { field: 'notes', mode: 'clear' },
        ],
        selected: 6,
        eligible: 3,
        unchanged: 3,
        excluded: 0,
        fieldChanges: 3,
      }),
      targets,
    ).map(sentenceText),
  ).toEqual([
    'Clear the annotated location on 1 device.',
    'Clear the notes on 2 devices.',
  ]);
});

it('names the fields that keep their value', () => {
  expect(
    unchangedSentence(
      preview({ changes: [{ field: 'notes', mode: 'clear' }] }),
    ),
  ).toBe(
    'Annotated location, annotated user, and organization unit remain unchanged.',
  );
  expect(
    unchangedSentence(
      preview({
        changes: [
          { field: 'notes', mode: 'clear' },
          { field: 'annotatedUser', mode: 'clear' },
        ],
      }),
    ),
  ).toBe('Annotated location and organization unit remain unchanged.');
  expect(
    unchangedSentence(
      preview({
        changes: [
          { field: 'annotatedLocation', mode: 'clear' },
          { field: 'annotatedUser', mode: 'clear' },
          { field: 'notes', mode: 'clear' },
        ],
      }),
    ),
  ).toBe('Organization unit remains unchanged.');
  expect(
    unchangedSentence(
      preview({
        changes: [
          { field: 'annotatedLocation', mode: 'clear' },
          { field: 'annotatedUser', mode: 'clear' },
          { field: 'notes', mode: 'clear' },
          {
            field: 'orgUnitPath',
            mode: 'move',
            value: '/Chrome Devices/Cart Devices',
          },
        ],
      }),
    ),
  ).toBe('');
});

it('names the move destination and its policy note', () => {
  const sentence = changeSentence(
    {
      field: 'orgUnitPath',
      mode: 'move',
      value: '/Chrome Devices/Cart Devices',
    },
    5,
  );
  // The path is its own part, so the cell can break after each slash (design note 17).
  expect(sentence).toEqual({
    before: 'Move 5 devices into ',
    path: '/Chrome Devices/Cart Devices',
    after: '. Destination policies apply.',
  });
  expect(sentenceText(sentence)).toBe(
    'Move 5 devices into /Chrome Devices/Cart Devices. Destination policies apply.',
  );
  expect(
    sentenceText(
      changeSentence(
        { field: 'orgUnitPath', mode: 'move', value: '/School A' },
        1,
      ),
    ),
  ).toBe('Move 1 device into /School A. Destination policies apply.');
});

it('counts the field changes of the frozen preview in the confirmation meta line', () => {
  expect(
    confirmationMetaLine(
      preview({ selected: 6, eligible: 5, fieldChanges: 15 }),
    ),
  ).toBe('Preview PV-006 · 6 devices · 15 field changes');
});

it('groups the frozen targets by device, with the exclusion reason once', () => {
  const groups = targetGroups([
    {
      deviceId: 'device-1',
      serialNumber: '01P0T1V',
      field: 'annotatedLocation',
      observedValue: 'Science wing',
      baselineValue: 'Science wing',
      approvedValue: 'North lab',
      duplicateSerialNumber: null,
      duplicateOutsideAccess: false,
      disposition: 'eligible',
      exclusionReason: null,
    },
    {
      deviceId: 'device-1',
      serialNumber: '01P0T1V',
      field: 'notes',
      observedValue: null,
      baselineValue: null,
      approvedValue: 'Cart 7 loaner pool',
      duplicateSerialNumber: null,
      duplicateOutsideAccess: false,
      disposition: 'eligible',
      exclusionReason: null,
    },
    {
      deviceId: 'device-2',
      serialNumber: '02A1MB6',
      field: 'annotatedLocation',
      observedValue: null,
      baselineValue: null,
      approvedValue: null,
      duplicateSerialNumber: null,
      duplicateOutsideAccess: false,
      disposition: 'excluded',
      exclusionReason: 'removed',
    },
    {
      deviceId: 'device-2',
      serialNumber: '02A1MB6',
      field: 'notes',
      observedValue: null,
      baselineValue: null,
      approvedValue: null,
      duplicateSerialNumber: null,
      duplicateOutsideAccess: false,
      disposition: 'excluded',
      exclusionReason: 'removed',
    },
  ]);
  expect(groups.map((group) => group.serialNumber)).toEqual([
    '01P0T1V',
    '02A1MB6',
  ]);
  expect(groups[0].rows.map((row) => row.field)).toEqual([
    'annotatedLocation',
    'notes',
  ]);
  expect(groups[0].excluded).toBeNull();
  expect(groups[1].excluded).toBe('Excluded · Removed from inventory');
  expect(groups[1].rows).toHaveLength(2);
});

it('maps outside-write-scope to the approved exclusion text and group line (S2-F1)', () => {
  expect(exclusionReasonText('outside-write-scope')).toBe(
    'Outside your access',
  );
  const groups = targetGroups([
    {
      deviceId: 'device-9',
      serialNumber: 'SCOPE1',
      field: 'annotatedLocation',
      observedValue: 'Old',
      baselineValue: 'Old',
      approvedValue: 'New',
      duplicateSerialNumber: null,
      duplicateOutsideAccess: false,
      disposition: 'excluded',
      exclusionReason: 'outside-write-scope',
    },
  ]);
  expect(groups[0].excluded).toBe('Excluded · Outside your access');
});

it('maps scope-changed and destination-outside-scope answers and their problem cards (S2-F1)', () => {
  expect(flowAnswer(409, { reason: 'scope-changed' })).toBe('scope-changed');
  expect(
    flowAnswer(400, {
      reason: 'destination-outside-scope',
      orgUnitPath: '/Jones Middle',
    }),
  ).toBe('destination-outside-scope');
  // A repeated confirm can answer scope-changed after the first request created a job.
  expect(confirmationMayExist('scope-changed')).toBe(true);

  const scope = flowProblem('scope-changed', {});
  expect(scope.title).toBe('Your access changed');
  expect(scope.heading).toBe('Prepare a new preview before confirming');
  expect(scope.paragraphs[0]).toBe(
    'Your access changed after this preview was prepared. Prepare a new preview.',
  );
  // It has the actions of preview-changed.
  expect(scope.actions.map((action) => action.label)).toEqual(
    flowProblem('preview-changed', {}).actions.map((action) => action.label),
  );

  const destination = flowProblem('destination-outside-scope', {
    orgUnitPath: '/Jones Middle',
  });
  expect(destination.title).toBe('The preview is unavailable');
  expect(destination.heading).toBe('Choose organization unit');
  expect(destination.paragraphs).toEqual([
    'You cannot move devices to /Jones Middle. Choose an organization unit in your access.',
  ]);
  expect(destination.actions.map((action) => action.label)).toEqual([
    'Back to devices',
  ]);
});

it('shows text 1 for a duplicate asset tag outside the access (S2-F1)', () => {
  expect(
    duplicateTagNotes([
      {
        deviceId: 'device-3',
        serialNumber: 'C0A1-0003',
        field: 'annotatedAssetId',
        observedValue: 'OLD',
        baselineValue: 'OLD',
        approvedValue: 'NEW',
        duplicateSerialNumber: null,
        duplicateOutsideAccess: true,
        disposition: 'eligible',
        exclusionReason: null,
      },
    ]),
  ).toEqual(['C0A1-0003 · A device outside your access already holds NEW']);
});
