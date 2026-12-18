import {
  Component,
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
import { MatButtonModule } from '@angular/material/button';
import type {
  JobPerson,
  JobScheduleStatus,
} from '@campus/application-contracts';
import { countLabel } from '../count-label';
import type { RequesterLoader } from './job-filter';
import {
  SCHEDULE_FILTER_FIELDS,
  SCHEDULE_STATUSES,
  SCHEDULE_STATUS_LABELS,
  type ScheduleFilter,
  type ScheduleFilterField,
} from './schedule-fields';

interface Suggestion {
  id: string;
  label: string;
  field: ScheduleFilterField;
}

type PeopleState = 'idle' | 'loading' | 'ready' | 'unavailable';

let nextId = 0;

/** GRID-04 filter entry for the two server filters of the Schedules grid. */
@Component({
  selector: 'app-schedule-filter',
  imports: [MatButtonModule],
  templateUrl: './schedule-filter.html',
  styleUrl: './job-filter.css',
})
export class ScheduleFilterEditor {
  protected readonly countLabel = countLabel;
  readonly editing = input<ScheduleFilter | null>(null);
  readonly requesters = input<RequesterLoader>(async () => []);
  readonly applied = output<ScheduleFilter>();
  readonly closed = output<void>();

  private readonly injector = inject(Injector);
  private readonly trigger =
    viewChild<ElementRef<HTMLButtonElement>>('trigger');
  private readonly entry = viewChild<ElementRef<HTMLInputElement>>('entry');
  private readonly editor = viewChild<ElementRef<HTMLElement>>('editor');
  private readonly personSearch =
    viewChild<ElementRef<HTMLInputElement>>('personSearch');
  private editingChip = false;
  private peopleToken = 0;
  protected readonly id = `schedule-filter-${++nextId}`;
  protected readonly entering = signal(false);
  protected readonly text = signal('');
  protected readonly active = signal(0);
  protected readonly field = signal<ScheduleFilterField | null>(null);
  protected readonly statuses = signal<readonly JobScheduleStatus[]>([]);
  protected readonly person = signal<JobPerson | null>(null);
  protected readonly personQuery = signal('');
  protected readonly people = signal<readonly JobPerson[]>([]);
  protected readonly peopleState = signal<PeopleState>('idle');
  protected readonly fields = SCHEDULE_FILTER_FIELDS;
  protected readonly statusOptions = SCHEDULE_STATUSES;
  protected readonly statusLabels = SCHEDULE_STATUS_LABELS;

  protected readonly suggestions = computed<Suggestion[]>(() => {
    const query = this.text().trim().toLowerCase();
    return this.fields
      .filter((field) => !query || field.label.toLowerCase().includes(query))
      .map((field) => ({
        id: `${this.id}-field-${field.id}`,
        label: field.label,
        field,
      }));
  });
  protected readonly groups = computed(() => {
    const items = this.suggestions();
    return items.length ? [{ name: 'Matched fields', items }] : [];
  });
  protected readonly activeId = computed(
    () => this.suggestions()[this.active()]?.id ?? null,
  );
  protected readonly draft = computed<ScheduleFilter | null>(() => {
    const field = this.field();
    if (!field) return null;
    if (field.id === 'status')
      return this.statuses().length
        ? { field: 'status', values: [...this.statuses()] }
        : null;
    const person = this.person();
    return person
      ? {
          field: 'createdBy',
          id: person.id,
          displayName: person.displayName,
        }
      : null;
  });

  constructor() {
    effect(() => {
      const filter = this.editing();
      untracked(() => {
        if (filter) {
          this.editingChip = true;
          this.openFilter(filter);
        } else if (this.editingChip) {
          this.editingChip = false;
          this.entering.set(false);
          this.field.set(null);
        }
      });
    });
  }

  private fieldFor(id: ScheduleFilter['field']): ScheduleFilterField {
    const field = SCHEDULE_FILTER_FIELDS.find(
      (candidate) => candidate.id === id,
    );
    if (!field) throw new Error(`Unknown schedule filter field ${id}`);
    return field;
  }

  protected start(): void {
    this.entering.set(true);
    this.text.set('');
    this.active.set(0);
    afterNextRender(() => this.entry()?.nativeElement.focus(), {
      injector: this.injector,
    });
  }

  protected typed(value: string): void {
    this.text.set(value);
    this.active.set(0);
  }

  protected keydown(event: KeyboardEvent): void {
    const count = this.suggestions().length;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (count === 0) return;
      const step = event.key === 'ArrowDown' ? 1 : -1;
      this.active.set((this.active() + step + count) % count);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const choice = this.suggestions()[this.active()];
      if (choice) this.choose(choice);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      this.close();
    }
  }

  protected choose(choice: Suggestion): void {
    this.entering.set(false);
    this.openField(choice.field);
  }

  private openField(field: ScheduleFilterField): void {
    this.field.set(field);
    this.statuses.set([]);
    this.person.set(null);
    this.personQuery.set('');
    this.people.set([]);
    this.peopleState.set('idle');
    if (field.kind === 'person') void this.search('');
    afterNextRender(
      () => {
        if (field.kind === 'person') this.personSearch()?.nativeElement.focus();
        else
          this.editor()
            ?.nativeElement.querySelector<HTMLElement>('input')
            ?.focus();
      },
      { injector: this.injector },
    );
  }

  private openFilter(filter: ScheduleFilter): void {
    this.openField(this.fieldFor(filter.field));
    if (filter.field === 'status') this.statuses.set([...filter.values]);
    else this.person.set({ id: filter.id, displayName: filter.displayName });
  }

  protected toggleStatus(status: JobScheduleStatus, checked: boolean): void {
    this.statuses.update((values) =>
      checked
        ? [...values.filter((item) => item !== status), status]
        : values.filter((item) => item !== status),
    );
  }

  protected async search(query: string): Promise<void> {
    this.personQuery.set(query);
    const token = ++this.peopleToken;
    this.peopleState.set('loading');
    let result: JobPerson[] | null;
    try {
      result = await this.requesters()(query);
    } catch {
      result = null;
    }
    if (token !== this.peopleToken) return;
    if (result === null) {
      this.people.set([]);
      this.peopleState.set('unavailable');
      return;
    }
    this.people.set(result);
    this.peopleState.set('ready');
  }

  protected choosePerson(person: JobPerson): void {
    this.person.set(person);
  }

  protected apply(): void {
    const draft = this.draft();
    if (!draft) return;
    this.applied.emit(draft);
    this.close();
  }

  protected close(): void {
    const editedChip = this.editingChip;
    this.editingChip = false;
    this.entering.set(false);
    this.field.set(null);
    this.closed.emit();
    if (!editedChip)
      afterNextRender(() => this.trigger()?.nativeElement.focus(), {
        injector: this.injector,
      });
  }
}
