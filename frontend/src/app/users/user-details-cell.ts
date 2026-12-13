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
import type { UserRow } from '@campus/application-contracts';
import {
  STALE_MARKER_SHOW_DELAY_MS,
  STALE_MARKER_TEXT,
  alignStaleShimmerPhase,
  bindStaleCellTooltip,
  isStaleRow,
  staleMarkerLabel,
} from '../entity-kit/stale-marker';
import { userName } from './user-fields';

export interface UserDetailsCellParams extends ICellRendererParams<UserRow> {
  onDetails(row: UserRow, node: IRowNode<UserRow>): void;
}

/**
 * GRID-03 details icon of the users grid. The icon opens the user details page.
 *
 * The eye is inline SVG: the icon font painted a stray ellipsis under the glyph in
 * the grid cell, and the control must match the approved screen exactly. A stale row
 * draws a stroke `sync` icon in the same style (STALE-01).
 */
@Component({
  selector: 'app-user-details-cell',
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
          @if (stale()) {
            <svg
              aria-hidden="true"
              focusable="false"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.6"
            >
              <path d="M4.5 12a7.5 7.5 0 0 1 12.8-5.3L19.5 9" />
              <path d="M19.5 4.5V9H15" />
              <path d="M19.5 12a7.5 7.5 0 0 1-12.8 5.3L4.5 15" />
              <path d="M4.5 19.5V15H9" />
            </svg>
          } @else {
            <svg
              aria-hidden="true"
              focusable="false"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.6"
            >
              <path
                d="M2.2 12s3.5-6.2 9.8-6.2S21.8 12 21.8 12s-3.5 6.2-9.8 6.2S2.2 12 2.2 12Z"
              />
              <circle cx="12" cy="12" r="3.1" />
            </svg>
          }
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
    .details-action svg {
      width: 24px;
      height: 24px;
      display: block;
    }
  `,
})
export class UserDetailsCell implements ICellRendererAngularComp {
  private readonly params = signal<UserDetailsCellParams | null>(null);
  private readonly destroyRef = inject(DestroyRef);
  private readonly tooltip = viewChild(MatTooltip);
  protected readonly group = computed(() => !!this.params()?.node.group);
  protected readonly showDelay = STALE_MARKER_SHOW_DELAY_MS;
  protected readonly stale = computed(() => isStaleRow(this.params() ?? {}));
  protected readonly tooltipText = computed(() =>
    this.stale() ? STALE_MARKER_TEXT : '',
  );
  protected readonly label = computed(() => {
    const data = this.params()?.data;
    return data
      ? staleMarkerLabel(`Open details for ${userName(data)}`, this.stale())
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

  agInit(params: UserDetailsCellParams): void {
    this.params.set(params);
    this.alignPhase(params);
  }

  refresh(params: UserDetailsCellParams): boolean {
    this.params.set(params);
    this.alignPhase(params);
    return true;
  }

  protected activate(): void {
    const params = this.params();
    if (params?.data && !params.node.group)
      params.onDetails(params.data, params.node);
  }

  private alignPhase(params: UserDetailsCellParams): void {
    if (isStaleRow(params)) alignStaleShimmerPhase(params.eGridCell);
  }
}
