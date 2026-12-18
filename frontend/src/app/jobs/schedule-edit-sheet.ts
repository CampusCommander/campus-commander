import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { CdkTrapFocus } from '@angular/cdk/a11y';
import { MatButtonModule } from '@angular/material/button';
import type {
  JobSchedule,
  JobScheduleBody,
} from '@campus/application-contracts';
import { ScheduleForm } from './schedule-form';
import {
  isFullSyncSchedule,
  scheduleEditState,
  scheduleJobLine,
} from './schedule-fields';

/** The one-step edit sheet of mockup 07. It changes timing only. */
@Component({
  selector: 'app-schedule-edit-sheet',
  imports: [CdkTrapFocus, MatButtonModule, ScheduleForm],
  templateUrl: './schedule-edit-sheet.html',
  styleUrls: ['../devices/bulk-action-sheet.css', './schedule-edit-sheet.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ScheduleEditSheet {
  readonly open = input.required<boolean>();
  readonly schedule = input<JobSchedule | null>(null);
  readonly saving = input(false);
  readonly error = input('');
  /** Forces the sync form for jschedui-c; a full sync schedule also enters sync mode. */
  readonly sync = input(false);
  readonly now = input<Date | null>(null);
  readonly closed = output<void>();
  readonly save = output<JobScheduleBody>();

  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);
  private readonly width = signal(globalThis.innerWidth ?? 1024);
  private readonly resize = () => this.width.set(globalThis.innerWidth);
  private readonly sheetTitle =
    viewChild<ElementRef<HTMLElement>>('sheetTitle');
  /** Below 600 px the sheet is a modal with a trap and a scrim, as the bulk sheet. */
  protected readonly modal = computed(() => this.width() < 600);
  protected readonly INTRO =
    'Change when this schedule runs. To change the devices or the command, delete this schedule and create a new one.';
  protected readonly syncMode = computed(() => {
    const schedule = this.schedule();
    return this.sync() || (!!schedule && isFullSyncSchedule(schedule.job));
  });
  protected readonly intro = computed(() => {
    if (!this.syncMode()) return this.INTRO;
    const entity =
      this.schedule()?.job.entityType === 'user' ? 'user' : 'device';
    return `Change when Campus Commander reads every ${entity} from Google.`;
  });
  protected readonly body = signal<JobScheduleBody | null>(null);
  protected readonly subtitle = computed(() => {
    const schedule = this.schedule();
    if (!schedule) return '';
    if (!this.syncMode()) {
      return `${schedule.displayId} · ${scheduleJobLine(schedule.job)}`;
    }
    const user = schedule.job.entityType === 'user';
    const name = user ? 'Full user sync' : 'Full device sync';
    const targets = user ? 'All users' : 'All devices';
    return `${schedule.displayId} · ${name} · ${targets}`;
  });
  protected readonly initial = computed(() => {
    const schedule = this.schedule();
    return schedule ? scheduleEditState(schedule) : null;
  });
  protected readonly canSave = computed(
    () => this.body() !== null && !this.saving(),
  );

  constructor() {
    globalThis.addEventListener?.('resize', this.resize);
    this.destroyRef.onDestroy(() => {
      globalThis.removeEventListener?.('resize', this.resize);
    });
    effect(() => {
      if (this.open()) {
        afterNextRender(() => this.sheetTitle()?.nativeElement.focus(), {
          injector: this.injector,
        });
        return;
      }
      untracked(() => this.body.set(null));
    });
  }

  protected requestClose(): void {
    if (this.saving()) return;
    this.closed.emit();
  }

  /** A click on the scrim dismisses the modal sheet only. */
  protected dismiss(): void {
    if (this.modal()) this.requestClose();
  }

  protected submit(): void {
    const body = this.body();
    if (!body || this.saving()) return;
    this.save.emit(body);
  }
}
