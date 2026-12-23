import {
  Component,
  ElementRef,
  Injector,
  OnDestroy,
  OnInit,
  afterNextRender,
  computed,
  inject,
  signal,
  viewChildren,
} from '@angular/core';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatTabsModule } from '@angular/material/tabs';
import type { Subscription } from 'rxjs';
import type { JobStatus } from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import type { AssetAction } from '@campus/application-contracts';
import { devicesReadable } from '../devices/devices.store';
import { ScopeCaption } from '../access-scope/scope-caption';
import { JobFilterEditor } from './job-filter';
import { coverageOf, wholeDomain } from '../access-scope/asset-coverage';
import {
  actionLabel,
  durationLine,
  formatTimestamp,
  jobFilterLabel,
  progressLines,
  scopeLabel,
  statusTone,
  type JobFilter,
  JOB_STATUS_LABELS,
} from './job-fields';
import { JOBS_PAGE_SIZE, JobsStore } from './jobs.store';
import { ScheduleFilterEditor } from './schedule-filter';
import {
  scheduleFilterLabel,
  scheduleFooterCount,
  scheduleFullView,
  scheduleGridRow,
  scheduleRangeText,
  type ScheduleFilter,
} from './schedule-fields';
import {
  SCHEDULES_PAGE_SIZE,
  SCHEDULES_UNAVAILABLE,
  SchedulesStore,
} from './schedules.store';

type JobsTab = 'jobs' | 'schedules';

@Component({
  selector: 'app-jobs',
  imports: [
    RouterLink,
    MatButtonModule,
    MatIconModule,
    MatTabsModule,
    JobFilterEditor,
    ScheduleFilterEditor,
    ScopeCaption,
  ],
  templateUrl: './jobs.html',
  styleUrl: './jobs.css',
})
export class JobsPage implements OnInit, OnDestroy {
  protected readonly store = inject(JobsStore);
  protected readonly schedules = inject(SchedulesStore);
  private readonly auth = inject(AuthStore);
  private readonly injector = inject(Injector);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly chips = viewChildren<ElementRef<HTMLButtonElement>>('chip');
  private readonly scheduleChips =
    viewChildren<ElementRef<HTMLButtonElement>>('scheduleChip');
  private readonly clock = new Date();
  private querySubscription: Subscription | null = null;
  private schedulesOpen = false;

