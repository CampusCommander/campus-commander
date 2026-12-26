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
  protected readonly auth = inject(AuthStore);
  protected readonly refreshes = inject(DEVICE_ORG_UNIT_TREE_REFRESH);
  /** The route that answers the picker tree. The users store sets its own path. */
  protected readonly path: string = '/api/devices/updates/org-units';
  /** The last granted tree and the person whose read it was. */
  private readonly held = signal<DeviceOrgUnitTree | null>(null);
  private readonly holder = signal<string | null>(null);
  /** The message of the last failed read and the person whose read it was. */
  private readonly heldMessage = signal('');
  private readonly messageHolder = signal<string | null>(null);
  /** The tree, when the person of this moment may see the tree that one person read. */
  readonly tree = computed<DeviceOrgUnitTree | null>(() => {
    const tree = this.held();
    return tree && this.visible(tree, this.holder()) ? tree : null;
  });
  readonly loading = signal(false);
  /** A recovery message for the last failed read. */
  readonly message = computed(() =>
    this.visibleMessage(this.heldMessage(), this.messageHolder()),
  );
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

  /**
   * The person whose reads this store holds. The device store names no person, so its tree
   * stays for any person of the tab. The users store adds the ownership test.
   */
  protected person(): string | null {
    return null;
  }

  /** Whether the person of this moment may see a tree that one person read. */
  protected visible(_tree: DeviceOrgUnitTree, _holder: string | null): boolean {
    return true;
  }

  /** Whether the person of this moment may see the message of one failed read. */
  protected visibleMessage(message: string, _holder: string | null): string {
    return message;
  }

  private async read(): Promise<DeviceOrgUnitTree | null> {
    const owner = this.person();
    const fail = (message: string) => {
      this.heldMessage.set(message);
      this.messageHolder.set(owner);
    };
    try {
      const response = await this.auth.request(this.path);
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        fail(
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
        fail('The organization unit answer was not readable. Check it again.');
        return null;
      }
      // Another person took the tab over while the read ran. This answer belongs to the reader.
      if (this.person() !== owner) return null;
      this.holder.set(owner);
      this.held.set(tree.data);
      this.heldMessage.set('');
      this.messageHolder.set(owner);
      if (tree.data.refreshJobId && !this.followingReplacement) {
        this.refreshes.follow(tree.data.refreshJobId, () => {
          void this.reloadAfterFollow();
        });
      }
      return tree.data;
    } catch {
      fail(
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
