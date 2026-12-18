import {
  ChangeDetectionStrategy,
  Component,
  OnInit,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import {
  MatDatepickerInput,
  MatDatepickerModule,
} from '@angular/material/datepicker';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatSelectModule } from '@angular/material/select';
import { MatTimepickerModule } from '@angular/material/timepicker';
import { provideNativeDateAdapter } from '@angular/material/core';
import type { MatDateFormats } from '@angular/material/core';
import type { JobScheduleBody } from '@campus/application-contracts';
import {
  WEEKDAYS_SUNDAY_FIRST,
  bodyFromForm,
  dateFromText,
  formatRunLine,
  isoWeekdayOf,
  localDateText,
  scheduleFormErrors,
  scheduleNextRuns,
  scheduleSkipNote,
  scheduleSummary,
  zoneCityText,
  type ScheduleFormState,
  type SchedulePosition,
  type ScheduleRepeats,
} from './schedule-text';
import { TimeZoneField } from './time-zone-field';
import { TimeZoneStore } from './time-zone.store';

/** The mockup date text: "Dec 14, 2026", not the US numeric form. */
export const SCHEDULE_DATE_FORMATS: MatDateFormats = {
  parse: {
    dateInput: { month: 'short', day: 'numeric', year: 'numeric' },
    timeInput: { hour: 'numeric', minute: '2-digit' },
  },
  display: {
    dateInput: { month: 'short', day: 'numeric', year: 'numeric' },
    timeInput: { hour: 'numeric', minute: '2-digit' },
    monthYearLabel: { year: 'numeric', month: 'short' },
    dateA11yLabel: { year: 'numeric', month: 'long', day: 'numeric' },
    monthYearA11yLabel: { year: 'numeric', month: 'long' },
    timeOptionLabel: { hour: 'numeric', minute: '2-digit' },
  },
};

const REPEAT_OPTIONS: readonly { value: ScheduleRepeats; label: string }[] = [
  { value: 'daily', label: 'Every day' },
  { value: 'weekly', label: 'Every week' },
  { value: 'first', label: 'First day of the month' },
  { value: 'last', label: 'Last day of the month' },
  { value: 'monthly-weekday', label: 'A weekday of the month' },
];

const POSITION_OPTIONS: readonly { value: SchedulePosition; label: string }[] =
  [
    { value: '1', label: 'First' },
    { value: '2', label: 'Second' },
    { value: '3', label: 'Third' },
    { value: '4', label: 'Fourth' },
    { value: '5', label: 'Fifth' },
    { value: 'last', label: 'Last' },
  ];

let nextId = 0;

function timeDate(time: string): Date | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
  if (!match) return null;
  return new Date(2000, 0, 1, Number(match[1]), Number(match[2]));
}

function timeText(date: Date | null | undefined): string {
  if (!date || Number.isNaN(date.getTime())) return '';
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * The one job schedule form of slice 12a (mockup 2026-12-13, screen 02). It computes its
 * summary and its next runs through the shared rule module of 11c, and it reports its 11a
 * body or null while a field is invalid.
 */
@Component({
  selector: 'app-schedule-form',
  templateUrl: './schedule-form.html',
  styleUrl: './schedule-form.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    MatDatepickerModule,
    MatFormFieldModule,
    MatInputModule,
    MatSelectModule,
    MatTimepickerModule,
    TimeZoneField,
  ],
  providers: [provideNativeDateAdapter(SCHEDULE_DATE_FORMATS)],
})
export class ScheduleForm implements OnInit {
  /** True hides the End date field, as the sync schedules do. */
  readonly hideEnd = input(false);
  /** The line above the fields. */
  readonly intro = input('');
  /** A saved form state, so a remount keeps the values of the open sheet. */
  readonly initial = input<ScheduleFormState | null>(null);
  /** Tests inject a fixed clock. */
  readonly now = input<Date | null>(null);
  /** The 11a body, or null while a field is invalid. */
  readonly bodyChange = output<JobScheduleBody | null>();
  /** The current form state, for a parent that remounts the form. */
  readonly stateChange = output<ScheduleFormState>();

