import {
  ChangeDetectionStrategy,
  Component,
  computed,
  input,
  output,
} from '@angular/core';
import { CdkTrapFocus } from '@angular/cdk/a11y';
import { MatButtonModule } from '@angular/material/button';
import type { JobSchedule } from '@campus/application-contracts';
import { scheduleDeleteLines } from './schedule-fields';

/**
 * The delete confirmation of mockup 08. Delete schedule opens this question; the
 * filled destructive button confirms it (UI-05).
 */
@Component({
  selector: 'app-schedule-delete-dialog',
  imports: [CdkTrapFocus, MatButtonModule],
  templateUrl: './schedule-delete-dialog.html',
  styleUrls: ['../devices/device-dialog.css', './schedule-delete-dialog.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ScheduleDeleteDialog {
  readonly open = input.required<boolean>();
  readonly schedule = input<JobSchedule | null>(null);
  readonly busy = input(false);
  readonly error = input('');
  readonly cancelled = output<void>();
  readonly confirmed = output<void>();

  protected readonly lines = computed(() => {
    const schedule = this.schedule();
    return schedule ? scheduleDeleteLines(schedule) : null;
  });

  protected keydown(event: KeyboardEvent): void {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    this.cancel();
  }

  protected cancel(): void {
    if (this.busy()) return;
    this.cancelled.emit();
  }

  protected confirm(): void {
    if (this.busy()) return;
    this.confirmed.emit();
  }
}
