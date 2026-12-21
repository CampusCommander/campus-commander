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
  AuditRecordPerson,
  EntityType,
  SecurityEvent,
} from '@campus/application-contracts';
import { countLabel } from '../count-label';
import {
  ENTITY_TYPE_LABELS,
  JOB_ENTITY_TYPES,
  dateTimeInputToIso,
  dateTimeInputValue,
} from '../jobs/job-fields';
import {
  AUDIT_EVENTS,
  AUDIT_FILTER_FIELDS,
  AUDIT_FILTER_SOURCES,
  AUDIT_SOURCE_LABELS,
  EVENT_LABELS,
  type AuditFilter,
  type AuditFilterField,
  type AuditFilterFieldId,
  type AuditSource,
} from './audit-fields';

/** Reads the Job owner people read. A failed read returns null. */
export type AuditPeopleLoader = (
  query: string,
) => Promise<AuditRecordPerson[] | null>;

interface Suggestion {
  id: string;
  label: string;
  field: AuditFilterField;
}

type PeopleState = 'idle' | 'loading' | 'ready' | 'unavailable';

let nextId = 0;

/** GRID-04 filter entry for the six server filters of the Audit records list. */
@Component({
  selector: 'app-audit-filter',
  imports: [MatButtonModule],
  templateUrl: './audit-filter.html',
  styleUrl: '../jobs/job-filter.css',
})
export class AuditFilterEditor {
  protected readonly countLabel = countLabel;
  readonly editing = input<AuditFilter | null>(null);
  readonly people = input<AuditPeopleLoader>(async () => []);
  readonly applied = output<AuditFilter>();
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
  protected readonly id = `audit-filter-${++nextId}`;
  protected readonly entering = signal(false);
  protected readonly text = signal('');
  protected readonly active = signal(0);
  protected readonly field = signal<AuditFilterField | null>(null);
  protected readonly source = signal<AuditSource | null>(null);
  protected readonly entityType = signal<EntityType | null>(null);
  protected readonly entityId = signal('');
  protected readonly owner = signal<AuditRecordPerson | null>(null);
  protected readonly personQuery = signal('');
  protected readonly peopleList = signal<readonly AuditRecordPerson[]>([]);
  protected readonly peopleState = signal<PeopleState>('idle');
  protected readonly from = signal('');
  protected readonly to = signal('');
  protected readonly events = signal<readonly SecurityEvent[]>([]);
  protected readonly fields = AUDIT_FILTER_FIELDS;
  protected readonly sources = AUDIT_FILTER_SOURCES;
  protected readonly sourceLabels = AUDIT_SOURCE_LABELS;
  protected readonly entityOptions = JOB_ENTITY_TYPES;
  protected readonly entityLabels = ENTITY_TYPE_LABELS;
  protected readonly eventOptions = AUDIT_EVENTS;
  protected readonly eventLabels = EVENT_LABELS;

  protected readonly suggestions = computed<Suggestion[]>(() => {
    const query = this.text().trim().toLowerCase();
    return this.fields
      .filter((field) => field.label.toLowerCase().includes(query))
      .map((field) => this.suggestion(field));
  });
  /** Empty sections are suppressed (GRID-04). */
  protected readonly groups = computed(() => {
    const items = this.suggestions();
    return items.length ? [{ name: 'Matched fields', items }] : [];
  });
  protected readonly activeId = computed(
    () => this.suggestions()[this.active()]?.id ?? null,
  );
  protected readonly invalidRange = computed(() => {
    const from = this.from();
    const to = this.to();
    if (!from || !to) return false;
    const start = dateTimeInputToIso(from);
    const end = dateTimeInputToIso(to);
    return !!start && !!end && Date.parse(start) > Date.parse(end);
  });
  protected readonly draft = computed<AuditFilter | null>(() => {
    const field = this.field();
    if (!field) return null;
    switch (field.id) {
      case 'source': {
        const value = this.source();
        return value ? { field: 'source', value } : null;
      }
      case 'entityType': {
        const value = this.entityType();
        return value ? { field: 'entityType', value } : null;
      }
      case 'entityId': {
        const value = this.entityId();
        return value.trim().length > 0 && value.length <= 200
          ? { field: 'entityId', value }
          : null;
      }
      case 'dateRange': {
        if (this.invalidRange()) return null;
        const from = dateTimeInputToIso(this.from());
        const to = dateTimeInputToIso(this.to());
        if (!from && !to) return null;
        return { field: 'dateRange', from, to };
      }
      case 'owner': {
        const person = this.owner();
        return person
          ? {
              field: 'owner',
              id: person.principalId,
              displayName: person.displayName,
            }
          : null;
      }
      case 'actionType':
        return this.events().length
          ? { field: 'actionType', values: [...this.events()] }
          : null;
      default:
        return null;
    }
  });

