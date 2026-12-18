import {
  Component,
  ElementRef,
  Injector,
  OnChanges,
  OnDestroy,
  SimpleChanges,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { MatButtonModule } from '@angular/material/button';
import type {
  JobScheduleBody,
  JobScheduleStatus,
} from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import {
  SCHEDULE_STATUS_LABELS,
  canDeleteSchedule,
  canManageSchedule,
  scheduleJobLine,
  scheduleNextRunLines,
  schedulePermissionNote,
  scheduleRangeText,
  scheduleRuleOf,
  scheduleRunRow,
  scheduleRunsFooter,
  scheduleScopeCardText,
  scheduleStatusTone,
  scheduleSummaryMeta,
} from './schedule-fields';
import { scheduleSummary } from './schedule-text';
import {
  ScheduleDetailStore,
  TARGETS_PAGE_SIZE,
} from './schedule-detail.store';
import { ScheduleDeleteDialog } from './schedule-delete-dialog';
import { ScheduleEditSheet } from './schedule-edit-sheet';

const MANAGE_NOTE =
  'Only the creator, a platform administrator, or a person with Manage jobs can change this schedule.';

/**
 * One schedule: mockup 06. The summary card comes first, then the toolbar actions, then
 * the next runs, the bounded target devices, and the runs of its job.
 */
@Component({
  selector: 'app-schedule-detail',
  imports: [
    RouterLink,
    MatButtonModule,
    ScheduleEditSheet,
    ScheduleDeleteDialog,
  ],
  templateUrl: './schedule-detail.html',
  styleUrls: ['./job-detail.css', './jobs.css', './schedule-detail.css'],
})
export class ScheduleDetailPage implements OnChanges, OnDestroy {
  readonly scheduleDisplayId = input.required<string>();
  protected readonly store = inject(ScheduleDetailStore);
  private readonly auth = inject(AuthStore);
  private readonly router = inject(Router);
  private readonly injector = inject(Injector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  protected readonly clock = new Date();

  protected readonly MANAGE_NOTE = MANAGE_NOTE;
  protected readonly editOpen = signal(false);
  protected readonly deleteOpen = signal(false);
  protected readonly actionError = signal('');
  protected readonly editError = signal('');
  protected readonly deleteError = signal('');

  protected readonly heading = computed(() => {
    const schedule = this.store.schedule();
    return schedule ? `Schedule ${schedule.displayId}` : 'Schedule details';
  });
  protected readonly subtitle = computed(() => {
    const schedule = this.store.schedule();
    return schedule ? scheduleJobLine(schedule.job) : '';
  });
  protected readonly summary = computed(() => {
    const schedule = this.store.schedule();
    return schedule ? scheduleSummary(scheduleRuleOf(schedule)) : '';
  });
  protected readonly summaryMeta = computed(() => {
    const schedule = this.store.schedule();
    return schedule ? scheduleSummaryMeta(schedule, this.clock) : '';
  });
  protected readonly manageable = computed(() => {
    const schedule = this.store.schedule();
    return schedule ? canManageSchedule(this.auth, schedule) : false;
  });
  protected readonly deletable = computed(() => {
    const schedule = this.store.schedule();
    return schedule ? canDeleteSchedule(this.auth, schedule) : false;
  });
  protected readonly canToggle = computed(() => {
    const schedule = this.store.schedule();
    return !!schedule && schedule.status !== 'ended' && this.manageable();
  });
  protected readonly toggleLabel = computed(() =>
    this.store.schedule()?.status === 'paused'
      ? 'Resume schedule'
      : 'Pause schedule',
  );
  protected readonly toggleIcon = computed(() =>
    this.store.schedule()?.status === 'paused' ? 'play_arrow' : 'pause',
  );
  protected readonly nextRunLines = computed(() => {
    const schedule = this.store.schedule();
    return schedule && schedule.status === 'active'
      ? scheduleNextRunLines(schedule, this.clock)
      : [];
  });
  protected readonly nextRunState = computed(() => {
    const status = this.store.schedule()?.status;
    if (status === 'paused') return 'No runs while paused.';
    if (status === 'ended') return 'No more runs.';
    return '';
  });
  protected readonly permissionNote = computed(() => {
    const schedule = this.store.schedule();
    return schedule ? schedulePermissionNote(schedule) : '';
  });
  protected readonly scopeCardText = computed(() => {
    const schedule = this.store.schedule();
    return schedule ? scheduleScopeCardText(schedule.job) : '';
  });
  protected readonly runsRows = computed(() => {
    const schedule = this.store.schedule();
    if (!schedule) return [];
    return this.store
      .runs()
      .map((execution) =>
        scheduleRunRow(execution, schedule.job, schedule.timeZone, this.clock),
      );
  });
  protected readonly runsFooter = computed(() =>
    this.store.runsLoading() && this.store.runs().length === 0
      ? 'Loading runs'
      : scheduleRunsFooter(this.store.runsMatching()),
  );
  protected readonly targetsFooter = computed(() =>
    scheduleRangeText(
      this.store.targetShownIndex(),
      this.store.targets().length,
      this.store.targetsMatching(),
      TARGETS_PAGE_SIZE,
    ),
  );
  protected readonly statusLabel = (status: JobScheduleStatus) =>
    SCHEDULE_STATUS_LABELS[status];
  protected readonly statusTone = scheduleStatusTone;

  constructor() {
    effect(() => {
      if (!this.store.missing()) return;
      untracked(() => {
        this.editOpen.set(false);
        this.deleteOpen.set(false);
      });
    });
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (!changes['scheduleDisplayId']) return;
    this.editOpen.set(false);
    this.deleteOpen.set(false);
    this.actionError.set('');
    this.editError.set('');
    this.deleteError.set('');
    void this.store.init(this.scheduleDisplayId());
  }

  ngOnDestroy(): void {
    this.store.leave();
  }

  protected refresh(): void {
    void this.store.refresh();
  }

  protected toggle(): void {
    if (this.store.busy()) return;
    const pause = this.store.schedule()?.status === 'active';
    this.actionError.set('');
    void (async () => {
      const error = await this.store.toggle(pause);
      if (error) this.actionError.set(error);
    })();
  }

  protected openEdit(): void {
    if (this.store.busy() || !this.manageable()) return;
    this.editError.set('');
    this.editOpen.set(true);
  }

  protected closeEdit(): void {
    if (this.store.busy()) return;
    this.editOpen.set(false);
    this.editError.set('');
    this.focusAfter('#schedule-edit', '#schedule-back');
  }

  protected saveEdit(body: JobScheduleBody): void {
    if (this.store.busy()) return;
    this.editError.set('');
    void (async () => {
      const error = await this.store.change(body);
      if (error) {
        this.editError.set(error);
        return;
      }
      this.editOpen.set(false);
      this.focusAfter('#schedule-edit', '#schedule-back');
    })();
  }

  protected openDelete(): void {
    if (this.store.busy() || !this.deletable()) return;
    this.deleteError.set('');
    this.deleteOpen.set(true);
  }

  protected cancelDelete(): void {
    if (this.store.busy()) return;
    this.deleteOpen.set(false);
    this.deleteError.set('');
    this.focusAfter('#schedule-delete', '#schedule-edit');
  }

  protected confirmDelete(): void {
    if (this.store.busy()) return;
    this.deleteError.set('');
    void (async () => {
      const error = await this.store.remove();
      if (error) {
        this.deleteError.set(error);
        return;
      }
      this.deleteOpen.set(false);
      void this.router.navigate(['/jobs'], {
        queryParams: { view: 'schedules' },
      });
    })();
  }

  protected reloadRuns(): void {
    void this.store.reloadRuns();
  }

  protected reloadTargets(): void {
    void this.store.reloadTargets();
  }

  protected previousTargets(): void {
    this.store.previousTargets();
  }

  protected nextTargets(): void {
    this.store.nextTargets();
  }

  private focusAfter(selector: string, fallback: string): void {
    afterNextRender(
      () => {
        const host = this.host.nativeElement;
        const target =
          host.querySelector<HTMLElement>(selector) ??
          host.querySelector<HTMLElement>(fallback);
        target?.focus();
      },
      { injector: this.injector },
    );
  }
}
