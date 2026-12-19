import { describe, expect, it } from 'vitest';
import {
  ASSET_ACTIONS,
  actionSchema,
  assetActionLabels,
} from '@campus/application-contracts';
import { actionLabels, grantEditorActions } from './action-labels';

describe('action labels', () => {
  it('labels every declared action', () => {
    for (const action of actionSchema.options)
      expect(actionLabels[action], `${action} has a label`).toBeTruthy();
  });

  it('takes each asset row from the contract catalog', () => {
    for (const action of ASSET_ACTIONS)
      expect(actionLabels[action]).toBe(assetActionLabels[action]);
    expect(actionLabels['devices:wipe']).toBe('Device Wipe');
    expect(actionLabels['devices:deprovision']).toBe('Device Deprovision');
  });

  it('keeps the base text of the non-asset rows', () => {
    expect(actionLabels['customer:read']).toBe('View customer settings');
    expect(actionLabels['security-events:read']).toBe('View security events');
    expect(actionLabels['audit:read']).toBe('View audit records');
  });

  it('holds the 14 editor actions in schema order', () => {
    expect(grantEditorActions).toHaveLength(14);
    expect(grantEditorActions).toEqual(
      actionSchema.options.filter(
        (action) => !(ASSET_ACTIONS as readonly string[]).includes(action),
      ),
    );
  });
});
