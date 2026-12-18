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

@Component({
  selector: 'app-when-to-run',
  templateUrl: './when-to-run.html',
  styleUrls: ['../devices/option-cards.css', './when-to-run.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [MatRadioModule, ScheduleForm],
})
export class WhenToRun {
  readonly hideEnd = input(false);
  readonly intro = input('');
  readonly initial = input<ScheduleFormState | null>(null);
  readonly now = input<Date | null>(null);
  readonly choice = model<WhenChoice>('now');
  readonly scheduleBodyChange = output<JobScheduleBody | null>();
  readonly scheduleStateChange = output<ScheduleFormState>();
  protected readonly labelId = `when-to-run-${++nextId}-label`;

  protected choose(value: WhenChoice): void {
    this.choice.set(value);
    if (value === 'now') this.scheduleBodyChange.emit(null);
  }
}