  constructor() {
    effect(() => {
      const filter = this.editing();
      untracked(() => {
        if (filter) {
          this.editingChip = true;
          this.openFilter(filter);
        } else if (this.editingChip) {
          // The page cleared or removed the chip under edit. Close without applying.
          this.editingChip = false;
          this.entering.set(false);
          this.field.set(null);
        }
      });
    });
  }

  private fieldFor(id: AuditFilterFieldId): AuditFilterField {
    const field = this.fields.find((candidate) => candidate.id === id);
    if (!field) throw new Error(`Unknown audit filter field ${id}`);
    return field;
  }

  private suggestion(field: AuditFilterField): Suggestion {
    return { id: `${this.id}-field-${field.id}`, label: field.label, field };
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

  private openField(field: AuditFilterField): void {
    this.field.set(field);
    this.source.set(null);
    this.entityType.set(null);
    this.entityId.set('');
    this.owner.set(null);
    this.personQuery.set('');
    this.peopleList.set([]);
    this.peopleState.set('idle');
    this.from.set('');
    this.to.set('');
    this.events.set([]);
    if (field.kind === 'person') void this.search('');
    afterNextRender(
      () => {
        if (field.kind === 'person') this.personSearch()?.nativeElement.focus();
        else
          this.editor()
            ?.nativeElement.querySelector<HTMLElement>(
              'input, select, fieldset input',
            )
            ?.focus();
      },
      { injector: this.injector },
    );
  }

  private openFilter(filter: AuditFilter): void {
    this.openField(this.fieldFor(filter.field));
    switch (filter.field) {
      case 'source':
        this.source.set(filter.value);
        break;
      case 'entityType':
        this.entityType.set(filter.value);
        break;
      case 'entityId':
        this.entityId.set(filter.value);
        break;
      case 'dateRange':
        if (filter.from) this.from.set(dateTimeInputValue(filter.from));
        if (filter.to) this.to.set(dateTimeInputValue(filter.to));
        break;
      case 'owner':
        this.owner.set({
          principalId: filter.id,
          displayName: filter.displayName,
        });
        break;
      case 'actionType':
        this.events.set([...filter.values]);
        break;
    }
  }

  protected toggleEvent(event: SecurityEvent, checked: boolean): void {
    this.events.update((values) =>
      checked
        ? [...values.filter((item) => item !== event), event]
        : values.filter((item) => item !== event),
    );
  }

  protected async search(query: string): Promise<void> {
    this.personQuery.set(query);
    const token = ++this.peopleToken;
    this.peopleState.set('loading');
    let result: AuditRecordPerson[] | null;
    try {
      result = await this.people()(query);
    } catch {
      result = null;
    }
    if (token !== this.peopleToken) return;
    if (result === null) {
      this.peopleList.set([]);
      this.peopleState.set('unavailable');
      return;
    }
    this.peopleList.set(result);
    this.peopleState.set('ready');
  }

  protected choosePerson(person: AuditRecordPerson): void {
    this.owner.set(person);
  }

  protected setFrom(value: string): void {
    this.from.set(value);
  }

  protected setTo(value: string): void {
    this.to.set(value);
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
    // After a chip edit the page returns focus to that chip (GRID-04).
    if (!editedChip)
      afterNextRender(() => this.trigger()?.nativeElement.focus(), {
        injector: this.injector,
      });
  }
}