  protected readonly tab = signal<JobsTab>('jobs');
  protected readonly filters = this.store.filters;
  protected readonly editingIndex = signal<number | null>(null);
  protected readonly editing = computed(() => {
    const index = this.editingIndex();
    return index === null ? null : (this.filters()[index] ?? null);
  });
  protected readonly rows = computed(() => this.store.page()?.jobs ?? []);
  protected readonly canOpenDevices = computed(() =>
    devicesReadable(this.auth),
  );
  protected readonly subtitle = computed(() =>
    scheduleFullView(this.auth)
      ? 'District activity · Updates, commands, imports and exports'
      : 'Your activity · Jobs and schedules that you started',
  );
  protected readonly captionActions: readonly AssetAction[] = [
    'jobs:read',
    'jobs:manage',
  ];
  /** A person who sees every job gets no caption, even when the other action is scoped. */
  protected readonly captionVisible = computed(
    () =>
      !wholeDomain(this.auth, 'jobs:read') &&
      !wholeDomain(this.auth, 'jobs:manage') &&
      !this.auth.can('audit:read', { kind: 'platform' }) &&
      (coverageOf(this.auth, 'jobs:read') === 'scoped' ||
        coverageOf(this.auth, 'jobs:manage') === 'scoped'),
  );
  protected readonly noJobs = computed(
    () =>
      this.store.loaded() &&
      (this.store.page()?.matching ?? 0) === 0 &&
      this.filters().length === 0,
  );
  protected readonly noMatches = computed(
    () =>
      this.store.loaded() &&
      (this.store.page()?.matching ?? 0) === 0 &&
      this.filters().length > 0,
  );
  /** Loading, no jobs, no matches, unavailable, stale, and offline (jobs-grid.json). */
  protected readonly footerCount = computed(() => {
    const page = this.store.page();
    if (this.store.loading() && !page) return 'Loading job count';
    const matching = page?.matching ?? 0;
    const filtered = this.filters().length > 0;
    const count = `${matching.toLocaleString('en-US')} ${
      filtered
        ? `matching ${matching === 1 ? 'job' : 'jobs'}`
        : matching === 1
          ? 'job'
          : 'jobs'
    }`;
    if (!page?.observedAt) return count;
    const time = formatTimestamp(page.observedAt);
    return this.store.offline()
      ? `${count} · Last received ${time}`
      : `${count} · Updated ${time}`;
  });
  protected readonly footerRows = computed(() => {
    const page = this.store.page();
    if (!page) return '—';
    if (page.jobs.length === 0) return '0 rows';
    const start = this.store.shownIndex() * JOBS_PAGE_SIZE + 1;
    const end = start + page.jobs.length - 1;
    return `Rows ${start.toLocaleString('en-US')}–${end.toLocaleString('en-US')} of ${page.matching.toLocaleString('en-US')}`;
  });
  protected readonly statusLabel = (status: JobStatus) =>
    JOB_STATUS_LABELS[status];
  protected readonly statusTone = statusTone;
  protected readonly actionLabel = actionLabel;
  protected readonly scopeLabel = scopeLabel;
  protected readonly progressLines = progressLines;
  protected readonly formatTimestamp = formatTimestamp;
  protected readonly durationLine = durationLine;
  protected readonly filterLabel = jobFilterLabel;
  protected readonly loadRequesters = (query: string) =>
    this.store.requesters(query);

  protected readonly scheduleFilters = this.schedules.filters;
  protected readonly scheduleEditingIndex = signal<number | null>(null);
  protected readonly scheduleEditing = computed(() => {
    const index = this.scheduleEditingIndex();
    return index === null ? null : (this.scheduleFilters()[index] ?? null);
  });
  protected readonly scheduleRows = computed(() =>
    (this.schedules.page()?.schedules ?? []).map((schedule) =>
      scheduleGridRow(schedule, this.clock),
    ),
  );
  protected readonly noSchedules = computed(
    () =>
      this.schedules.loaded() &&
      (this.schedules.page()?.matching ?? 0) === 0 &&
      this.scheduleFilters().length === 0,
  );
  protected readonly noScheduleMatches = computed(
    () =>
      this.schedules.loaded() &&
      (this.schedules.page()?.matching ?? 0) === 0 &&
      this.scheduleFilters().length > 0,
  );
  protected readonly scheduleFooter = computed(() => {
    if (this.schedules.loading() && !this.schedules.page())
      return 'Loading schedules';
    return scheduleFooterCount(this.schedules.page()?.matching ?? 0);
  });
  /**
   * The Jobs page keeps `Schedule state is unavailable.` before the Google connection
   * (OWNER-1). The Sync schedules tab of Job settings shows the connect-first state.
   */
  protected readonly scheduleError = computed(
    () =>
      this.schedules.error() ||
      (this.schedules.connectionRequired() && !this.schedules.page()
        ? SCHEDULES_UNAVAILABLE
        : ''),
  );
  protected readonly scheduleRange = computed(() => {
    const page = this.schedules.page();
    if (!page) return '—';
    return scheduleRangeText(
      this.schedules.shownIndex(),
      page.schedules.length,
      page.matching,
      SCHEDULES_PAGE_SIZE,
    );
  });
  protected readonly scheduleFilterLabel = scheduleFilterLabel;
  protected readonly loadScheduleRequesters = (query: string) =>
    this.schedules.requesters(query);

