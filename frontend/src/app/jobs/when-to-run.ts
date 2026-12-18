import {
  ChangeDetectionStrategy,
  Component,
  input,
  model,
  output,
} from '@angular/core';
import { MatRadioModule } from '@angular/material/radio';
import type { JobScheduleBody } from '@campus/application-contracts';
import { ScheduleForm } from './schedule-form';
import type { ScheduleFormState } from './schedule-text';

export type WhenChoice = 'now' | 'schedule';

let nextId = 0;

/**
 * The When to run choice of slice 12a: two option cards and, for Repeat on a schedule, the one
 * schedule form in place. Run now is the default.
 */
@Component({
  selector: 'app-when-to-run',
  templateUrl: './when-to-run.html',
  styleUrls: ['../devices/option-cards.css', './when-to-run.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [MatRadioModule, ScheduleForm],
})
export class WhenToRun {
  /** True hides the End date field of the form. */
  readonly hideEnd = input(false);
  /** The line above the fields of the form. */
  readonly intro = input('');
  /** A saved form state, so a remount keeps the values. */
  readonly initial = input<ScheduleFormState | null>(null);
  /** Tests inject a fixed clock for the form. */
  readonly now = input<Date | null>(null);
  /** The choice, two-way bound with the parent. */
  readonly choice = model<WhenChoice>('now');
  /** The 11a body of the schedule, or null on Run now or while the form is invalid. */
  readonly scheduleBodyChange = output<JobScheduleBody | null>();
  /** The form state, for a parent that remounts the choice. */
  readonly scheduleStateChange = output<ScheduleFormState>();

  protected readonly labelId = `when-to-run-${++nextId}-label`;

  protected choose(value: WhenChoice): void {
    this.choice.set(value);
    if (value === 'now') this.scheduleBodyChange.emit(null);
  }
}
