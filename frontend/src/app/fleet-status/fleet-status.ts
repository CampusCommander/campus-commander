import {
  Component,
  OnDestroy,
  OnInit,
  computed,
  inject,
  signal,
} from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatTableModule } from '@angular/material/table';
import { RouterLink } from '@angular/router';
import { countLabel } from '../count-label';
import { ScopeCaption } from '../access-scope/scope-caption';
import { topUnit, type ScopeCut } from '../access-scope/scoped-units';
import { deviceDescriptor } from '../devices/device-descriptor';
import {
  syncFailureText,
  telemetryFailureText,
} from '../devices/device-fields';
import { entityFreshnessBanner } from '../entity-kit/entity-freshness';
import { formatTimestamp } from '../jobs/job-fields';
import { userDescriptor } from '../users/user-descriptor';
import { syncFailureText as userSyncFailureText } from '../users/user-fields';
import {
  autoUpdateRows,
  batteryRows,
  contactRows,
  deviceStatusRows,
  fleetCount,
  orgUnitRows,
  userOrgUnitRows,
  userStatusRows,
  type FleetCountRow,
} from './fleet-status-rows';
import { FleetStatusStore } from './fleet-status.store';
import { fleetAge } from './fleet-status-time';

/** One number and its age, as a section meta line reads it. */
interface SectionMeta {
  total: string;
  noData: string;
  observed: string;
  exact: string;
  label: string;
}

/**
 * The open set of a tree that the person has not toggled: the root of a whole-domain tree, and
 * the top unit of a scoped tree (v2 choice 23).
 */
function closedOpen(top: string | null): ReadonlySet<string> {
  return new Set([top ?? '/']);
}

/**
 * The box height of the closed tree: the 1 px top border, the 40 px header, and one 36 px row
 * per closed row, capped at the 5.5-row bound (239 px). The box never grows past this height
 * where growth would lengthen the document.
 */
function closedTreeHeight(rows: readonly FleetCountRow[]): number {
  return Math.min(239, 41 + 36 * rows.length);
}

@Component({
  selector: 'app-fleet-status',
  imports: [
    RouterLink,
    MatButtonModule,
    MatIconModule,
    MatTableModule,
    ScopeCaption,
  ],
  templateUrl: './fleet-status.html',
  styleUrl: './fleet-status.css',
})
export class FleetStatusPage implements OnInit, OnDestroy {
  protected readonly store = inject(FleetStatusStore);
  /** The two columns of every section count table. */
  protected readonly columns = ['label', 'count'];
  /** The read actions that show the access caption under the subtitle (M1 A). */
  protected readonly captionActions = ['devices:read', 'users:read'] as const;
  /** The open rows of the device tree, and the top unit that the set belongs to. */
  private readonly openState = signal<{
    top: string | null;
    rows: ReadonlySet<string>;
  } | null>(null);
  /** The open rows of the user tree, and the top unit that the set belongs to. */
  private readonly userOpenState = signal<{
    top: string | null;
    rows: ReadonlySet<string>;
  } | null>(null);

  /**
   * The scope cut of the device tree: null for coverage `all`, and the deepest common ancestor
   * of the rows that hold devices of their own for coverage `scoped` (v2 choice 23). A scoped
   * tree with no counted row has no top, so it holds no unit row.
   */
  protected readonly deviceScope = computed<ScopeCut | null>(() => {
    if (!this.store.scoped()) return null;
    const rows = this.answer()?.orgUnits?.rows ?? [];
    return {
      top: topUnit(rows.filter((row) => row.own > 0).map((row) => row.path)),
    };
  });
  /** The top unit of the device tree, or null for coverage `all`. */
  protected readonly deviceTop = computed(
    () => this.deviceScope()?.top ?? null,
  );
  /** The user twin of `deviceScope`. */
  protected readonly userScope = computed<ScopeCut | null>(() => {
    if (!this.store.userScoped()) return null;
    const rows = this.userAnswer()?.orgUnits?.rows ?? [];
    return {
      top: topUnit(
        rows.filter((row) => row.ownUsers > 0).map((row) => row.path),
      ),
    };
  });
  /** The user twin of `deviceTop`. */
  protected readonly userTop = computed(() => this.userScope()?.top ?? null);
  /** The organization units that are open. The first frame opens the top unit alone. */
  protected readonly open = computed<ReadonlySet<string>>(() => {
    const top = this.deviceTop();
    const state = this.openState();
    return state && state.top === top ? state.rows : closedOpen(top);
  });
  /** The user tree keeps its own open rows, so one tree opens alone (frame 02). */
  protected readonly userOpen = computed<ReadonlySet<string>>(() => {
    const top = this.userTop();
    const state = this.userOpenState();
    return state && state.top === top ? state.rows : closedOpen(top);
  });