  ngOnInit(): void {
    this.querySubscription = this.route.queryParamMap.subscribe((params) => {
      this.openTab(params.get('view') === 'schedules' ? 'schedules' : 'jobs');
    });
    void this.store.init();
    afterNextRender(
      () => {
        const state = this.router.lastSuccessfulNavigation()?.extras.state as
          | { focus?: unknown }
          | undefined;
        if (state?.['focus'] !== '#schedules-tab') return;
        this.host.nativeElement
          .querySelector<HTMLElement>('#schedules-tab')
          ?.focus();
      },
      { injector: this.injector },
    );
  }

  ngOnDestroy(): void {
    this.querySubscription?.unsubscribe();
    this.store.leave();
    this.schedules.leave();
  }

  private openTab(next: JobsTab): void {
    if (this.tab() === next && (next === 'jobs' || this.schedulesOpen)) return;
    this.tab.set(next);
    this.scheduleEditingIndex.set(null);
    if (next === 'schedules') {
      this.schedulesOpen = true;
      void this.schedules.init();
    } else if (this.schedulesOpen) {
      this.schedulesOpen = false;
      this.schedules.leave();
    }
  }

  protected selectTab(next: JobsTab): void {
    if (this.tab() === next) return;
    this.openTab(next);
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams:
        next === 'schedules' ? { view: 'schedules' } : { view: null },
      queryParamsHandling: 'merge',
    });
  }

  protected refresh(): void {
    void this.store.refresh();
  }

  protected previous(): void {
    this.store.previous();
  }

  protected next(): void {
    this.store.next();
  }

  /** One filter per field. A chip for a filtered field replaces that filter. */
  protected apply(filter: JobFilter): void {
    const index = this.editingIndex();
    const current = this.filters();
    const at =
      index !== null && index < current.length
        ? index
        : current.findIndex((item) => item.field === filter.field);
    // The editor emits closed next. editorClosed() clears the index and restores focus.
    this.store.setFilters(
      at === -1
        ? [...current, filter]
        : current.map((item, position) => (position === at ? filter : item)),
    );
  }

  protected remove(index: number): void {
    this.editingIndex.set(null);
    this.store.setFilters(
      this.filters().filter((_, position) => position !== index),
    );
  }

  protected clear(): void {
    this.editingIndex.set(null);
    this.store.clearFilters();
  }

  /** After a chip edit closes, focus returns to that chip (GRID-04). */
  protected editorClosed(): void {
    const index = this.editingIndex();
    this.editingIndex.set(null);
    if (index === null) return;
    afterNextRender(() => this.chips()[index]?.nativeElement.focus(), {
      injector: this.injector,
    });
  }

  protected scheduleRefresh(): void {
    void this.schedules.refresh();
  }

  protected schedulePrevious(): void {
    this.schedules.previous();
  }

  protected scheduleNext(): void {
    this.schedules.next();
  }

  protected scheduleApply(filter: ScheduleFilter): void {
    const index = this.scheduleEditingIndex();
    const current = this.scheduleFilters();
    const at =
      index !== null && index < current.length
        ? index
        : current.findIndex((item) => item.field === filter.field);
    this.schedules.setFilters(
      at === -1
        ? [...current, filter]
        : current.map((item, position) => (position === at ? filter : item)),
    );
  }

  protected scheduleRemove(index: number): void {
    this.scheduleEditingIndex.set(null);
    this.schedules.setFilters(
      this.scheduleFilters().filter((_, position) => position !== index),
    );
  }

  protected scheduleClear(): void {
    this.scheduleEditingIndex.set(null);
    this.schedules.clearFilters();
  }

  protected scheduleEditorClosed(): void {
    const index = this.scheduleEditingIndex();
    this.scheduleEditingIndex.set(null);
    if (index === null) return;
    afterNextRender(() => this.scheduleChips()[index]?.nativeElement.focus(), {
      injector: this.injector,
    });
  }
}
