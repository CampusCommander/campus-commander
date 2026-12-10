import { Component, computed, inject } from '@angular/core';
import { DatePipe } from '@angular/common';
import { countLabel } from '../count-label';
import { DevicesStore } from './devices.store';
import { entitySelectionScope } from '../entity-kit/entity-selection';
import { deviceDescriptor } from './device-descriptor';

/** Counts, freshness, and selection scope in the grid status bar (GRID-01, SELECT-01). */
@Component({
  selector: 'app-device-status-panel',
  imports: [DatePipe],
  template: `
    <div class="status" aria-live="polite">
      @if (store.page(); as page) {
        <p>
          {{
            countLabel(
              store.pendingMatching() ?? page.matching,
              'matching device',
              'matching devices'
            )
          }}
          · {{ count(page.total) }} in
          {{ store.scoped() ? 'your access' : 'district' }}
        </p>
        <p>
          @if (store.offline()) {
            Cached inventory: {{ page.observedAt | date: 'MMM d, h:mm a' }} ·
            Connection unavailable
          } @else if (store.sync()?.stale) {
            Stale inventory · Last complete observation
            {{ page.observedAt | date: 'MMM d, h:mm a' }} · Refresh required
          } @else {
            Inventory observed {{ page.observedAt | date: 'MMM d, h:mm a' }}
          }
        </p>
      } @else {
        <p>Loading devices…</p>
      }
      @if (scope(); as text) {
        <p>{{ text }}</p>
      }
      @if (store.refreshStatus(); as text) {
        <p class="refresh-status">{{ text }}</p>
      }
      @if (store.groupLimit()) {
        <p>
          Open groups list their first 1,000 devices. Add a filter to see the
          rest.
        </p>
      }
    </div>
  `,
  styles: `
    .status {
      display: flex;
      flex-wrap: wrap;
      gap: var(--cc-space-md);
      color: var(--cc-text-secondary);
    }
    p {
      margin: 0;
    }
    .refresh-status {
      color: var(--cc-text-primary);
    }
  `,
})
export class DeviceStatusPanel {
  protected readonly store = inject(DevicesStore);
  protected readonly scope = computed(() =>
    entitySelectionScope(deviceDescriptor, this.store.selection.spec()),
  );

  protected readonly countLabel = countLabel;

  protected count(value: number): string {
    return value.toLocaleString('en-US');
  }
}