  protected readonly sync = this.store.sync;
  protected readonly answer = this.store.answer;
  protected readonly published = computed(() => !!this.sync()?.observedAt);
  protected readonly running = computed(
    () => this.sync()?.status === 'running',
  );
  protected readonly failed = computed(() => this.sync()?.status === 'failed');
  /** A failed sync reads stale too, as the frame 06 sections show (UI-06). */
  protected readonly stale = computed(
    () => !!this.sync()?.stale || this.failed(),
  );
  protected readonly age = computed(() =>
    fleetAge(this.sync()?.observedAt ?? null),
  );
  protected readonly exact = computed(() => {
    const observedAt = this.sync()?.observedAt;
    return observedAt ? formatTimestamp(observedAt) : '';
  });
  protected readonly failureText = computed(() =>
    syncFailureText(this.sync()?.failure ?? null),
  );
  protected readonly telemetryText = computed(() =>
    telemetryFailureText(this.sync()?.telemetryFailure ?? null),
  );
  /** The built stale banner of the Devices page, for a failed full sync. */
  protected readonly banner = computed(() =>
    this.failed()
      ? entityFreshnessBanner(deviceDescriptor, {
          stale: 0,
          matching: 0,
          refreshing: false,
          jobFailure: '',
          syncFailure: this.failureText(),
          syncFailed: true,
        })
      : null,
  );

  /** The user half of the header and the user sections (Scope 3 and 4). */
  protected readonly userSync = this.store.userSync;
  protected readonly userAnswer = this.store.userAnswer;
  protected readonly userPublished = computed(
    () => !!this.userSync()?.observedAt,
  );
  protected readonly userFailed = computed(
    () => this.userSync()?.status === 'failed',
  );
  /** A failed user sync reads stale too, as its device twin does. */
  protected readonly userStale = computed(
    () => !!this.userSync()?.stale || this.userFailed(),
  );
  protected readonly userAge = computed(() =>
    fleetAge(this.userSync()?.observedAt ?? null),
  );
  protected readonly userExact = computed(() => {
    const observedAt = this.userSync()?.observedAt;
    return observedAt ? formatTimestamp(observedAt) : '';
  });
  /** The built user failure text of the Users page, for a failed user full sync. */
  protected readonly userFailureText = computed(() =>
    userSyncFailureText(this.userSync()?.failure ?? null),
  );
  /** The built stale banner of the Users page, for a failed user full sync. */
  protected readonly userBanner = computed(() =>
    this.userFailed()
      ? entityFreshnessBanner(userDescriptor, {
          stale: 0,
          matching: 0,
          refreshing: false,
          jobFailure: '',
          syncFailure: this.userFailureText(),
          syncFailed: true,
        })
      : null,
  );

  /** A readable half shows its line, its button, and its sections once an answer settles it. */
  protected readonly deviceUsable = computed(
    () => this.store.readable() && !this.store.denied() && this.store.loaded(),
  );
  protected readonly userUsable = computed(
    () =>
      this.store.userReadable() &&
      !this.store.userDenied() &&
      this.store.userLoaded(),
  );
  /** A half that answered, refused, or failed settles; the other half never waits on it. */
  private readonly deviceSettled = computed(
    () =>
      !this.store.readable() ||
      this.store.denied() ||
      this.store.loaded() ||
      !!this.store.error(),
  );
  private readonly userSettled = computed(
    () =>
      !this.store.userReadable() ||
      this.store.userDenied() ||
      this.store.userLoaded() ||
      !!this.store.userError(),
  );
  /**
   * A published half renders at once, even while the other half still reads (Scope 2). The page
   * waits only for the first-run decision, which needs every readable answer.
   */
  protected readonly showContent = computed(
    () =>
      (this.deviceUsable() && this.published()) ||
      (this.userUsable() && this.userPublished()) ||
      (this.deviceSettled() &&
        this.userSettled() &&
        (this.deviceUsable() || this.userUsable())),
  );
  /** No readable entity holds data: the first-run card answers for the page. */
  protected readonly firstRun = computed(
    () =>
      this.deviceSettled() &&
      this.userSettled() &&
      !this.published() &&
      !this.userPublished(),
  );

