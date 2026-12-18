import {
  nextRuns,
  type JobScheduleBody,
  type ResolvedJobScheduleBody,
} from '@campus/application-contracts';
import { describe, expect, it } from 'vitest';
import {
  bodyFromForm,
  formatRunLine,
  formStateFromBody,
  localDateText,
  monthHasWeekday,
  resolveScheduleRule,
  scheduleFormErrors,
  scheduleNextRuns,
  scheduleReceiptLine,
  scheduleSkipNote,
  scheduleSummary,
  timeZoneOptions,
  zoneCityText,
  zoneDisplayName,
  zoneOffsetText,
  type ScheduleFormState,
  type ScheduleTextRule,
} from './schedule-text';

/** The mockup clock: Sunday Dec 13, 2026, 10:00 AM in New York. */
const NOW = new Date('2026-12-13T15:00:00.000Z');

const baseState: ScheduleFormState = {
  repeats: 'weekly',
  weekInterval: 1,
  weekdays: [1],
  monthWeekdayPosition: '1',
  monthWeekday: 1,
  runTime: '06:00',
  timeZone: 'America/New_York',
  startDate: '2026-12-14',
  endDate: null,
};

const state = (overrides: Partial<ScheduleFormState>): ScheduleFormState => ({
  ...baseState,
  ...overrides,
});

const ruleOf = (
  overrides: Partial<ResolvedJobScheduleBody>,
): ResolvedJobScheduleBody => ({
  frequency: 'weekly',
  runTime: '06:00',
  timeZone: 'America/New_York',
  startDate: '2026-12-14',
  weekdays: [5],
  weekInterval: 1,
  ...overrides,
});