  private readonly timeZones = inject(TimeZoneStore);
  private readonly identifier = `schedule-${++nextId}`;
  private reference = new Date();
  private zoneTouched = false;
  private readonly ready = signal(false);

  protected readonly weekdaysList = WEEKDAYS_SUNDAY_FIRST;
  protected readonly repeatOptions = REPEAT_OPTIONS;
  protected readonly positionOptions = POSITION_OPTIONS;
  protected readonly daysLabelId = `${this.identifier}-days`;

  protected readonly repeats = signal<ScheduleRepeats>('weekly');
  protected readonly intervalText = signal('1');
  protected readonly weekdays = signal<number[]>([]);
  protected readonly monthPosition = signal<SchedulePosition>('1');
  protected readonly monthWeekday = signal(1);
  protected readonly runTime = signal('06:00');
  protected readonly timeZone = signal('');
  protected readonly startDate = signal('');
  protected readonly endDate = signal<string | null>(null);
  protected readonly startDateInvalid = signal(false);
  protected readonly endDateInvalid = signal(false);

  protected readonly state = computed<ScheduleFormState>(() => ({
    repeats: this.repeats(),
    weekInterval: Number(this.intervalText().trim() || '0'),
    weekdays: this.weekdays(),
    monthWeekdayPosition: this.monthPosition(),
    monthWeekday: this.monthWeekday(),
    runTime: this.runTime(),
    timeZone: this.timeZone(),
    startDate: this.startDate(),
    endDate: this.endDate(),
  }));

  protected readonly errors = computed(() => {
    const errors = { ...scheduleFormErrors(this.state()) };
    if (this.startDateInvalid()) errors.startDate = 'Choose a start date.';
    if (this.endDateInvalid())
      errors.endDate = 'Choose an end date or leave it empty.';
    return errors;
  });

  protected readonly body = computed<JobScheduleBody | null>(() => {
    if (this.startDateInvalid() || this.endDateInvalid()) return null;
    return bodyFromForm(this.state());
  });

  /** The body with its zone resolved, for the summary and the next runs. */
  protected readonly textRule = computed(() => {
    const body = this.body();
    if (!body) return null;
    return { ...body, timeZone: body.timeZone ?? this.timeZone() };
  });

  protected readonly summary = computed(() => {
    const rule = this.textRule();
    return rule ? scheduleSummary(rule) : '';
  });

  protected readonly runLines = computed(() => {
    const rule = this.textRule();
    if (!rule) return [];
    return scheduleNextRuns(rule, this.reference, 3).map((iso) =>
      formatRunLine(iso, rule.timeZone),
    );
  });

  protected readonly runLabel = computed(() => {
    const count = this.runLines().length;
    if (count === 0) return 'No runs before the end date';
    return count === 1 ? 'Next run' : `Next ${count} runs`;
  });

  protected readonly skipNote = computed(() => {
    const rule = this.textRule();
    return rule ? scheduleSkipNote(rule, this.reference, 3) : '';
  });

  protected readonly intervalUnit = computed(() =>
    Number(this.intervalText()) === 1 ? 'week' : 'weeks',
  );

  protected readonly startDateValue = computed(() =>
    dateFromText(this.startDate()),
  );
  protected readonly endDateValue = computed(() => {
    const text = this.endDate();
    return text ? dateFromText(text) : null;
  });
  protected readonly timeValue = computed(() => timeDate(this.runTime()));

  /** The hint names the city and the source of the zone. */
  protected readonly zoneHint = computed(() => {
    const zone = this.timeZone();
    if (!zone) return '';
    const city = zoneCityText(zone);
    const defaultZone = this.timeZones.defaultZone();
    if (defaultZone !== null) {
      return `${city} · ${
        zone === defaultZone
          ? 'organization default'
          : 'not the organization default'
      }`;
    }
    if (zone === this.timeZones.browserZone())
      return `${city} · your browser time zone`;
    return `${city} · not the organization default`;
  });

