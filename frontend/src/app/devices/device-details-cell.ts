import {
  Component,
  DestroyRef,
  afterNextRender,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { MatTooltip, MatTooltipModule } from '@angular/material/tooltip';
import type { ICellRendererAngularComp } from 'ag-grid-angular';
import type { ICellRendererParams, IRowNode } from 'ag-grid-community';
import type { DeviceRow } from '@campus/application-contracts';
import {
  STALE_MARKER_SHOW_DELAY_MS,
  STALE_MARKER_TEXT,
  alignStaleShimmerPhase,
  bindStaleCellTooltip,
  isStaleRow,
  staleMarkerLabel,
} from '../entity-kit/stale-marker';

export interface DeviceDetailsCellParams
  extends ICellRendererParams<DeviceRow> {
  onDetails(row: DeviceRow, node: IRowNode<DeviceRow>): void;
}

/** GRID-03 details icon. Selection and editing stay separate from detail navigation. */
@Component({
  selector: 'app-device-details-cell',
  imports: [MatTooltipModule],
  template: `
    @if (!group()) {
      <div
        class="details-host"
        [matTooltip]="tooltipText()"
        [matTooltipShowDelay]="showDelay"
        matTooltipPosition="below"
        matTooltipClass="cc-stale-tooltip"
      >
        <button
          type="button"
          class="details-action"
          [attr.aria-label]="label()"
          [attr.title]="stale() ? null : label()"
          (click)="activate()"
        >
          <span class="material-symbols-outlined" aria-hidden="true">{{
            stale() ? 'sync' : 'visibility'
          }}</span>
        </button>
      </div>
    }
  `,
  styles: `
    :host {
      position: absolute;
      inset: 0;
    }
    .details-host {
      display: flex;
      width: 100%;
      height: 100%;
      align-items: center;
      justify-content: center;
    }
    .details-action {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 24px;
      min-height: 24px;
      padding: 0;
      border: 0;
      background: transparent;
      color: var(--cc-text-link);
      cursor: pointer;
    }
  `,
})
export class DeviceDetailsCell implements ICellRendererAngularComp {
  private readonly params = signal<DeviceDetailsCellParams | null>(null);
  private readonly destroyRef = inject(DestroyRef);
  private readonly tooltip = viewChild(MatTooltip);
  /** Group rows have no device to open. */
  protected readonly group = computed(() => !!this.params()?.node.group);
  protected readonly showDelay = STALE_MARKER_SHOW_DELAY_MS;
  protected readonly stale = computed(() => isStaleRow(this.params() ?? {}));
  protected readonly tooltipText = computed(() =>
    this.stale() ? STALE_MARKER_TEXT : '',
  );
  protected readonly label = computed(() => {
    const data = this.params()?.data;
    return data
      ? staleMarkerLabel(
          `Open details for ${data.serialNumber || data.deviceId}`,
          this.stale(),
        )
      : 'Open details';
  });

  constructor() {
    // The renderer view holds the tooltip host; the cell binding needs both.
    afterNextRender(() => {
      bindStaleCellTooltip({
        cell: this.params()?.eGridCell,
        tooltip: this.tooltip(),
        destroyRef: this.destroyRef,
      });
    });
  }

  agInit(params: DeviceDetailsCellParams): void {
    this.params.set(params);
    this.alignPhase(params);
  }

  refresh(params: DeviceDetailsCellParams): boolean {
    this.params.set(params);
    this.alignPhase(params);
    return true;
  }

  protected activate(): void {
    const params = this.params();
    if (params?.data && !params.node.group)
      params.onDetails(params.data, params.node);
  }

  private alignPhase(params: DeviceDetailsCellParams): void {
    if (isStaleRow(params)) alignStaleShimmerPhase(params.eGridCell);
  }
}
