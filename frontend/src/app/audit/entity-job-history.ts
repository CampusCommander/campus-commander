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
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import { MatButtonModule } from '@angular/material/button';
import type {
  AuditRecordJobRow,
  AuditRecordPage,
  AuditReportReceipt,
  EntityType,
} from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import { actionLabel, formatTimestamp } from '../jobs/job-fields';
import {
  personName,
  auditOutcomeLabel,
  auditOutcomeTone,
} from './audit-fields';
import {
  AUDIT_RECORDS_PAGE_SIZE,
  AuditReadError,
  readAuditRecords,
} from './audit-reader';
import {
  ReportReceiptSheet,
  type ReportReceiptView,
} from './report-receipt-sheet';
import { ReportStart } from './report-start';

/** The one drafted error line of a failed report start (Build ruling 9, open point 5). */
export const REPORT_START_ERROR = 'Could not start the report job. Try again.';

/**
 * The Job history section of the device and user pages (audit card 16, mockup states 06 to 08).
 * It reads `GET /api/audit/records` with `source=jobs`, the entity type, and the route entity ID;
 * it starts one change report and shows the receipt sheet.
 */
@Component({
  selector: 'app-entity-job-history',
  imports: [RouterLink, MatButtonModule, ReportReceiptSheet],
  templateUrl: './entity-job-history.html',
  styleUrls: ['../jobs/jobs.css', './entity-job-history.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class EntityJobHistory {
  readonly entityType = input.required<EntityType>();
  readonly entityId = input.required<string>();
  readonly title = input.required<string>();

  private readonly auth = inject(AuthStore);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);
  private starter = new ReportStart(this.auth);
  private readonly createButton = viewChild('createReportButton', {
    read: ElementRef,
  });

  protected readonly page = signal<AuditRecordPage | null>(null);
  protected readonly shownIndex = signal(0);
  protected readonly loading = signal(true);
  protected readonly reading = signal(false);
  protected readonly refused = signal(false);
  protected readonly error = signal('');
  protected readonly starting = signal(false);
  protected readonly startError = signal('');
  protected readonly sheetOpen = signal(false);
  protected readonly receiptView = signal<ReportReceiptView | null>(null);

  protected readonly rows = computed<readonly AuditRecordJobRow[]>(() =>
    (this.page()?.rows ?? []).filter(
      (row): row is AuditRecordJobRow => row.kind === 'job',
    ),
  );
  protected readonly cursors = signal<(string | null)[]>([null]);
  protected readonly empty = computed(() => {
    const page = this.page();
    return (
      page !== null &&
      page.matching === 0 &&
      this.rows().length === 0 &&
      !this.loading() &&
      !this.refused() &&
      !this.error()
    );
  });
  protected readonly emptyLine = computed(
    () =>
      `This list shows Campus Commander jobs only. Other changes to this ${this.entityType()} are not listed.`,
  );
  protected readonly createDisabled = computed(
    () =>
      !this.page() ||
      this.page()!.matching === 0 ||
      this.loading() ||
      this.refused() ||
      !!this.error() ||
      this.starting(),
  );
  protected readonly hasPrevious = computed(
    () => this.shownIndex() > 0 && !!this.page(),
  );
  protected readonly hasNext = computed(
    () => !!this.page()?.nextCursor && !this.empty(),
  );
  protected readonly footerCount = computed(() => {
    const page = this.page();
    if (!page || this.refused()) {
      return this.loading() ? 'Loading job count' : '—';
    }
    const matching = page.matching.toLocaleString('en-US');
    return `${matching} ${page.matching === 1 ? 'job' : 'jobs'}`;
  });
  protected readonly footerRows = computed(() => {
    const page = this.page();
    if (!page || this.refused()) return '—';
    const shown = this.rows().length;
    if (shown === 0) return '0 rows';
    const start = this.shownIndex() * AUDIT_RECORDS_PAGE_SIZE + 1;
    const end = start + shown - 1;
    return `Rows ${start.toLocaleString('en-US')}–${end.toLocaleString('en-US')} of ${page.matching.toLocaleString('en-US')}`;
  });

  protected readonly whoName = personName;
  protected readonly outcomeLabel = auditOutcomeLabel;
  protected readonly outcomeTone = auditOutcomeTone;
  protected readonly actionLabel = actionLabel;
  protected readonly formatTimestamp = formatTimestamp;

  private active = true;
  private epoch = 0;
  private readTicket = 0;
  private lastKey = '';

  constructor() {
    this.destroyRef.onDestroy(() => {
      this.active = false;
      this.epoch++;
      this.readTicket++;
    });
    // Read on page open and on a change of the route entity ID. A new sign-in of another person
    // clears the rows and drops a late answer (guard G6; Build ruling 10).
    effect(() => {
      const entityType = this.entityType();
      const entityId = this.entityId();
      const identity = this.auth.session()?.identity.id ?? null;
      const key = `${entityType}\u0000${entityId}\u0000${identity ?? ''}`;
      untracked(() => {
        if (key === this.lastKey) return;
        this.lastKey = key;
        this.reset();
        if (identity !== null) void this.read(null, 0);
      });
    });
  }

  protected createReport(): void {
    if (this.createDisabled() || this.starting()) return;
    this.starting.set(true);
    this.startError.set('');
    const epoch = this.epoch;
    const entityType = this.entityType();
    const entityId = this.entityId();
    void this.starter.start({ entityType, entityId }).then(
      (receipt) => {
        if (!this.active || epoch !== this.epoch) return;
        this.starting.set(false);
        if (receipt) this.openReceipt(receipt);
      },
      () => {
        if (!this.active || epoch !== this.epoch) return;
        this.starting.set(false);
        this.startError.set(REPORT_START_ERROR);
      },
    );
  }

  protected receiptClosed(): void {
    this.sheetOpen.set(false);
    this.receiptView.set(null);
    afterNextRender(() => this.createButton()?.nativeElement.focus(), {
      injector: this.injector,
    });
  }

  protected next(): void {
    if (this.reading() || this.loading()) return;
    const cursor = this.page()?.nextCursor;
    if (!cursor || !this.hasNext()) return;
    // Navigation starts at the shown page, so a failed read never stacks a cursor twice.
    const index = this.shownIndex() + 1;
    const stack = this.cursors().slice(0, index);
    stack.push(cursor);
    this.cursors.set(stack);
    void this.read(cursor, index);
  }

  protected previous(): void {
    if (this.reading() || this.loading()) return;
    const index = this.shownIndex() - 1;
    if (index < 0) return;
    void this.read(this.cursors()[index] ?? null, index);
  }

  private filters() {
    return [
      { field: 'source' as const, value: 'jobs' as const },
      { field: 'entityType' as const, value: this.entityType() },
      { field: 'entityId' as const, value: this.entityId() },
    ];
  }

  private openReceipt(receipt: AuditReportReceipt): void {
    const page = this.page();
    this.receiptView.set({
      receipt,
      title: this.title(),
      total: page?.matching ?? this.rows().length,
    });
    this.sheetOpen.set(true);
  }

  private reset(): void {
    this.epoch++;
    this.readTicket++;
    // A pending start of the earlier entity or person must not block the next one.
    this.starter = new ReportStart(this.auth);
    this.page.set(null);
    this.loading.set(true);
    this.reading.set(false);
    this.refused.set(false);
    this.error.set('');
    this.shownIndex.set(0);
    this.cursors.set([null]);
    this.starting.set(false);
    this.startError.set('');
    this.receiptView.set(null);
    this.sheetOpen.set(false);
  }

  private owns(ticket: number, epoch: number): boolean {
    return this.active && ticket === this.readTicket && epoch === this.epoch;
  }

  /** One page read of the entity history. A newer read, reset, or entity change fences it. */
  private async read(cursor: string | null, index: number): Promise<void> {
    const ticket = ++this.readTicket;
    const epoch = this.epoch;
    this.reading.set(true);
    this.error.set('');
    try {
      const page = await readAuditRecords(this.auth, this.filters(), cursor);
      if (!this.owns(ticket, epoch)) return;
      this.page.set(page);
      this.shownIndex.set(index);
      this.loading.set(false);
      this.refused.set(false);
      this.error.set('');
    } catch (error) {
      if (!this.owns(ticket, epoch)) return;
      if (error instanceof AuditReadError && error.status === 403) {
        this.page.set(null);
        this.loading.set(false);
        this.refused.set(true);
        this.error.set('');
        this.shownIndex.set(0);
        this.cursors.set([null]);
      } else {
        this.loading.set(false);
        this.error.set('Audit jobs are unavailable.');
      }
    } finally {
      if (this.owns(ticket, epoch)) this.reading.set(false);
    }
  }
}