  constructor() {
    // The read can settle after the form opens. An untouched zone follows the default.
    effect(() => {
      const defaultZone = this.timeZones.defaultZone();
      if (!this.ready()) return;
      untracked(() => {
        if (defaultZone === null || this.zoneTouched) return;
        this.timeZone.set(defaultZone);
      });
    });
    effect(() => {
      const state = this.state();
      const body = this.body();
      if (!this.ready()) return;
      untracked(() => {
        this.stateChange.emit(state);
        this.bodyChange.emit(body);
      });
    });
  }

  ngOnInit(): void {
    this.reference = this.now() ?? new Date();
    const initial = this.initial();
    if (initial) {
      this.repeats.set(initial.repeats);
      this.intervalText.set(String(initial.weekInterval));
      this.weekdays.set([...initial.weekdays].sort((a, b) => a - b));
      this.monthPosition.set(initial.monthWeekdayPosition);
      this.monthWeekday.set(initial.monthWeekday);
      this.runTime.set(initial.runTime);
      this.timeZone.set(initial.timeZone);
      this.startDate.set(initial.startDate);
      this.endDate.set(initial.endDate);
      this.zoneTouched = true;
    } else {
      const tomorrow = new Date(
        this.reference.getFullYear(),
        this.reference.getMonth(),
        this.reference.getDate() + 1,
      );
      const weekday = isoWeekdayOf(tomorrow);
      this.weekdays.set([weekday]);
      this.monthWeekday.set(weekday);
      this.timeZone.set(
        this.timeZones.defaultZone() ?? this.timeZones.browserZone(),
      );
      this.startDate.set(localDateText(tomorrow));
    }
    this.ready.set(true);
    void this.timeZones.ensureLoaded();
  }

  protected setRepeats(value: ScheduleRepeats): void {
    this.repeats.set(value);
  }

  protected setInterval(value: string): void {
    this.intervalText.set(value);
  }

  protected toggleDay(iso: number): void {
    this.weekdays.update((days) =>
      days.includes(iso)
        ? days.filter((day) => day !== iso)
        : [...days, iso].sort((left, right) => left - right),
    );
  }

  protected setPosition(value: SchedulePosition): void {
    this.monthPosition.set(value);
  }

  protected setMonthWeekday(value: number): void {
    this.monthWeekday.set(value);
  }

  protected setTime(value: Date | null): void {
    const text = timeText(value);
    this.runTime.set(text);
  }

  protected chooseZone(zone: string): void {
    this.zoneTouched = true;
    this.timeZone.set(zone);
  }

  protected startText(
    picker: MatDatepickerInput<Date>,
    input: HTMLInputElement,
  ): void {
    this.readDateText(picker, input, 'start');
  }

  protected endText(
    picker: MatDatepickerInput<Date>,
    input: HTMLInputElement,
  ): void {
    this.readDateText(picker, input, 'end');
  }

  private readDateText(
    picker: MatDatepickerInput<Date>,
    input: HTMLInputElement,
    kind: 'start' | 'end',
  ): void {
    const text = input.value.trim();
    const date = picker.value;
    const valid = !!date && !Number.isNaN(date.getTime());
    if (kind === 'start') {
      if (text === '') {
        this.startDate.set('');
        this.startDateInvalid.set(false);
      } else if (valid) {
        this.startDate.set(localDateText(date));
        this.startDateInvalid.set(false);
      } else {
        this.startDateInvalid.set(true);
      }
    } else {
      if (text === '') {
        this.endDate.set(null);
        this.endDateInvalid.set(false);
      } else if (valid) {
        this.endDate.set(localDateText(date));
        this.endDateInvalid.set(false);
      } else {
        this.endDateInvalid.set(true);
      }
    }
  }

  protected startChosen(value: Date | null): void {
    this.dateChosen(value, 'start');
  }

  protected endChosen(value: Date | null): void {
    this.dateChosen(value, 'end');
  }

  private dateChosen(value: Date | null, kind: 'start' | 'end'): void {
    if (!value || Number.isNaN(value.getTime())) return;
    if (kind === 'start') {
      this.startDate.set(localDateText(value));
      this.startDateInvalid.set(false);
    } else {
      this.endDate.set(localDateText(value));
      this.endDateInvalid.set(false);
    }
  }
}