  protected readonly deviceStatusRows = computed(() => {
    const answer = this.answer();
    return answer ? deviceStatusRows(answer, this.store.scoped()) : [];
  });
  protected readonly ouRows = computed(() => {
    const answer = this.answer();
    return answer ? orgUnitRows(answer, this.open(), this.deviceScope()) : [];
  });
  /** The closed-frame device tree height, so an open unit scrolls instead of growing the page. */
  protected readonly ouTreeHeight = computed(() => {
    const answer = this.answer();
    if (!answer) return 0;
    return closedTreeHeight(
      orgUnitRows(answer, closedOpen(this.deviceTop()), this.deviceScope()),
    );
  });
  protected readonly contactRows = computed(() => {
    const answer = this.answer();
    return answer ? contactRows(answer) : [];
  });
  protected readonly batteryRows = computed(() => {
    const answer = this.answer();
    return answer ? batteryRows(answer) : [];
  });
  protected readonly autoUpdateRows = computed(() => {
    const answer = this.answer();
    return answer ? autoUpdateRows(answer) : [];
  });
  protected readonly userStatusRows = computed(() => {
    const answer = this.userAnswer();
    return answer ? userStatusRows(answer, this.store.userScoped()) : [];
  });
  protected readonly userOuRows = computed(() => {
    const answer = this.userAnswer();
    return answer
      ? userOrgUnitRows(answer, this.userOpen(), this.userScope())
      : [];
  });
  /** The closed-frame user tree height, so an open unit scrolls inside the last page row. */
  protected readonly userOuTreeHeight = computed(() => {
    const answer = this.userAnswer();
    if (!answer) return 0;
    return closedTreeHeight(
      userOrgUnitRows(answer, closedOpen(this.userTop()), this.userScope()),
    );
  });
  protected readonly deviceStatusMeta = computed(() =>
    this.meta(this.answer()?.devices?.total ?? 0, 0),
  );
  protected readonly ouMeta = computed(() =>
    this.meta(this.answer()?.devices?.population ?? 0, 0),
  );
  protected readonly contactMeta = computed(() =>
    this.meta(this.answer()?.contact?.noRecentContact ?? 0, 0),
  );
  protected readonly batteryMeta = computed(() =>
    this.meta(
      this.answer()?.devices?.population ?? 0,
      (this.answer()?.battery?.noReport ?? 0) +
        (this.answer()?.battery?.unavailable ?? 0),
    ),
  );
  protected readonly autoUpdateMeta = computed(() =>
    this.meta(
      this.answer()?.devices?.population ?? 0,
      this.answer()?.autoUpdate?.noData ?? 0,
    ),
  );
  protected readonly userStatusMeta = computed(() =>
    this.userMeta(this.userAnswer()?.users?.total ?? 0),
  );
  protected readonly userOuMeta = computed(() =>
    this.userMeta(this.userAnswer()?.users?.total ?? 0),
  );

  protected readonly count = fleetCount;
  protected readonly trackRow = (_index: number, row: FleetCountRow): string =>
    row.key;

  /**
   * The FS1a link function answers a complete `/devices?filters=…` URL. The router needs the
   * path and the parsed query, so a link keeps the same target without a page load.
   */
  protected linkPath(link: string): string {
    const query = link.indexOf('?');
    return query < 0 ? link : link.slice(0, query);
  }

  protected linkQuery(link: string): Record<string, string> {
    const query = link.indexOf('?');
    if (query < 0) return {};
    return Object.fromEntries(new URLSearchParams(link.slice(query + 1)));
  }

  ngOnInit(): void {
    void this.store.init();
    void this.store.initUsers();
  }

  ngOnDestroy(): void {
    this.store.leave();
  }

  /** Opens or closes one organization unit. The toggle keeps focus (UI-09). */
  protected toggle(path: string): void {
    const top = this.deviceTop();
    const next = new Set(this.open());
    if (next.has(path)) next.delete(path);
    else next.add(path);
    this.openState.set({ top, rows: next });
  }

  /** The user tree toggles its own rows, apart from the device tree (frame 02). */
  protected toggleUser(path: string): void {
    const top = this.userTop();
    const next = new Set(this.userOpen());
    if (next.has(path)) next.delete(path);
    else next.add(path);
    this.userOpenState.set({ top, rows: next });
  }

  protected refresh(): void {
    // A disabled interactive button still fires its handler.
    if (this.store.refreshPending()) return;
    void this.store.refreshAll();
  }

  /** Refresh Users keeps its focus and reads `Refreshing…` while the sync runs (UI-09). */
  protected refreshUsers(): void {
    if (this.store.userRefreshPending()) return;
    void this.store.refreshUsers();
  }

  protected retry(): void {
    this.store.retry();
  }

  protected retryUsers(): void {
    this.store.retryUsers();
  }

  private meta(total: number, noData: number): SectionMeta {
    return {
      total: countLabel(total, 'device', 'devices'),
      noData: `No data ${fleetCount(noData)}`,
      observed: `Observed ${this.age()}`,
      exact: this.exact(),
      label: `Observed ${this.age()}. ${this.exact()}`,
    };
  }

  private userMeta(total: number): SectionMeta {
    return {
      total: countLabel(total, 'user', 'users'),
      // No user field is ever missing, so the No data count is the constant 0 (section 7.2).
      noData: `No data ${fleetCount(0)}`,
      observed: `Observed ${this.userAge()}`,
      exact: this.userExact(),
      label: `Observed ${this.userAge()}. ${this.userExact()}`,
    };
  }
}
