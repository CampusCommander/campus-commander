import { Injectable, InjectionToken, inject } from '@angular/core';
import type { DeviceOrgUnitTree } from '@campus/application-contracts';
import { DevicePreviewRefresh } from '../devices/device-preview-refresh';
import { DeviceOrgUnitTreeStore } from '../devices/device-org-unit-tree.store';

/**
 * The tree's own follower on the Users page (S4-F2). `load()` stops the follower of its store,
 * so the users tree needs an instance apart from the device tree and from preview starts.
 */
export const USER_ACCOUNT_ORG_UNIT_TREE_REFRESH =
  new InjectionToken<DevicePreviewRefresh>(
    'USER_ACCOUNT_ORG_UNIT_TREE_REFRESH',
    {
      providedIn: 'root',
      factory: () => new DevicePreviewRefresh(),
    },
  );

/**
 * The organization unit tree of the Move to OU step. It reads the users route, which answers the
 * device tree schema. The tree belongs to the person who read it: another person of the tab never
 * sees it.
 */
@Injectable({ providedIn: 'root' })
export class UserAccountOrgUnitTreeStore extends DeviceOrgUnitTreeStore {
  protected override readonly path = '/api/users/account-org-units';
  protected override readonly refreshes = inject(
    USER_ACCOUNT_ORG_UNIT_TREE_REFRESH,
  );

  protected override person(): string | null {
    return (
      this.auth.session()?.identity.id ?? this.auth.interruptedPrincipalId()
    );
  }

  protected override visible(
    _tree: DeviceOrgUnitTree,
    holder: string | null,
  ): boolean {
    return holder !== null && holder === this.person();
  }

  protected override visibleMessage(
    message: string,
    holder: string | null,
  ): string {
    return holder !== null && holder === this.person() ? message : '';
  }
}
