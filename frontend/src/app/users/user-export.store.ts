import { Injectable, Injector, inject, signal } from '@angular/core';
import {
  USER_EXPORT_USER_LIMIT,
  USER_REPORT_COLUMN_LIMIT,
  jobDisplayIdSchema,
  userExportRequestSchema,
  userReportColumnSchema,
  type JobDetail,
  type JobExportPurpose,
  type UserExportRequest,
  type UserReportColumn,
} from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import { covered } from '../access-scope/asset-coverage';
import { ExportImportStore } from '../devices/device-export-import.store';
import type { ExportImportProfile } from '../devices/export-import-profile';
import { ConnectionStore } from '../google-connection/connection.store';
import {
  USER_EXPORT_CATEGORY_CHANGED_TEXT,
  USER_EXPORT_CONNECTION_CHANGED_TEXT,
  USER_EXPORT_CONNECTION_REQUIRED_TEXT,
  USER_EXPORT_NOTHING_SELECTED_TEXT,
  USER_EXPORT_OFFLINE_EXPORT_TEXT,
  USER_EXPORT_OFFLINE_REPORT_TEXT,
  USER_EXPORT_PERMISSION_DENIED_TEXT,
  USER_EXPORT_SELECTION_EXPIRED_TEXT,
  USER_EXPORT_SESSION_ENDED_TEXT,
} from './user-export-messages';
import {
  USER_IMPORT_CONNECTION_CHANGED_TEXT,
  USER_IMPORT_CONNECT_TEXT,
  userImportPermissionDeniedText,
  userImportOfflineText,
  userImportSessionEndedText,
} from './user-import-messages';
import { userExportProfile, type UserExportTypes } from './user-export-profile';
import type { UserAttributeColumn } from './user-fields';
import { UsersStore } from './users.store';
import { USER_GRID_ID } from './user-descriptor';

/** The opened setup values that a later change invalidates (S5-F2 scope item 2). */
interface ExportSetupSnapshot {
  readonly personId: string;
  readonly permissionVersion: number;
  readonly customerId: string;
  readonly generation: number;
  readonly connectionKey: string | null;
  readonly selectionRevision: number;
  readonly selectionCount: number;
  readonly tabId: string;
  readonly sortKey: string;
  readonly purpose: JobExportPurpose;
  readonly count: number;
  readonly columns: readonly UserReportColumn[];
  readonly attributeSignature: string;
}

const sortKeyOf = (sort: {
  readonly field: string;
  readonly direction: string;
}): string => `${sort.field}:${sort.direction}`;

const sameColumns = (
  left: readonly UserReportColumn[],
  right: readonly UserReportColumn[],
): boolean =>
  left.length === right.length &&
  left.every((column, index) => column === right[index]);

const attributeSignatureOf = (
  attributes: readonly UserAttributeColumn[],
): string => attributes.map((attribute) => attribute.id).join('\n');

/**
 * The export store of the Users grid. It is the shared export/import store with the user
 * profile: an export-only grid with no import, Sheet, schedule or Drive path.
 */
@Injectable({ providedIn: 'root' })
export class UserExportStore extends ExportImportStore<UserExportTypes> {
  private readonly users = inject(UsersStore);
  private readonly injector = inject(Injector);
  private readonly account = inject(AuthStore);
  private readonly userProfile = userExportProfile(
    () => this.users.attributes(),
    () => this.users.categories(),
  );
  /** The person and connection of the open import, taken at setup or first job read. */
  private importSnapshot: {
    readonly personId: string;
    readonly permissionVersion: number;
    readonly customerId: string;
    readonly generation: number;
    readonly connectionKey: string | null;
  } | null = null;

  /** The values of the setup step when the dialog opened. */
  private setup: ExportSetupSnapshot | null = null;
  /** The ?job= display ID that the page opened from a link, until it resolves. */
  private landingRequest: string | null = null;
  /** The accepted ?job= display ID, so the page drops the parameter only for a valid landing. */
  readonly validLanding = signal<string | null>(null);
  /** The current visible grid columns, provided by the mounted Users page. */
  private columnsSource: (() => readonly UserReportColumn[]) | null = null;
  /** An invalid receipt or a lost answer blocks another send until a new setup opens. */
  private uncertainStart = false;
  /** The last sent body and time, so a double click sends one start even on a fast refusal. */
  private lastSendKey = '';
  private lastSendAt = 0;

