import {
  ChangeDetectionStrategy,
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
import { MatButtonModule } from '@angular/material/button';
import { RouterLink } from '@angular/router';
import type {
  AuditEntityOutcome,
  AuditRecordRow,
} from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import { actionLabel, formatTimestamp } from '../jobs/job-fields';
import { AuditFilterEditor } from './audit-filter';
import {
  auditActionLabel,
  auditDetailLine,
  auditFilterLabel,
  auditOutcomeLabel,
  auditOutcomeTone,
  auditResultLines,
  auditReadable,
  auditScopeText,
  auditShowOutcome,
  auditTarget,
  entityTypeLabel,
  personName,
  type AuditFilter,
} from './audit-fields';
import {
  AUDIT_RECORDS_PAGE_SIZE,
  AuditRecordsStore,
} from './audit-records.store';

/** The Audit records page: Settings page of UI-11 (design section 11 card 15). */
@Component({
  selector: 'app-audit-records',
  imports: [RouterLink, MatButtonModule, AuditFilterEditor],
  templateUrl: './audit-records.html',
  styleUrls: ['../jobs/jobs.css', './audit-records.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AuditRecordsPage implements OnInit, OnDestroy {
  protected readonly store = inject(AuditRecordsStore);
  private readonly auth = inject(AuthStore);
  private readonly injector = inject(Injector);
  private readonly chips = viewChildren<ElementRef<HTMLButtonElement>>('chip');

  protected readonly filters = this.store.filters;
  protected readonly editingIndex = signal<number | null>(null);
  protected readonly editing = computed(() => {
    const index = this.editingIndex();
    return index === null ? null : (this.filters()[index] ?? null);
  });
  protected readonly canRead = computed(() => auditReadable(this.auth));
  protected readonly rows = computed<AuditRecordRow[]>(
    () => this.store.page()?.rows ?? [],
  );
  /** Present only while an Entity ID filter applies to at least one row (pick 11, state 03). */
  protected readonly showOutcome = computed(
    () => auditShowOutcome(this.filters()) && this.rows().length > 0,
  );
  protected readonly noRecords = computed(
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
  /** Loading, no records, no matches, refusal, and read failure (pick 12). */
  protected readonly footerCount = computed(() => {
    const page = this.store.page();
    if (this.store.loading() && !page) return 'Loading record count';
    if (!page) return '—';
    const matching = page.matching;
    const filtered = this.filters().length > 0;
    const count = `${matching.toLocaleString('en-US')} ${
      filtered
        ? `matching ${matching === 1 ? 'record' : 'records'}`
        : matching === 1
          ? 'record'
          : 'records'
    }`;
    if (!page.observedAt) return count;
    return `${count} · Updated ${formatTimestamp(page.observedAt)}`;
  });
  protected readonly footerRows = computed(() => {
    const page = this.store.page();
    if (!page) return '—';
    if (page.rows.length === 0) return '0 rows';
    const start = this.store.shownIndex() * AUDIT_RECORDS_PAGE_SIZE + 1;
    const end = start + page.rows.length - 1;
    return `Rows ${start.toLocaleString('en-US')}–${end.toLocaleString('en-US')} of ${page.matching.toLocaleString('en-US')}`;
  });
  protected readonly loadPeople = (query: string) => this.store.people(query);
  protected readonly jobActionLabel = actionLabel;
  protected readonly eventLabel = auditActionLabel;
  protected readonly detailLine = auditDetailLine;
  protected readonly target = auditTarget;
  protected readonly resultLines = auditResultLines;
  protected readonly whoName = personName;
  protected readonly entityLabel = entityTypeLabel;
  protected readonly scopeText = auditScopeText;
  protected readonly filterLabel = auditFilterLabel;
  protected readonly outcomeLabel = auditOutcomeLabel;
  protected readonly outcomeTone = auditOutcomeTone;
  protected readonly formatTimestamp = formatTimestamp;

  ngOnInit(): void {
    void this.store.init();
  }

  ngOnDestroy(): void {
    this.store.leave();
  }

  protected outcomeOf(row: AuditRecordRow): AuditEntityOutcome | null {
    return row.kind === 'job' ? (row.entityOutcome ?? null) : null;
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
  protected apply(filter: AuditFilter): void {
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
}
