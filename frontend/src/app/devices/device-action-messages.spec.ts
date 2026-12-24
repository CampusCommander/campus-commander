import type {
  DeviceActionPreview,
  DeviceActionTarget,
} from '@campus/application-contracts';
import { flowAnswer } from './device-update-flow';
import {
  ACTION_FROZEN_TARGETS,
  CHANGE_STATUS_PERMISSION_MESSAGE,
  DEPROVISION_PERMISSION_NOTE,
  FAMILY_COPY,
  REBOOT_PERMISSION_NOTE,
  SEND_COMMAND_PERMISSION_MESSAGE,
  WIPE_PERMISSION_NOTE,
  acknowledgementLabel,
  actionConsequence,
  actionProblem,
  confirmationButton,
  confirmationHeading,
  confirmationMetaLine,
  confirmationParagraphs,
  confirmationTitle,
  deprovisionReasonLine,
  deviceActionNote,
  exclusionReasonText,
  noEligibleHeading,
  noEligibleParagraphs,
  noEligibleTitle,
  notSentText,
  observedStatusText,
  offlineNote,
  optionPermissionNote,
  phraseError,
  phraseLabel,
  receiptActionLine,
  reviewCountLine,
  reviewTitle,
  targetCommandText,
  targetNote,
  targetSummaryText,
  targetColumnLabel,
  targetsCaption,
  targetsLabel,
  typedPhrase,
} from './device-action-messages';
import { deviceCountText } from './device-update-messages';

const preview: DeviceActionPreview = {
  previewId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  displayId: 'PV-002',
  action: 'reboot',
  commandType: 'REBOOT',
  statusAction: null,
  deprovisionReason: null,
  selected: 8,
  eligible: 6,
  excluded: 2,
  oldestObservedAt: '2026-10-20T10:00:00.000Z',
  stale: false,
  refreshJobId: null,
  preparedAt: '2026-10-20T19:02:00.000Z',
  expiresAt: '2026-10-20T19:17:00.000Z',
  manifestDigest: 'a'.repeat(64),
};

const excluded = (
  index: number,
  observedStatus: string,
  exclusionReason: string,
): DeviceActionTarget => ({
  deviceId: `device-${index}`,
  serialNumber: `C0A1-000${index}`,
  orgUnitPath: '/School A',
  observedStatus,
  observedAt: '2026-10-20T18:50:00.000Z',
  disposition: 'excluded',
  exclusionReason,
});

it('words the target summary in the mockup form and keeps the verb with the count', () => {
  expect(targetSummaryText('reboot', 6, 8)).toBe(
    '6 of 8 selected devices are active.',
  );
  expect(targetSummaryText('disable', 6, 8)).toBe(
    '6 of 8 selected devices are active.',
  );
  expect(targetSummaryText('reenable', 1, 8)).toBe(
    '1 of 8 selected devices is disabled.',
  );
  expect(targetSummaryText('reenable', 0, 8)).toBe(
    '0 of 8 selected devices are disabled.',
  );
  expect(targetSummaryText('reboot', 1, 1)).toBe(
    '1 of 1 selected device is active.',
  );
});

it.each([
  ['reboot', 'active'],
  ['wipe-users', 'active'],
  ['powerwash', 'active'],
  ['disable', 'active'],
  ['reenable', 'disabled'],
  ['deprovision', 'active or disabled'],
] as const)(
  'claims no status in the %s summary when an excluded device can be outside the access',
  (action, status) => {
    // Every device is inside the access, so the status explains each exclusion.
    expect(targetSummaryText(action, 2, 3, false)).toBe(
      `2 of 3 selected devices are ${status}.`,
    );
    expect(targetSummaryText(action, 1, 1, false)).toBe(
      `1 of 1 selected device is ${status}.`,
    );
    // The access leaves out some devices, and the preview does not name the cause.
    expect(targetSummaryText(action, 2, 3, true)).toBe(
      '2 of 3 selected devices can take this action.',
    );
    expect(targetSummaryText(action, 1, 2, true)).toBe(
      '1 of 2 selected devices can take this action.',
    );
    expect(targetSummaryText(action, 0, 1, true)).toBe(
      '0 of 1 selected device can take this action.',
    );
    // No device is excluded, so no device is outside the access.
    expect(targetSummaryText(action, 3, 3, true)).toBe(
      `3 of 3 selected devices are ${status}.`,
    );
    expect(targetSummaryText(action, 1, 1, true)).toBe(
      `1 of 1 selected device is ${status}.`,
    );
  },
);