  override get profile(): ExportImportProfile<UserExportTypes> {
    return this.userProfile;
  }

  /** The grid columns provider of the mounted Users page. */
  setColumnsSource(source: (() => readonly UserReportColumn[]) | null): void {
    this.columnsSource = source;
  }

  /** A landing read publishes no dialog before its detail passes the export checks. */
  protected override opensWhileReading(): boolean {
    return false;
  }

  /** A reopened setup of the same person and purpose resumes its held start (F4). */
  protected override reconcilesPendingStart(): boolean {
    return true;
  }

  /** A refused or interrupted detail refresh clears the file and its link (F1). */
  protected override discardsDetailOnReadFailure(): boolean {
    return true;
  }

  protected override afterReset(): void {
    this.setup = null;
    this.landingRequest = null;
    this.uncertainStart = false;
    this.importSnapshot = null;
    this.validLanding.set(null);
  }

  protected override onUncertainStart(): void {
    this.uncertainStart = true;
  }

  /** The page opens an export or import job link. Only this requester's job can raise the dialog. */
  openLanding(displayId: string): void {
    if (!jobDisplayIdSchema.safeParse(displayId).success) return;
    if (!displayId.startsWith('EXP-') && !displayId.startsWith('IMP-')) return;
    this.validLanding.set(null);
    this.landingRequest = displayId;
    this.uncertainStart = false;
    if (displayId.startsWith('IMP-')) this.importSnapshot = null;
    this.openJob(displayId);
  }

  /** The page consumed a valid landing. */
  clearLanding(): void {
    this.landingRequest = null;
    this.validLanding.set(null);
  }

  /** The route dropped a job link or the page closed: fence its reads and dismiss it (F5). */
  abandonLanding(): void {
    if (this.landingRequest === null && this.validLanding() === null) return;
    this.landingRequest = null;
    this.validLanding.set(null);
    this.dismissView();
  }

  /**
   * The Users page ended: close its dialog view and fence its reads, including grid-started
   * work. Accepted jobs stay in the tab for an explicit reopen (S5-F2 F5).
   */
  leaveView(): void {
    this.landingRequest = null;
    this.validLanding.set(null);
    this.setup = null;
    this.dismissView();
  }

  /** Close the shown dialog without releasing this tab's retained jobs (S5-F2 F5). */
  private dismissView(): void {
    this.close();
    this.job.set(null);
    this.displayId.set(null);
    this.loading.set(false);
    this.error.set('');
    this.submitError.set('');
  }

  /** Export opens the setup of the selection, or this tab's own edit export. */
  override openExport(
    count: number,
    columns: readonly UserReportColumn[] = [],
  ): void {
    if (!this.mayOpen(count)) return;
    this.validLanding.set(null);
    this.landingRequest = null;
    this.uncertainStart = false;
    this.setup = this.capture('edit', count, columns);
    super.openExport(count, columns);
  }

  /** Reports opens the setup of the visible grid columns, or this tab's own report. */
  override openReport(
    count: number,
    columns: readonly UserReportColumn[],
  ): void {
    if (!this.mayOpen(count) || columns.length === 0) return;
    this.validLanding.set(null);
    this.landingRequest = null;
    this.uncertainStart = false;
    this.setup = this.capture('report', count, columns);
    super.openReport(count, columns);
  }

  /** One start for a repeated click, whether the first answer succeeds or refuses. */
  override async submit(request: UserExportRequest): Promise<boolean> {
    const key = JSON.stringify(request);
    const now = Date.now();
    if (key === this.lastSendKey && now - this.lastSendAt < 700) return false;
    const pending = super.submit(request);
    if (this.submitting()) {
      this.lastSendKey = key;
      this.lastSendAt = now;
    }
    return pending;
  }

