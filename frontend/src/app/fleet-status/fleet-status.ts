import {
  Component,
  OnDestroy,
  OnInit,
  computed,
  inject,
  signal,
} from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatTableModule } from '@angular/material/table';
import { RouterLink } from '@angular/router';
import { countLabel } from '../count-label';
import { freshnessBanner } from '../devices/device-freshness';
import {
  syncFailureText,
  telemetryFailureText,
} from '../devices/device-fields';
import { formatTimestamp } from '../jobs/job-fields';
import {
  batteryRows,
  contactRows,
  fleetCount,
  orgUnitRows,
  type FleetCountRow,
} from './fleet-status-rows';
import { FleetStatusStore } from './fleet-status.store';
import { fleetAge } from './fleet-status-time';

/** One number and its age, as a section meta line reads it. */
interface SectionMeta {
  total: string;
  noData: string;
  observed: string;
  exact: string;
  label: string;
}

@Component({
  selector: 'app-fleet-status',
  imports: [RouterLink, MatButtonModule, MatIconModule, MatTableModule],
  templateUrl: './fleet-status.html',
  styleUrl: './fleet-status.css',
})
export class FleetStatusPage implements OnInit, OnDestroy {
  protected readonly store = inject(FleetStatusStore);
  /** The two columns of every section count table. */
  protected readonly columns = ['label', 'count'];
  /** The organization units that are open. The root starts open, so one level shows. */
  protected readonly open = signal<ReadonlySet<string>>(new Set(['/']));

  protected readonly sync = this.store.sync;
  protected readonly answer = this.store.answer;
  protected readonly published = computed(() => !!this.sync()?.observedAt);
  protected readonly running = computed(
    () => this.sync()?.status === 'running',
  );
  protected readonly failed = computed(() => this.sync()?.status === 'failed');
  /** A failed sync reads stale too, as the frame 06 sections show (UI-06). */
  protected readonly stale = computed(
    () => !!this.sync()?.stale || this.failed(),
  );
  protected readonly age = computed(() =>
    fleetAge(this.sync()?.observedAt ?? null),
  );
  protected readonly exact = computed(() => {
    const observedAt = this.sync()?.observedAt;
    return observedAt ? formatTimestamp(observedAt) : '';
  });
  protected readonly failureText = computed(() =>
    syncFailureText(this.sync()?.failure ?? null),
  );
  protected readonly telemetryText = computed(() =>
    telemetryFailureText(this.sync()?.telemetryFailure ?? null),
  );
  /** The built stale banner of the Devices page, for a failed full sync. */
  protected readonly banner = computed(() =>
    this.failed()
      ? freshnessBanner({
          stale: 0,
          matching: 0,
          refreshing: false,
          jobFailure: '',
          syncFailure: this.failureText(),
          syncFailed: true,
        })
      : null,
  );

  protected readonly ouRows = computed(() => {
    const answer = this.answer();
    return answer ? orgUnitRows(answer, this.open()) : [];
  });
  protected readonly contactRows = computed(() => {
    const answer = this.answer();
    return answer ? contactRows(answer) : [];
  });
  protected readonly batteryRows = computed(() => {
    const answer = this.answer();
    return answer ? batteryRows(answer) : [];
  });
  protected readonly ouMeta = computed(() =>
    this.meta(this.answer()?.devices?.population ?? 0, 0),
  );
  protected readonly contactMeta = computed(() =>
    this.meta(this.answer()?.contact?.noRecentContact ?? 0, 0),
  );
  protected readonly batteryMeta = computed(() =>
    this.meta(
      this.answer()?.devices?.population ?? 0,
      (this.answer()?.battery?.noReport ?? 0) +
        (this.answer()?.battery?.unavailable ?? 0),
    ),
  );

  protected readonly count = fleetCount;
  protected readonly trackRow = (_index: number, row: FleetCountRow): string =>
    row.key;

  /**
   * The FS1a link function answers a complete `/devices?filters=…` URL. The router needs the
   * path and the parsed query, so a link keeps the same target without a page load.
   */
  protected linkPath(link: string): string {
    const query = link.indexOf('?');
    return query < 0 ? link : link.slice(0, query);
  }

  protected linkQuery(link: string): Record<string, string> {
    const query = link.indexOf('?');
    if (query < 0) return {};
    return Object.fromEntries(new URLSearchParams(link.slice(query + 1)));
  }

  ngOnInit(): void {
    void this.store.init();
  }

  ngOnDestroy(): void {
    this.store.leave();
  }

  /** Opens or closes one organization unit. The toggle keeps focus (UI-09). */
  protected toggle(path: string): void {
    this.open.update((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }

  protected refresh(): void {
    // A disabled interactive button still fires its handler.
    if (this.store.refreshPending()) return;
    void this.store.refreshAll();
  }

  protected retry(): void {
    this.store.retry();
  }

  private meta(total: number, noData: number): SectionMeta {
    return {
      total: countLabel(total, 'device', 'devices'),
      noData: `No data ${fleetCount(noData)}`,
      observed: `Observed ${this.age()}`,
      exact: this.exact(),
      label: `Observed ${this.age()}. ${this.exact()}`,
    };
  }
}