it('titles each step in the approved form', () => {
  expect(reviewTitle('reboot', 6)).toBe('Review 6 Reboot commands');
  expect(reviewTitle('disable', 1)).toBe('Review 1 Disable status change');
  expect(confirmationTitle('reboot', 6)).toBe('Reboot 6 devices');
  expect(confirmationTitle('disable', 6)).toBe('Disable 6 devices');
  expect(confirmationTitle('reenable', 1)).toBe('Re-enable 1 device');
  expect(reviewCountLine('reboot', preview)).toBe(
    '8 devices · 6 commands · 2 excluded',
  );
  expect(reviewCountLine('disable', preview)).toBe(
    '8 devices · 6 status changes · 2 excluded',
  );
  expect(confirmationMetaLine('reboot', preview)).toBe(
    'Preview PV-002 · 8 devices · 6 commands',
  );
  expect(deviceCountText(1)).toBe('1 device');
});

it('keeps the approved confirmation copy of each action', () => {
  expect(confirmationHeading('reboot', 6)).toBe(
    'Reboot interrupts active sessions',
  );
  expect(confirmationHeading('disable', 6)).toBe(
    'Block user access on 6 devices',
  );
  expect(confirmationParagraphs('reboot', 6, 2)).toContain(
    'Google accepting the request does not confirm execution. Track each device in the job.',
  );
  expect(confirmationParagraphs('disable', 6, 2)).toContain(
    '6 eligible · 2 excluded · Exact targets are recorded with the job.',
  );
  expect(confirmationButton('reboot', 6)).toBe('Send Reboot to 6 devices');
  expect(confirmationButton('disable', 6)).toBe('Disable 6 devices');
  expect(acknowledgementLabel('reboot')).toBe(
    'I understand that restarting these devices interrupts users.',
  );
  expect(acknowledgementLabel('disable')).toBeNull();
  expect(acknowledgementLabel('reenable')).toBeNull();
});

it('names the command and status columns of the review table', () => {
  expect(targetColumnLabel('reboot')).toBe('Command');
  expect(targetColumnLabel('disable')).toBe('Status change');
  expect(notSentText('reboot')).toBe('Not sent');
  expect(notSentText('reenable')).toBe('Not changed');
  expect(targetsLabel('reboot')).toBe('Reboot targets');
  expect(targetsCaption('reenable')).toBe('Frozen Re-enable targets');
  expect(ACTION_FROZEN_TARGETS).toBe(
    'Targets are frozen. New matching devices will not join this job.',
  );
});

it('writes every exclusion reason in the step 4 frame form', () => {
  expect(exclusionReasonText('device-disabled')).toBe('Device is disabled');
  expect(exclusionReasonText('device-deprovisioned')).toBe(
    'Device is deprovisioned',
  );
  expect(exclusionReasonText('device-active')).toBe('Device is active');
  expect(exclusionReasonText('status-unknown')).toBe(
    'Device status is unknown',
  );
  expect(exclusionReasonText('removed')).toBe('Removed from inventory');
  expect(exclusionReasonText('invalid-device-id')).toBe(
    'Device ID cannot be written',
  );
  expect(exclusionReasonText('outside-write-scope')).toBe(
    'Outside your access',
  );
  const target = excluded(7, 'DISABLED', 'device-disabled');
  expect(targetNote(target)).toBe('Excluded · Device is disabled');
  expect(targetCommandText('reboot', target)).toBe('Not sent');
  expect(targetCommandText('reenable', target)).toBe('Not changed');
});

it('shows Google status values in the record words', () => {
  expect(observedStatusText('ACTIVE')).toBe('Active');
  expect(observedStatusText('DISABLED')).toBe('Disabled');
  expect(observedStatusText('DEPROVISIONED')).toBe('Deprovisioned');
  expect(observedStatusText('RETIRED')).toBe('RETIRED');
  expect(observedStatusText(null)).toBe('No status');
});

it('counts the receipt with the action name of the command', () => {
  const job = {
    scope: { kind: 'devices' as const, deviceCount: 6 },
    progress: { total: 6 },
    status: 'running' as const,
  };
  expect(
    receiptActionLine(
      'reboot',
      job as unknown as Parameters<typeof receiptActionLine>[1],
    ),
  ).toBe('6 devices · 6 Reboot commands. Google changes have not completed.');
  expect(
    receiptActionLine(
      'disable',
      job as unknown as Parameters<typeof receiptActionLine>[1],
    ),
  ).toBe('6 devices · 6 status changes. Google changes have not completed.');
});