  /** A closed setup drops the click window, so a deliberate reopen can start again. */
  override close(): void {
    this.lastSendKey = '';
    this.lastSendAt = 0;
    super.close();
  }

  /** The three export rights, the connection, the selection and the visible request hold. */
  protected override beforeSubmit(request: UserExportRequest): string | null {
    const setup = this.setup;
    if (!setup) return '';
    if (this.uncertainStart) return '';
    const session = this.account.session();
    if (this.account.interrupted?.() || !session)
      return USER_EXPORT_SESSION_ENDED_TEXT;
    if (session.identity.id !== setup.personId)
      return USER_EXPORT_SESSION_ENDED_TEXT;
    if (session.identity.permissionVersion !== setup.permissionVersion)
      return USER_EXPORT_PERMISSION_DENIED_TEXT;
    if (this.users.offline())
      return this.purpose() === 'report'
        ? USER_EXPORT_OFFLINE_REPORT_TEXT
        : USER_EXPORT_OFFLINE_EXPORT_TEXT;
    const sync = this.users.sync();
    const customerId = sync?.customerId ?? null;
    if (!customerId) return USER_EXPORT_CONNECTION_REQUIRED_TEXT;
    if (!this.rightsNow()) return USER_EXPORT_PERMISSION_DENIED_TEXT;
    if (
      customerId !== setup.customerId ||
      (sync?.generation ?? -1) !== setup.generation
    )
      return USER_EXPORT_CONNECTION_CHANGED_TEXT;
    if (this.connectionKey() !== setup.connectionKey)
      return USER_EXPORT_CONNECTION_CHANGED_TEXT;
    if (
      this.users.selectionTab !== setup.tabId ||
      this.users.selection.revision() !== setup.selectionRevision ||
      this.users.selectedCount() !== setup.selectionCount ||
      this.count() !== setup.count
    )
      return USER_EXPORT_SELECTION_EXPIRED_TEXT;
    if (this.users.selectedCount() <= 0)
      return USER_EXPORT_NOTHING_SELECTED_TEXT;
    if (setup.count <= 0 || this.count() <= 0)
      return USER_EXPORT_NOTHING_SELECTED_TEXT;
    if (this.count() > USER_EXPORT_USER_LIMIT)
      return this.profile.texts.limit(this.count(), this.purpose());
    if (
      request.gridId !== USER_GRID_ID ||
      request.tabId !== setup.tabId ||
      request.purpose !== setup.purpose
    )
      return '';
    const currentSort = sortKeyOf(this.users.view().sort);
    if (
      sortKeyOf(request.sort) !== setup.sortKey ||
      currentSort !== setup.sortKey ||
      sortKeyOf(this.sourceSort()) !== setup.sortKey
    )
      return USER_EXPORT_SELECTION_EXPIRED_TEXT;
    if (request.purpose === 'edit') {
      if (request.columns.length !== 0) return '';
    } else {
      if (
        request.columns.length === 0 ||
        request.columns.length > USER_REPORT_COLUMN_LIMIT
      )
        return USER_EXPORT_CATEGORY_CHANGED_TEXT;
      if (!sameColumns(request.columns, setup.columns))
        return USER_EXPORT_CATEGORY_CHANGED_TEXT;
      const currentColumns = this.columnsSource?.() ?? null;
      if (
        currentColumns === null ||
        currentColumns.length === 0 ||
        !sameColumns(currentColumns, setup.columns)
      )
        return USER_EXPORT_CATEGORY_CHANGED_TEXT;
      if (
        attributeSignatureOf(this.users.attributes()) !==
        setup.attributeSignature
      )
        return USER_EXPORT_CATEGORY_CHANGED_TEXT;
      if (!this.validColumns(request.columns))
        return USER_EXPORT_CATEGORY_CHANGED_TEXT;
    }
    return userExportRequestSchema.safeParse(request).success ? null : '';
  }

