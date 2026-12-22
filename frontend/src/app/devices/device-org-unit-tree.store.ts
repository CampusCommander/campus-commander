import {
  Injectable,
  InjectionToken,
  computed,
  inject,
  signal,
} from '@angular/core';
import {
  deviceOrgUnitTreeSchema,
  type DeviceOrgUnitTree,
  type DeviceOrgUnitTreePickerEntry,
} from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import { DevicePreviewRefresh } from './device-preview-refresh';
import { DEVICE_ORG_UNIT_SCOPE } from './device-update-messages';

/**
 * The tree's own follower. `DevicePreviewRefresh` holds one subscription, and both sheets
 * follow preview jobs through the root instance. A separate instance keeps the tree follow
 * apart from preview starts, sheet stops, and the tree's own reload stop.
 */
export const DEVICE_ORG_UNIT_TREE_REFRESH =
  new InjectionToken<DevicePreviewRefresh>('DEVICE_ORG_UNIT_TREE_REFRESH', {
    providedIn: 'root',
    factory: () => new DevicePreviewRefresh(),
  });

/** One row of the shared organization unit tree (TREE-01). */
export interface OrgUnitTreeRow {
  id: string;
  name: string;
  path: string;
  parentId: string | null;
  /** False when the person can read the unit but cannot move devices into it (S2-F1). */
  writable: boolean;
}

/**
 * The organization unit tree of the connected customer (design section 6). The sheet reads
 * it once when it opens, so a missing read scope disables the Organization unit field before
 * the operator chooses a mode. The route keeps no cache, so Recheck reads it again.
 */
@Injectable({ providedIn: 'root' })
export class DeviceOrgUnitTreeStore {
  private readonly auth = inject(AuthStore);
  private readonly refreshes = inject(DEVICE_ORG_UNIT_TREE_REFRESH);
  readonly tree = signal<DeviceOrgUnitTree | null>(null);
  readonly loading = signal(false);
  /** A recovery message for the last failed read. */
  readonly message = signal('');
  readonly state = computed(() => this.tree()?.state ?? null);
  /** True while the last granted answer came from a stale tree. */
  readonly stale = computed(() => this.tree()?.stale === true);
  /** The scope that the field note names. */
  readonly scope = computed(() => this.tree()?.scope ?? DEVICE_ORG_UNIT_SCOPE);
  /** The tree as the shared picker reads it, or null while the read is not granted. */
  readonly units = computed<OrgUnitTreeRow[] | null>(() => {
    const units = this.tree()?.orgUnits;
    return units ? units.map(toRow) : null;
  });
  private inFlight: Promise<DeviceOrgUnitTree | null> | null = null;
  /** The replacement load after a followed job does not start a second follow. */
  private followingReplacement = false;

  /** Read the tree. Each call reads again; a second call while one runs shares its answer. */
  async load(): Promise<DeviceOrgUnitTree | null> {
    this.refreshes.stop();
    if (this.inFlight) return this.inFlight;
    this.loading.set(true);
    this.inFlight = this.read();
    const answer = await this.inFlight;
    this.inFlight = null;
    this.loading.set(false);
    return answer;
  }

  private async read(): Promise<DeviceOrgUnitTree | null> {
    try {
      const response = await this.auth.request(
        '/api/devices/updates/org-units',
      );
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        this.message.set(
          response.status === 403
            ? 'You do not have permission to read the organization units.'
            : response.status === 409
              ? 'Connect Google Workspace before you choose an organization unit.'
              : 'Google organization unit reads are unavailable.',
        );
        return null;
      }
      const tree = deviceOrgUnitTreeSchema.safeParse(body);
      if (!tree.success) {
        this.message.set(
          'The organization unit answer was not readable. Check it again.',
        );
        return null;
      }
      this.message.set('');
      this.tree.set(tree.data);
      if (tree.data.refreshJobId && !this.followingReplacement) {
        this.refreshes.follow(tree.data.refreshJobId, () => {
          void this.reloadAfterFollow();
        });
      }
      return tree.data;
    } catch {
      this.message.set(
        'Cannot reach Campus Commander. Check organization units when the connection returns.',
      );
      return null;
    }
  }

  /** Read the tree once after the followed job settles; that answer starts no second follow. */
  private async reloadAfterFollow(): Promise<void> {
    this.followingReplacement = true;
    try {
      await this.load();
    } finally {
      this.followingReplacement = false;
    }
  }
}

function toRow(unit: DeviceOrgUnitTreePickerEntry): OrgUnitTreeRow {
  return {
    id: unit.orgUnitId,
    name: unit.name,
    path: unit.orgUnitPath,
    parentId: unit.parentOrgUnitId,
    writable: unit.writable,
  };
}