it('states the no-eligible case without claiming a job', () => {
  const active = [
    excluded(1, 'ACTIVE', 'device-active'),
    excluded(2, 'ACTIVE', 'device-active'),
    excluded(3, 'ACTIVE', 'device-active'),
  ];
  expect(noEligibleTitle('reenable')).toBe('Nothing to re-enable');
  expect(noEligibleHeading('reenable')).toBe('No devices can be re-enabled');
  expect(noEligibleParagraphs('reenable', active)).toEqual([
    'All 3 devices are already active.',
    'Eligible: 0 · Already active: 3. No job will be created.',
    'Select disabled devices to re-enable access.',
  ]);
  const mixed = [
    excluded(1, 'ACTIVE', 'device-active'),
    excluded(2, 'DEPROVISIONED', 'device-deprovisioned'),
  ];
  expect(noEligibleParagraphs('reenable', mixed)).toEqual([
    '2 selected devices cannot take this action.',
    'Eligible: 0 · 2 excluded. No job will be created.',
    'Select disabled devices to re-enable access.',
  ]);
  expect(noEligibleParagraphs('reboot', active)).toEqual([
    '3 selected devices cannot take this action.',
    'Eligible: 0 · Already active: 3. No job will be created.',
    'Select active devices to reboot them.',
  ]);
});

it('names the already-active line with the count beside its noun', () => {
  expect(
    noEligibleParagraphs('reenable', [
      excluded(1, 'ACTIVE', 'device-active'),
    ])[0],
  ).toBe('1 selected device is already active.');
  // Two or more keep the sentence and the noun that the card shows today.
  expect(
    noEligibleParagraphs('reenable', [
      excluded(1, 'ACTIVE', 'device-active'),
      excluded(2, 'ACTIVE', 'device-active'),
    ])[0],
  ).toBe('All 2 devices are already active.');
});

it('carries the action title and the sheet subtitle of the no-eligible card', () => {
  const active = [excluded(1, 'ACTIVE', 'device-active')];
  const problem = actionProblem('nothing-to-update', {
    family: 'status',
    action: 'reenable',
    targets: active,
  });
  expect(problem.title).toBe('Nothing to re-enable');
  expect(problem.subtitle).toBe('1 selected device · No job created');
  expect(problem.heading).toBe('No devices can be re-enabled');
  expect(problem.actions.map((action) => action.label)).toEqual([
    'Back to devices',
    'Change action',
  ]);
  expect(problem.actions[1].primary).toBe(true);
  const command = actionProblem('nothing-to-update', {
    family: 'command',
    action: 'reboot',
    targets: active,
  });
  expect(command.title).toBe('Nothing to reboot');
  expect(command.actions.map((action) => action.label)).toEqual([
    'Back to devices',
  ]);
});

it('names the family permission in each problem that a permission can cause', () => {
  expect(
    actionProblem('forbidden', { family: 'command', action: 'reboot' }).title,
  ).toBe('Send command is unavailable');
  expect(
    actionProblem('forbidden', { family: 'status', action: 'disable' })
      .paragraphs,
  ).toEqual([CHANGE_STATUS_PERMISSION_MESSAGE]);
  expect(FAMILY_COPY.command.permissionMessage).toBe(
    SEND_COMMAND_PERMISSION_MESSAGE,
  );
  expect(FAMILY_COPY.status.permissionMessage).toBe(
    CHANGE_STATUS_PERMISSION_MESSAGE,
  );
});

it('keeps the generic preview problem for an unknown 503 (ruling 7)', () => {
  expect(flowAnswer(503, { reason: 'unavailable' })).toBeNull();
  const problem = actionProblem('preview-unavailable', {
    family: 'command',
    action: 'reboot',
  });
  expect(problem.title).toBe('The preview is unavailable');
});

it('names outside-write-scope as Outside your access in the exclusion and count lines (S2-F1)', () => {
  const target = excluded(7, 'ACTIVE', 'outside-write-scope');
  expect(targetNote(target)).toBe('Excluded · Outside your access');
  expect(noEligibleParagraphs('reboot', [target])).toEqual([
    '1 selected device cannot take this action.',
    'Eligible: 0 · Outside your access: 1. No job will be created.',
    'Select active devices to reboot them.',
  ]);
});

