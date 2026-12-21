import {
  Injectable,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import type {
  AuditRecordPage,
  AuditRecordPerson,
} from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import { sameAuditFilters, type AuditFilter } from './audit-fields';
import {
  AUDIT_RECORDS_PAGE_SIZE,
  AuditReadError,
  readAuditPeople,
  readAuditRecords,
} from './audit-reader';

export { AUDIT_RECORDS_PAGE_SIZE };

/**
 * The Audit records page state. The read runs on open, on each filter change, on Refresh, and on
 * a page change. It holds no live stream.
 */
@Injectable({ providedIn: 'root' })
export class AuditRecordsStore {
  private readonly auth = inject(AuthStore);

  readonly filters = signal<AuditFilter[]>([]);
  readonly page = signal<AuditRecordPage | null>(null);
  /** The first read has no answer yet. */
  readonly loading = signal(true);
  /** A successful read has produced the current state at least once. */
  readonly loaded = signal(false);
  /** A read is in flight. */
  readonly reading = signal(false);
  /** The person asked for a read with Refresh. */
  readonly refreshing = signal(false);
  /** The server refused the read (403: no `audit:read` at platform scope). */
  readonly refused = signal(false);
  /** The last read failed while earlier rows remain visible. */
  readonly stale = signal(false);
  readonly error = signal('');
  readonly pageIndex = signal(0);
  /** The page whose rows are shown. It trails pageIndex until the next page arrives. */
  readonly shownIndex = signal(0);
  /** A paging read is in flight. Further paging waits for it. */
  readonly navigating = signal(false);
  private readonly cursors = signal<readonly (string | null)[]>([null]);
  readonly hasPrevious = computed(() => this.shownIndex() > 0);
  readonly hasNext = computed(() => !!this.page()?.nextCursor);

  /**
   * Increments on every read, page leave, and session reset. A late answer from an older read
   * is dropped. Init and Refresh share this counter, so the later read owns the page.
   */
  private readTicket = 0;
  /** Increments on Refresh start, page leave, and session reset. Stale Refresh cleanup is dropped. */
  private refreshTicket = 0;
  /** Increments on sign-in by another person. Late answers for the old person are dropped. */
  private epoch = 0;
  private identity: string | null = null;
  /** The session ended. The same person can resume it. */
  private away = false;
  /** The page is mounted. */
  private active = false;

  constructor() {
    effect(() => {
      const identity = this.auth.session()?.identity.id ?? null;
      untracked(() => {
        if (identity === null) {
          this.away = this.identity !== null;
          return;
        }
        const resumed = this.away && identity === this.identity;
        this.away = false;
        if (resumed) return;
        if (this.identity !== null && identity !== this.identity) this.reset();
        this.identity = identity;
      });
    });
  }

  /** The page mounted: read the current page. */
  async init(): Promise<void> {
    this.active = true;
    if (!this.loaded()) this.loading.set(true);
    await this.read();
  }

  /** The page left: stop reads. The query and page stay. */
  leave(): void {
    this.active = false;
    this.readTicket++;
    this.refreshTicket++;
    this.reading.set(false);
    this.navigating.set(false);
    this.refreshing.set(false);
  }

  /** Refresh rereads audit records. */
  async refresh(): Promise<void> {
    if (this.refreshing()) return;
    this.refreshing.set(true);
    const ticket = ++this.refreshTicket;
    try {
      await this.read();
    } finally {
      if (ticket === this.refreshTicket) this.refreshing.set(false);
    }
  }

  /** A filter change starts a new query at its first page. */
  setFilters(filters: AuditFilter[]): void {
    if (sameAuditFilters(filters, this.filters())) return;
    this.filters.set(filters);
    this.page.set(null);
    this.loaded.set(false);
    this.loading.set(true);
    this.refused.set(false);
    this.stale.set(false);
    this.error.set('');
    this.navigating.set(false);
    this.pageIndex.set(0);
    this.shownIndex.set(0);
    this.cursors.set([null]);
    void this.read();
  }

  clearFilters(): void {
    this.setFilters([]);
  }

  next(): void {
    if (this.reading() || this.navigating()) return;
    const cursor = this.page()?.nextCursor;
    if (!cursor) return;
    // Navigation starts at the shown page, so a failed read never stacks a cursor twice.
    const index = this.shownIndex() + 1;
    const stack = this.cursors().slice(0, index);
    stack.push(cursor);
    this.cursors.set(stack);
    this.go(index);
  }

  previous(): void {
    if (this.reading() || this.navigating()) return;
    const index = this.shownIndex() - 1;
    if (index < 0) return;
    this.go(index);
  }

  /** The Job owner autocomplete reads the people of the Audit records. */
  async people(query: string): Promise<AuditRecordPerson[] | null> {
    try {
      return await readAuditPeople(this.auth, query);
    } catch {
      return null;
    }
  }

  private go(index: number): void {
    this.pageIndex.set(index);
    this.navigating.set(true);
    void this.read();
  }

  private reset(): void {
    this.epoch++;
    this.readTicket++;
    this.refreshTicket++;
    this.filters.set([]);
    this.page.set(null);
    this.loading.set(true);
    this.loaded.set(false);
    this.refreshing.set(false);
    this.stale.set(false);
    this.refused.set(false);
    this.error.set('');
    this.reading.set(false);
    this.navigating.set(false);
    this.pageIndex.set(0);
    this.shownIndex.set(0);
    this.cursors.set([null]);
    // Do not wait for another trigger to remove the previous person's rows.
    if (this.active) void this.read();
  }

  /** One read of the current query. A newer read, page leave, or reset fences this one. */
  private async read(): Promise<void> {
    const ticket = ++this.readTicket;
    const epoch = this.epoch;
    const index = this.pageIndex();
    const cursor = this.cursors()[index] ?? null;
    this.reading.set(true);
    try {
      const page = await readAuditRecords(this.auth, this.filters(), cursor);
      if (!this.ownsRead(ticket, epoch)) return;
      this.page.set(page);
      this.loaded.set(true);
      this.loading.set(false);
      this.stale.set(false);
      this.refused.set(false);
      this.error.set('');
      this.shownIndex.set(index);
    } catch (error) {
      if (!this.ownsRead(ticket, epoch)) return;
      this.failed(error);
    } finally {
      if (this.ownsRead(ticket, epoch)) {
        this.reading.set(false);
        this.navigating.set(false);
      }
    }
  }

  private ownsRead(ticket: number, epoch: number): boolean {
    return ticket === this.readTicket && epoch === this.epoch;
  }

  private failed(error: unknown): void {
    this.loading.set(false);
    if (error instanceof AuditReadError && error.status === 403) {
      this.page.set(null);
      this.loaded.set(false);
      this.refused.set(true);
      this.stale.set(false);
      this.error.set('');
      return;
    }
    this.refused.set(false);
    if (!this.page()) {
      this.error.set('Audit records are unavailable.');
      this.stale.set(false);
    } else {
      this.error.set('');
      this.stale.set(true);
    }
  }
}