  /** The Users page import setup takes the person and connection of the open import. */
  override openImport(): void {
    if (!this.importSnapshot) this.importSnapshot = this.captureImport();
    // A reopened report shows no row, link or plan button before a current read passes. Its
    // selected tab and page stay, and the current read reconciles that screen (R5).
    if (this.activeImport()) this.hideImportView();
    super.openImport();
  }

  override importAgain(): void {
    super.importAgain();
    this.importSnapshot = this.captureImport();
  }

  override done(): void {
    super.done();
    this.importSnapshot = null;
  }

  /** Before each user import send: person, permission version, the three rights, online, connection. */
  protected override beforeImportSend(kind: string): string | null {
    let snapshot = this.importSnapshot ?? this.captureImport();
    const session = this.account.session();
    if (this.account.interrupted?.() || !session)
      return userImportSessionEndedText();
    if (session.identity.id !== snapshot.personId)
      return userImportSessionEndedText();
    if (session.identity.permissionVersion !== snapshot.permissionVersion)
      return userImportPermissionDeniedText();
    if (this.users.offline()) return userImportOfflineText(kind);
    const sync = this.users.sync();
    if (!sync?.customerId) return USER_IMPORT_CONNECT_TEXT;
    if (!snapshot.customerId) {
      // The setup opened before the customer read answered. Take the connection now that it
      // exists, so the person is not blocked by an empty snapshot.
      snapshot = this.captureImport();
      this.importSnapshot = snapshot;
    }
    if (!this.importRightsNow()) return userImportPermissionDeniedText();
    if (
      sync.customerId !== snapshot.customerId ||
      sync.generation !== snapshot.generation ||
      this.connectionKey() !== snapshot.connectionKey
    )
      return USER_IMPORT_CONNECTION_CHANGED_TEXT;
    return null;
  }

  /** A failed import read keeps no link or plan button; 403, 404 and scope-changed drop the rows. */
  protected override importDetailRefused(
    status: number | null,
    reason: string | null,
  ): void {
    if (
      status === 403 ||
      status === 404 ||
      (status === 409 && reason === 'scope-changed')
    ) {
      this.clearImportView();
      this.job.set(null);
      return;
    }
    // A network fault keeps the rows with its sentence, but no link or plan button.
    this.clearImportViewRows(false);
  }

  private clearImportViewRows(clear: boolean): void {
    this.detailFresh.set(false);
    if (!clear) return;
    this.clearImportView();
  }

  /** A published detail is this person's user export or user import validation. */
  protected override acceptDetail(
    detail: JobDetail,
    displayId: string,
  ): boolean {
    if (displayId.startsWith('IMP-'))
      return this.acceptImportDetail(detail, displayId);
    if (displayId.startsWith('EXP-'))
      return this.acceptExportDetail(detail, displayId);
    return false;
  }

  /** Accept an import detail only for the requested IMP ID, action, user entity, requester and csv. */
  private acceptImportDetail(detail: JobDetail, displayId: string): boolean {
    const session = this.account.session();
    if (!session) return false;
    if (detail.displayId !== displayId) return false;
    if (detail.action !== 'validate-user-import') return false;
    if (detail.entityType !== 'user') return false;
    if (detail.requestedBy.id !== session.identity.id) return false;
    if (detail.importSource?.sourceType !== 'csv') return false;
    if (!this.importSnapshot || !this.importSnapshot.customerId)
      this.importSnapshot = this.captureImport();
    if (this.landingRequest === displayId) this.validLanding.set(displayId);
    return true;
  }

  private captureImport(): {
    personId: string;
    permissionVersion: number;
    customerId: string;
    generation: number;
    connectionKey: string | null;
  } {
    const session = this.account.session();
    return {
      personId: session?.identity.id ?? '',
      permissionVersion: session?.identity.permissionVersion ?? 0,
      customerId: this.users.sync()?.customerId ?? '',
      generation: this.users.sync()?.generation ?? -1,
      connectionKey: this.connectionKey(),
    };
  }

  private importRightsNow(): boolean {
    return (
      covered(this.account, 'users:read') &&
      covered(this.account, 'users:write') &&
      covered(this.account, 'users:bulk-actions')
    );
  }