it('counts the preview selected and excluded devices in the no-eligible card (M2, SC5)', () => {
  // Zero rows: every selected device is outside the read access.
  expect(
    noEligibleParagraphs('reboot', [], { selected: 5, excluded: 5 }),
  ).toEqual([
    '5 selected devices cannot take this action.',
    'Eligible: 0 · 5 excluded. No job will be created.',
    'Select active devices to reboot them.',
  ]);
  const zero = actionProblem('nothing-to-update', {
    family: 'command',
    action: 'reboot',
    targets: [],
    selected: 5,
    excluded: 5,
  });
  expect(zero.subtitle).toBe('5 selected devices · No job created');
  expect(zero.paragraphs).toEqual([
    '5 selected devices cannot take this action.',
    'Eligible: 0 · 5 excluded. No job will be created.',
    'Select active devices to reboot them.',
  ]);

  // Some rows: the rows do not account for every excluded device, so no shared reason.
  const someRows = [
    excluded(1, 'ACTIVE', 'device-active'),
    excluded(2, 'ACTIVE', 'device-active'),
  ];
  expect(
    noEligibleParagraphs('reenable', someRows, { selected: 5, excluded: 5 }),
  ).toEqual([
    '5 selected devices cannot take this action.',
    'Eligible: 0 · 5 excluded. No job will be created.',
    'Select disabled devices to re-enable access.',
  ]);

  // Every row: the rows account for all excluded devices, so the shared reason shows.
  const everyRow = Array.from({ length: 5 }, (_, index) =>
    excluded(index + 1, 'ACTIVE', 'device-active'),
  );
  expect(
    noEligibleParagraphs('reenable', everyRow, { selected: 5, excluded: 5 }),
  ).toEqual([
    'All 5 devices are already active.',
    'Eligible: 0 · Already active: 5. No job will be created.',
    'Select disabled devices to re-enable access.',
  ]);
});

it('adds scope-changed to actionProblem with the actions of preview-changed (S2-F1)', () => {
  expect(flowAnswer(409, { reason: 'scope-changed' })).toBe('scope-changed');
  const scope = actionProblem('scope-changed', {
    family: 'command',
    action: 'reboot',
  });
  expect(scope.title).toBe('Your access changed');
  expect(scope.heading).toBe('Prepare a new preview before confirming');
  expect(scope.paragraphs[0]).toBe(
    'Your access changed after this preview was prepared. Prepare a new preview.',
  );
  const changed = actionProblem('preview-changed', {
    family: 'command',
    action: 'reboot',
  });
  expect(scope.actions).toEqual(changed.actions);
});

it('names the family action in the menu note of each entry', () => {
  const granted = {
    scope: 'https://www.googleapis.com/auth/admin.directory.device.chromeos',
    failure: null,
    checkedAt: '2026-10-20T19:00:00.000Z',
  };
  const shared = {
    offline: false,
    canRead: true,
    canBulk: true,
    selectionCount: 8,
    access: { state: 'granted' as const, ...granted },
    accessLoading: false,
  };
  expect(
    deviceActionNote({ ...shared, family: 'command', canAction: true }),
  ).toBeNull();
  expect(
    deviceActionNote({ ...shared, family: 'command', canAction: false })?.text,
  ).toBe(SEND_COMMAND_PERMISSION_MESSAGE);
  expect(
    deviceActionNote({ ...shared, family: 'status', canAction: false })?.text,
  ).toBe(CHANGE_STATUS_PERMISSION_MESSAGE);
  expect(
    deviceActionNote({
      ...shared,
      family: 'status',
      canAction: true,
      selectionCount: 0,
    }),
  ).toEqual({ text: '', actions: [], error: false });
  expect(
    deviceActionNote({
      ...shared,
      family: 'command',
      canAction: true,
      selectionCount: 0,
    }),
  ).toEqual({ text: '', actions: [], error: false });
  expect(
    deviceActionNote({
      ...shared,
      family: 'command',
      canAction: true,
      offline: true,
    })?.text,
  ).toBe('Update device is unavailable while you are offline.');
});

it('words each command consequence from the record', () => {
  expect(actionConsequence('reboot')).toBe(
    'Restarts the devices and interrupts active sessions.',
  );
  expect(actionConsequence('disable')).toBe(
    'Blocks user access while keeping devices enrolled.',
  );
  expect(actionConsequence('reenable')).toBe(
    'Restores access to disabled devices.',
  );
});

it('words the Wipe, Powerwash, and Deprovision options (DEVICE-01)', () => {
  expect(actionConsequence('wipe-users')).toBe(
    'Removes local user profiles. Device policy and enrollment remain.',
  );
  expect(actionConsequence('powerwash')).toBe(
    'Removes local data, user and device policies, and enrollment. Enrollment rules govern subsequent enrollment.',
  );
  expect(actionConsequence('deprovision')).toBe(
    'Removes devices from active management.',
  );
});

