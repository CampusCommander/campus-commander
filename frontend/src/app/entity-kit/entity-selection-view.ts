import type { GridApi } from 'ag-grid-community';
import type {} from '@libregrid/server-side-selection';
import type {
  SelectionOp,
  SelectionSpec,
  ServerSideSelectionProvider,
  SsrmSelectionService,
} from '@libregrid/server-side-selection';

/**
 * What the grid does with Show All Selected once the selection spec answers (DETAIL-01).
 *
 * LibreGrid calls onReady after the first selection resolve and reads the spec on its
 * own schedule. The count is unknown while the spec is undefined, so the grid keeps the
 * wanted view. A count above zero opens the view. A zero count or a failed read shows
 * all records.
 */
export type SelectionViewStep = 'wait' | 'enter' | 'show-all';

export function selectionViewStep(
  spec: SelectionSpec | undefined,
  failed: boolean,
): SelectionViewStep {
  if (failed) return 'show-all';
  // While service.getSpec() is undefined the count is unknown: keep the wanted view.
  if (spec === undefined) return 'wait';
  return spec.selectedCount > 0 ? 'enter' : 'show-all';
}

/** One spec read, as the selection provider reports it to the grid. */
export type SelectionSpecAnswer =
  | { ok: true; spec: SelectionSpec }
  | { ok: false };

type SelectionSpecListener = (answer: SelectionSpecAnswer) => void;

/**
 * Wraps the entity selection provider and reports the latest spec read after LibreGrid
 * stored its answer. The report runs after two microtasks: LibreGrid's own `.then`
 * stores the spec in the first task, and the observer queued in it runs next, so the
 * listener sees the stored spec. A read that a newer read replaced is not reported.
 */
export class SelectionSpecSource implements ServerSideSelectionProvider {
  private latest = 0;
  private readonly listeners = new Set<SelectionSpecListener>();

  constructor(private readonly inner: ServerSideSelectionProvider) {}

  getSpec(params: { gridId: string; tabId: string }): Promise<SelectionSpec> {
    const read = ++this.latest;
    return this.inner.getSpec(params).then(
      (spec) => {
        this.settle(read, { ok: true, spec });
        return spec;
      },
      (error: unknown) => {
        this.settle(read, { ok: false });
        throw error;
      },
    );
  }

  applyOps(params: {
    gridId: string;
    tabId: string;
    ops: SelectionOp[];
  }): Promise<void> {
    return this.inner.applyOps(params);
  }

  resolveSelected(params: {
    gridId: string;
    tabId: string;
    rowIds: string[];
    groupRoutes: string[];
  }): Promise<Record<string, boolean>> {
    return this.inner.resolveSelected(params);
  }

  listen(listener: SelectionSpecListener): void {
    this.listeners.add(listener);
  }

  private settle(read: number, answer: SelectionSpecAnswer): void {
    queueMicrotask(() =>
      queueMicrotask(() => {
        if (read !== this.latest) return;
        for (const listener of [...this.listeners]) listener(answer);
      }),
    );
  }
}

type SelectionViewApi<TRow> = Pick<
  GridApi<TRow>,
  'getGridOption' | 'setGridOption' | 'refreshServerSide'
>;

type ViewState = 'idle' | 'waiting' | 'fallback';

/**
 * The Show All Selected state of one grid across a late selection spec answer
 * (DETAIL-01, SELECT-01). Both grids use this class, so one rule decides the view.
 *
 * The wait ends when the grid closes, when another person signs in, or when the person
 * leaves the view. A late answer then changes nothing and reads no rows.
 */
export class SelectionView<TRow> {
  /** The provider for LibreGrid's ssrmSelection option. */
  readonly provider: SelectionSpecSource;

  private service: SsrmSelectionService | null = null;
  private state: ViewState = 'idle';
  private owner: string | null = null;
  private readonly startPerson: string | null;
  private closed = false;

  constructor(
    provider: ServerSideSelectionProvider,
    private readonly api: () => SelectionViewApi<TRow> | null,
    private readonly person: () => string | null,
  ) {
    this.provider = new SelectionSpecSource(provider);
    this.provider.listen((answer) => this.specAnswered(answer));
    this.startPerson = person();
  }

  /**
   * True while a readiness answer still belongs to this grid and this person.
   * A service that reports ready after the grid closed, or after another person signed in,
   * is obsolete: the grid does not store it, attach it, or wait for its spec.
   */
  acceptsReady(): boolean {
    return !this.closed && this.startPerson === this.person();
  }

  /** The selection service is ready. A wanted view opens after the spec is known. */
  ready(service: SsrmSelectionService, wanted: boolean): void {
    if (!this.acceptsReady()) return;
    this.service = service;
    if (wanted) this.apply(true);
  }

  /** The page wants Show All Selected, or leaves it. */
  apply(wanted: boolean): void {
    if (this.closed) return;
    const service = this.service;
    if (!wanted) {
      const wasWaiting = this.state === 'waiting';
      this.state = 'idle';
      this.owner = null;
      if (service?.isViewActive()) service.exitViewMode();
      else if (wasWaiting || this.optionOn()) this.showAll();
      return;
    }
    if (service?.isViewActive()) {
      this.state = 'idle';
      this.owner = null;
      return;
    }
    // The wait ended on a zero count or a failed read: the grid shows all records.
    if (this.state === 'fallback') return;
    const step = selectionViewStep(service?.getSpec(), false);
    if (step === 'enter' && service) {
      this.state = 'idle';
      this.owner = null;
      service.enterViewMode();
      return;
    }
    if (step === 'show-all') {
      this.state = 'fallback';
      this.owner = null;
      this.showAll();
      return;
    }
    // The count is unknown. Keep the wanted view and wait for the spec answer.
    if (this.state !== 'waiting') this.owner = this.person();
    this.state = 'waiting';
    if (!this.optionOn()) {
      const api = this.api();
      if (api) {
        api.setGridOption('ssrmSelectionViewActive', true);
        api.refreshServerSide();
      }
    }
  }

  /** Another person holds the session now. The wait ends without a view change. */
  personChanged(): void {
    if (this.state === 'waiting' && this.owner !== this.person()) {
      this.state = 'idle';
      this.owner = null;
    }
  }

  /** The grid closed. A late readiness or spec answer changes nothing. */
  cancel(): void {
    this.closed = true;
    this.state = 'idle';
    this.owner = null;
    this.service = null;
  }

  private specAnswered(answer: SelectionSpecAnswer): void {
    if (this.closed || this.state !== 'waiting') return;
    if (this.owner !== this.person()) {
      this.state = 'idle';
      this.owner = null;
      return;
    }
    const service = this.service;
    const spec = answer.ok
      ? service
        ? service.getSpec()
        : answer.spec
      : undefined;
    const step = selectionViewStep(spec, !answer.ok);
    if (step === 'wait') return;
    if (step === 'enter') {
      // Wait for the service when the spec answer arrived before onReady.
      if (!service) return;
      this.state = 'idle';
      this.owner = null;
      service.enterViewMode();
      return;
    }
    this.state = 'fallback';
    this.owner = null;
    this.showAll();
  }

  private optionOn(): boolean {
    return this.api()?.getGridOption('ssrmSelectionViewActive') === true;
  }

  private showAll(): void {
    const api = this.api();
    if (!api || api.getGridOption('ssrmSelectionViewActive') !== true) return;
    api.setGridOption('ssrmSelectionViewActive', false);
    api.refreshServerSide();
  }
}