  /** An export detail is this person's user export, of the expected purpose and CSV facts. */
  private acceptExportDetail(detail: JobDetail, displayId: string): boolean {
    const session = this.account.session();
    if (!session) return false;
    if (detail.displayId !== displayId) return false;
    if (detail.action !== 'export-users') return false;
    if (detail.entityType !== 'user') return false;
    if (detail.requestedBy.id !== session.identity.id) return false;
    const summary = detail.exportSummary;
    if (!summary) return false;
    if (summary.purpose !== 'edit' && summary.purpose !== 'report')
      return false;
    const expected = this.expectedPurpose(displayId);
    if (expected !== null && summary.purpose !== expected) return false;
    // A user export writes one CSV file and never runs a Sheet phase (S5-F2 F6).
    if (detail.phase?.name === 'create-sheet') return false;
    const file = detail.exportFile;
    if (file) {
      if (file.format !== 'csv') return false;
      if (file.sheetUrl !== null) return false;
      if (file.expiresAt !== null) return false;
      if (file.sizeBytes === null) return false;
      if (
        detail.status !== 'completed' &&
        detail.status !== 'completed-with-errors'
      )
        return false;
    }
    if (this.landingRequest === displayId) this.validLanding.set(displayId);
    return true;
  }

  /** A refused landing or read clears every detail and link and raises no dialog. */
  protected override refuseDetail(): void {
    this.close();
    this.job.set(null);
    this.displayId.set(null);
    this.loading.set(false);
    this.error.set('');
    this.submitError.set('');
    this.landingRequest = null;
    this.validLanding.set(null);
  }

  /** The rights that the user export requires at open and again before submit. */
  private mayOpen(count: number): boolean {
    if (count <= 0) return false;
    if (this.users.offline()) return false;
    if (!this.users.sync()?.customerId) return false;
    return this.rightsNow();
  }

  private rightsNow(): boolean {
    if (!this.users.sync()?.customerId) return false;
    return (
      covered(this.account, 'users:read') &&
      covered(this.account, 'users:bulk-actions') &&
      covered(this.account, 'users:export')
    );
  }

  private capture(
    purpose: JobExportPurpose,
    count: number,
    columns: readonly UserReportColumn[],
  ): ExportSetupSnapshot {
    const session = this.account.session();
    return {
      personId: session?.identity.id ?? '',
      permissionVersion: session?.identity.permissionVersion ?? 0,
      customerId: this.users.sync()?.customerId ?? '',
      generation: this.users.sync()?.generation ?? -1,
      connectionKey: this.connectionKey(),
      selectionRevision: this.users.selection.revision(),
      selectionCount: this.users.selectedCount(),
      tabId: this.users.selectionTab,
      sortKey: sortKeyOf(this.users.view().sort),
      purpose,
      count,
      columns: purpose === 'report' ? columns.slice() : [],
      attributeSignature: attributeSignatureOf(this.users.attributes()),
    };
  }

  private sourceSort(): { readonly field: string; readonly direction: string } {
    return this.users.view().sort;
  }

  private connectionKey(): string | null {
    const connection = this.injector.get(ConnectionStore).connection();
    return connection
      ? `${connection.customerId}:${connection.generation}`
      : null;
  }

  private expectedPurpose(displayId: string): JobExportPurpose | null {
    const active = this.activeJobs();
    if (active.edit?.displayId === displayId) return 'edit';
    if (active.report?.displayId === displayId) return 'report';
    return null;
  }

  private validColumns(columns: readonly UserReportColumn[]): boolean {
    const attributes = new Set(
      this.users.attributes().map((attribute) => attribute.id),
    );
    const seen = new Set<string>();
    for (const column of columns) {
      const parsed = userReportColumnSchema.safeParse(column);
      if (!parsed.success) return false;
      if (seen.has(column)) return false;
      seen.add(column);
      if (column.startsWith('attr:') && !attributes.has(column)) return false;
    }
    return columns.length > 0;
  }
}