it('titles and heads each destructive confirmation as the approved screens', () => {
  expect(confirmationTitle('wipe-users', 4)).toBe(
    'Wipe user data on 4 devices',
  );
  expect(confirmationTitle('powerwash', 4)).toBe('Powerwash 4 devices');
  expect(confirmationTitle('deprovision', 5)).toBe('Deprovision 5 devices');
  expect(confirmationHeading('wipe-users', 4)).toBe(
    'Remove local user profiles',
  );
  expect(confirmationHeading('powerwash', 4)).toBe(
    'Powerwash permanently removes device data',
  );
  expect(confirmationHeading('deprovision', 5)).toBe(
    'Remove 5 devices from active management',
  );
  expect(confirmationButton('wipe-users', 4)).toBe('Send Wipe to 4 devices');
  expect(confirmationButton('powerwash', 4)).toBe(
    'Send Powerwash to 4 devices',
  );
  expect(confirmationButton('deprovision', 5)).toBe('Deprovision 5 devices');
});

it('states the consequence and acknowledgment of each destructive action', () => {
  expect(confirmationParagraphs('wipe-users', 4, 2)).toEqual([
    'Wipe user data removes all local user profiles. Device policies and enrollment remain in place.',
    'Google accepting the request does not confirm execution. Track each device in the job.',
  ]);
  expect(confirmationParagraphs('powerwash', 4, 2)).toEqual([
    'Powerwash removes local data, user policies, device policies, and enrollment. Forced or automatic enrollment rules control re-enrollment.',
    'Google accepting the request does not confirm execution. Track each device in the job.',
  ]);
  expect(
    confirmationParagraphs(
      'deprovision',
      5,
      1,
      'DEPROVISION_REASON_RETIRING_DEVICE',
    ),
  ).toEqual([
    'Deprovision removes these devices from active management. This workflow cannot restore their previous management state.',
    'Deprovision does not erase local data. Send Powerwash first to erase a device that leaves the district.',
    'Deprovision reason: Retiring from fleet',
    '5 eligible · 1 excluded · The job records the reason and the targets.',
  ]);
  expect(acknowledgementLabel('wipe-users')).toBe(
    'I understand that all local user profile data will be removed.',
  );
  expect(acknowledgementLabel('powerwash')).toBe(
    'I understand the data loss and enrollment consequences.',
  );
  expect(acknowledgementLabel('deprovision')).toBeNull();
});

it('carries the exact typed phrase of each destructive action', () => {
  expect(typedPhrase('wipe-users')).toBe('WIPE');
  expect(typedPhrase('powerwash')).toBe('POWERWASH');
  expect(typedPhrase('deprovision')).toBe('DEPROVISION');
  expect(typedPhrase('reboot')).toBeNull();
  expect(phraseLabel('wipe-users')).toBe('Type WIPE to confirm');
  expect(phraseError('powerwash')).toBe(
    'The phrase does not match. Type POWERWASH.',
  );
  expect(phraseLabel('disable')).toBe('');
});

it('names the offline note and the permission note of each option', () => {
  expect(offlineNote('wipe-users')).toBe(
    'An offline device runs Wipe user data when it next connects, unless the command expires first. The job shows the expiry that Google returns.',
  );
  expect(offlineNote('powerwash')).toContain(
    'An offline device runs Powerwash when it next connects',
  );
  expect(optionPermissionNote('wipe-users')).toBe(WIPE_PERMISSION_NOTE);
  expect(optionPermissionNote('powerwash')).toBe(WIPE_PERMISSION_NOTE);
  expect(optionPermissionNote('reboot')).toBe(REBOOT_PERMISSION_NOTE);
  expect(optionPermissionNote('disable')).toBe(
    CHANGE_STATUS_PERMISSION_MESSAGE,
  );
  expect(optionPermissionNote('deprovision')).toBe(DEPROVISION_PERMISSION_NOTE);
  expect(WIPE_PERMISSION_NOTE).toBe(
    'You need the devices:read, devices:wipe, and devices:bulk-actions permissions to wipe user data or powerwash devices. Ask your administrator for access.',
  );
  expect(deprovisionReasonLine('DEPROVISION_REASON_UPGRADE_TRANSFER')).toBe(
    'Deprovision reason: ChromeOS Flex upgrade transfer',
  );
});
