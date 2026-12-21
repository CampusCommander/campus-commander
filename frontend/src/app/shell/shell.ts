import {
  Component,
  effect,
  inject,
  OnDestroy,
  OnInit,
  signal,
} from '@angular/core';
import { DOCUMENT } from '@angular/common';
import {
  Router,
  RouterLink,
  RouterLinkActive,
  RouterOutlet,
} from '@angular/router';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatMenuModule } from '@angular/material/menu';
import { AuthStore } from '../auth.store';
import { CustomerStore } from '../customer-settings/customer.store';
import { ConnectionStore } from '../google-connection/connection.store';
import { DevicesStore } from '../devices/devices.store';
import { UsersStore } from '../users/users.store';
import { GoogleHealthStore } from '../google-connection/health.store';
import { DiagnosticsStore } from '../diagnostics/diagnostics.store';
import { schoolsReadable } from '../schools/schools.store';
import { JobActivity } from '../jobs/job-activity';
import { auditReadable } from '../audit/audit-fields';
import { jobsActivityReadable, jobsReadable } from '../jobs/jobs.store';
import { jobSettingsReadable } from '../job-settings/job-settings.store';

@Component({
  selector: 'app-shell',
  imports: [
    RouterLink,
    RouterLinkActive,
    RouterOutlet,
    MatButtonModule,
    MatIconModule,
    MatMenuModule,
    JobActivity,
  ],
  templateUrl: './shell.html',
  styleUrl: './shell.css',
})
export class Shell implements OnInit, OnDestroy {
  protected readonly auth = inject(AuthStore);
  protected readonly schoolsReadable = () => schoolsReadable(this.auth);
  protected readonly jobsReadable = () => jobsReadable(this.auth);
  protected readonly auditReadable = () => auditReadable(this.auth);
  // The activity menu keeps the Jobs gate: its seen marker writes through cc.job_reader.
  protected readonly jobsActivityReadable = () =>
    jobsActivityReadable(this.auth);
  protected readonly jobSettingsReadable = () => jobSettingsReadable(this.auth);
  protected readonly customer = inject(CustomerStore);
  protected readonly connection = inject(ConnectionStore);
  protected readonly devices = inject(DevicesStore);
  protected readonly users = inject(UsersStore);
  protected readonly router = inject(Router);
  protected readonly diagnostics = inject(DiagnosticsStore);
  protected readonly googleHealth = inject(GoogleHealthStore);
  protected readonly preferenceError = signal<string | null>(null);
  private readonly document = inject(DOCUMENT);
  constructor() {
    effect(() => {
      const theme = this.auth.session()?.identity.preferences.theme ?? 'system';
      this.document.documentElement.dataset['theme'] = theme;
    });
  }
  ngOnInit() {
    // The store enforces diagnostics:read. Watching for the shell lifetime means a
    // session that resumes with the permission starts the reads without a remount.
    this.diagnostics.watch();
  }
  ngOnDestroy() {
    this.diagnostics.unwatch();
  }
  protected focusGoogleHealth(event: MouseEvent) {
    if (
      event.button !== 0 ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    this.document.getElementById('google-health-title')?.focus();
  }
  protected async toggleNavigation() {
    const preferences = this.auth.session()?.identity.preferences;
    if (!preferences) return;
    try {
      await this.auth.savePreferences({
        ...preferences,
        navigationCollapsed: !preferences.navigationCollapsed,
      });
      this.preferenceError.set(null);
    } catch {
      this.preferenceError.set(
        'Your navigation preference was not saved. Retry.',
      );
    }
  }
  protected async theme(theme: 'system' | 'light' | 'dark') {
    const preferences = this.auth.session()?.identity.preferences;
    if (!preferences) return;
    try {
      await this.auth.savePreferences({ ...preferences, theme });
      this.preferenceError.set(null);
    } catch {
      this.preferenceError.set('Your theme preference was not saved. Retry.');
    }
  }
}