describe('schedule text', () => {
  it('reads the summaries of scope item 1', () => {
    expect(
      scheduleSummary(
        ruleOf({
          frequency: 'daily',
          runTime: '02:00',
          weekdays: undefined,
          weekInterval: undefined,
        }),
      ),
    ).toBe('Every day at 2:00 AM Eastern Time, starting Dec 14, 2026');
    expect(
      scheduleSummary(
        ruleOf({
          weekdays: [5],
          weekInterval: 2,
          startDate: '2027-01-08',
        }),
      ),
    ).toBe('Every other Friday at 6:00 AM Eastern Time, starting Jan 8, 2027');
    expect(
      scheduleSummary(
        ruleOf({
          weekdays: [1, 4],
          startDate: '2026-12-14',
          endDate: '2027-06-18',
        }),
      ),
    ).toBe(
      'Every Monday and Thursday at 6:00 AM Eastern Time, starting Dec 14, 2026, until Jun 18, 2027',
    );
    expect(scheduleSummary(ruleOf({ weekdays: [1, 3, 5] }))).toBe(
      'Every Monday, Wednesday, and Friday at 6:00 AM Eastern Time, starting Dec 14, 2026',
    );
    expect(scheduleSummary(ruleOf({ weekInterval: 3 }))).toBe(
      'Every 3 weeks on Friday at 6:00 AM Eastern Time, starting Dec 14, 2026',
    );
    expect(
      scheduleSummary(
        ruleOf({
          frequency: 'monthly-day',
          monthEdge: 'first',
          weekdays: undefined,
          weekInterval: undefined,
        }),
      ),
    ).toBe(
      'On the first day of each month at 6:00 AM Eastern Time, starting Dec 14, 2026',
    );
    expect(
      scheduleSummary(
        ruleOf({
          frequency: 'monthly-day',
          monthEdge: 'last',
          weekdays: undefined,
          weekInterval: undefined,
        }),
      ),
    ).toBe(
      'On the last day of each month at 6:00 AM Eastern Time, starting Dec 14, 2026',
    );
    expect(
      scheduleSummary(
        ruleOf({
          frequency: 'monthly-weekday',
          monthWeekday: 7,
          monthWeekdayPosition: 'last',
          weekdays: undefined,
          weekInterval: undefined,
        }),
      ),
    ).toBe(
      'Every last Sunday of the month at 6:00 AM Eastern Time, starting Dec 14, 2026',
    );
  });

  it('orders the chosen weekdays Sunday first, as the form lists them', () => {
    expect(scheduleSummary(ruleOf({ weekdays: [1, 7] }))).toContain(
      'Every Sunday and Monday at',
    );
  });

  it('reads the six PNG 02 cards from the shared rule module', () => {
    const cards: {
      name: string;
      rule: ResolvedJobScheduleBody;
      summary: string;
      runs: string[];
      skip?: string;
    }[] = [
      {
        name: 'every day',
        rule: ruleOf({
          frequency: 'daily',
          runTime: '02:00',
          weekdays: undefined,
          weekInterval: undefined,
        }),
        summary: 'Every day at 2:00 AM Eastern Time, starting Dec 14, 2026',
        runs: [
          'Mon, Dec 14, 2026 · 2:00 AM',
          'Tue, Dec 15, 2026 · 2:00 AM',
          'Wed, Dec 16, 2026 · 2:00 AM',
        ],
      },
      {
        name: 'every week, chosen days',
        rule: ruleOf({
          weekdays: [1, 4],
          runTime: '07:30',
          endDate: '2027-06-18',
        }),
        summary:
          'Every Monday and Thursday at 7:30 AM Eastern Time, starting Dec 14, 2026, until Jun 18, 2027',
        runs: [
          'Mon, Dec 14, 2026 · 7:30 AM',
          'Thu, Dec 17, 2026 · 7:30 AM',
          'Mon, Dec 21, 2026 · 7:30 AM',
        ],
      },
      {
        name: 'first day of the month',
        rule: ruleOf({
          frequency: 'monthly-day',
          monthEdge: 'first',
          startDate: '2027-01-01',
          weekdays: undefined,
          weekInterval: undefined,
        }),
        summary:
          'On the first day of each month at 6:00 AM Eastern Time, starting Jan 1, 2027',
        runs: [
          'Fri, Jan 1, 2027 · 6:00 AM',
          'Mon, Feb 1, 2027 · 6:00 AM',
          'Mon, Mar 1, 2027 · 6:00 AM',
        ],
      },
      {
        name: 'last day of the month',
        rule: ruleOf({
          frequency: 'monthly-day',
          monthEdge: 'last',
          runTime: '20:00',
          weekdays: undefined,
          weekInterval: undefined,
        }),
        summary:
          'On the last day of each month at 8:00 PM Eastern Time, starting Dec 14, 2026',
        runs: [
          'Thu, Dec 31, 2026 · 8:00 PM',
          'Sun, Jan 31, 2027 · 8:00 PM',
          'Sun, Feb 28, 2027 · 8:00 PM',
        ],
      },
      {
        name: '2nd Wednesday',
        rule: ruleOf({
          frequency: 'monthly-weekday',
          monthWeekday: 3,
          monthWeekdayPosition: '2',
          startDate: '2027-01-06',
          weekdays: undefined,
          weekInterval: undefined,
        }),
        summary:
          'Every 2nd Wednesday of the month at 6:00 AM Eastern Time, starting Jan 6, 2027',
        runs: [
          'Wed, Jan 13, 2027 · 6:00 AM',
          'Wed, Feb 10, 2027 · 6:00 AM',
          'Wed, Mar 10, 2027 · 6:00 AM',
        ],
      },
      {
        name: '5th Sunday',
        rule: ruleOf({
          frequency: 'monthly-weekday',
          monthWeekday: 7,
          monthWeekdayPosition: '5',
          runTime: '05:00',
          timeZone: 'America/Chicago',
          startDate: '2026-12-14',
          weekdays: undefined,
          weekInterval: undefined,
        }),
        summary:
          'Every 5th Sunday of the month at 5:00 AM Central Time, starting Dec 14, 2026',
        runs: [
          'Sun, Jan 31, 2027 · 5:00 AM',
          'Sun, May 30, 2027 · 5:00 AM',
          'Sun, Aug 29, 2027 · 5:00 AM',
        ],
        skip: 'A month without a 5th Sunday has no run. Skipped months: Dec 2026, Feb 2027, Mar 2027, Apr 2027, Jun 2027, Jul 2027.',
      },
    ];

    for (const card of cards) {
      const rule: ScheduleTextRule = card.rule;
      expect(scheduleSummary(rule), card.name).toBe(card.summary);
      expect(scheduleNextRuns(rule, NOW, 3), card.name).toEqual(
        nextRuns(card.rule, NOW, 3),
      );
      const runs = nextRuns(card.rule, NOW, 3);
      expect(
        runs.map((iso) => formatRunLine(iso, card.rule.timeZone)),
        card.name,
      ).toEqual(card.runs);
      expect(scheduleSkipNote(rule, NOW, 3), card.name).toBe(card.skip ?? '');
    }
  });

  it('keeps a local civil date on both sides of midnight', () => {
    expect(localDateText(new Date(2026, 11, 18, 0, 30))).toBe('2026-12-18');
    expect(localDateText(new Date(2026, 11, 18, 23, 30))).toBe('2026-12-18');
  });

  it('compares weekday presence in a month', () => {
    expect(monthHasWeekday(2027, 1, '5', 7)).toBe(true);
    expect(monthHasWeekday(2027, 2, '5', 7)).toBe(false);
    expect(monthHasWeekday(2027, 5, '5', 7)).toBe(true);
  });

  it('maps each of the five Repeats values to its exact 11a body', () => {
    const common = {
      runTime: '06:00',
      timeZone: 'America/New_York',
      startDate: '2026-12-14',
    };
    const bodies: JobScheduleBody[] = [
      { frequency: 'daily', ...common },
      {
        frequency: 'weekly',
        ...common,
        weekdays: [1, 4],
        weekInterval: 2,
      },
      {
        frequency: 'monthly-day',
        ...common,
        monthEdge: 'first',
      },
      {
        frequency: 'monthly-day',
        ...common,
        monthEdge: 'last',
      },
      {
        frequency: 'monthly-weekday',
        ...common,
        monthWeekday: 3,
        monthWeekdayPosition: 'last',
      },
    ];
    const forms: ScheduleFormState[] = [
      state({ repeats: 'daily' }),
      state({ repeats: 'weekly', weekdays: [4, 1], weekInterval: 2 }),
      state({ repeats: 'first' }),
      state({ repeats: 'last' }),
      state({
        repeats: 'monthly-weekday',
        monthWeekday: 3,
        monthWeekdayPosition: 'last',
      }),
    ];
    const expectedKeys: string[][] = [
      ['frequency', 'runTime', 'startDate', 'timeZone'],
      [
        'frequency',
        'runTime',
        'startDate',
        'timeZone',
        'weekdays',
        'weekInterval',
      ],
      ['frequency', 'monthEdge', 'runTime', 'startDate', 'timeZone'],
      ['frequency', 'monthEdge', 'runTime', 'startDate', 'timeZone'],
      [
        'frequency',
        'monthWeekday',
        'monthWeekdayPosition',
        'runTime',
        'startDate',
        'timeZone',
      ],
    ];
    forms.forEach((form, index) => {
      const body = bodyFromForm(form);
      expect(body).toEqual(bodies[index]);
      if (!body) throw new Error('The body is missing.');
      const received = Object.keys(body)
        .filter((key) => key !== 'endDate')
        .sort();
      expect(received, `Only the fields of ${body.frequency}`).toEqual(
        expectedKeys[index].sort(),
      );
      expect(bodyFromForm(formStateFromBody(body))).toEqual(body);
    });
    // An end date is part of the body only when it is set.
    expect(bodyFromForm(state({ endDate: '2027-06-18' }))).toEqual({
      frequency: 'weekly',
      ...common,
      weekdays: [1],
      weekInterval: 1,
      endDate: '2027-06-18',
    });
    expect(bodyFromForm(state({ endDate: null }))).not.toHaveProperty(
      'endDate',
    );
  });

  it('reports an empty weekday list and an end date before the start date', () => {
    const emptyDays = state({ weekdays: [] });
    expect(scheduleFormErrors(emptyDays).weekdays).toBe(
      'Select at least one weekday.',
    );
    expect(bodyFromForm(emptyDays)).toBeNull();

    const badEnd = state({ endDate: '2026-12-13' });
    expect(scheduleFormErrors(badEnd).endDate).toBe(
      'The end date is before the start date.',
    );
    expect(bodyFromForm(badEnd)).toBeNull();

    const badInterval = state({ weekInterval: 0 });
    expect(scheduleFormErrors(badInterval).weekInterval).toBe(
      'Enter a whole number of 1 or more.',
    );
    expect(bodyFromForm(badInterval)).toBeNull();
  });

  it('resolves the rule with only its own kind fields', () => {
    expect(
      resolveScheduleRule({
        frequency: 'daily',
        runTime: '06:00',
        timeZone: 'America/New_York',
        startDate: '2026-12-14',
        weekdays: [1],
        weekInterval: 2,
        monthEdge: 'first',
      }),
    ).toEqual({
      frequency: 'daily',
      runTime: '06:00',
      timeZone: 'America/New_York',
      startDate: '2026-12-14',
    });
  });

  it('formats the zone name, city, offset, and options', () => {
    expect(zoneDisplayName('America/New_York', NOW)).toBe('Eastern Time');
    expect(zoneDisplayName('America/Chicago', NOW)).toBe('Central Time');
    expect(zoneCityText('America/North_Dakota/New_Salem')).toBe('New Salem');
    expect(zoneOffsetText('America/New_York', NOW)).toBe('UTC−05:00');
    expect(zoneOffsetText('UTC', NOW)).toBe('UTC+00:00');
    const options = timeZoneOptions(NOW);
    const chicago = options.find((option) => option.id === 'America/Chicago');
    expect(chicago).toEqual({
      id: 'America/Chicago',
      name: 'Central Time',
      city: 'Chicago',
      offset: 'UTC−06:00',
      label: 'Central Time — Chicago',
      search: 'central time chicago america/chicago america/chicago',
    });
    expect(options.map((option) => option.label)).toEqual(
      [...options.map((option) => option.label)].sort((left, right) =>
        left.localeCompare(right, 'en-US'),
      ),
    );
  });

  it('writes the receipt line with the display ID', () => {
    expect(
      scheduleReceiptLine(
        'SCH-004',
        ruleOf({ weekdays: [5], weekInterval: 2, startDate: '2027-01-08' }),
      ),
    ).toBe(
      'SCH-004 · Every other Friday at 6:00 AM Eastern Time, starting Jan 8, 2027',
    );
  });
});
