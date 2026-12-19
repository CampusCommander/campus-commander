import {
  Injectable,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import {
  jobSettingsStateSchema,
  type JobSettingsState,
} from '@campus/application-contracts';
import { AuthStore } from '../auth.store';

/** The Job settings navigation item, route, and page need job-settings:read (owner answer JS2). */
export function jobSettingsReadable(
  auth: InstanceType<typeof AuthStore>,
): boolean {
  if (auth.metadata()?.phase !== 3) return false;
  const grants = auth.session()?.identity.grants ?? [];
  return grants.some(
    (grant) =>
      grant.action === 'job-settings:read' &&
      ['platform', 'district'].includes(grant.scope.kind),
  );
}

/**
 * The Job settings page state. A failed read keeps the last state and marks it stale: the page
 * never shows a default value in place of a failed read (UI-08).
 */
@Injectable({ providedIn: 'root' })
export class JobSettingsStore {
  private readonly auth = inject(AuthStore);
  readonly state = signal<JobSettingsState | null>(null);
  readonly loading = signal(false);
  readonly loaded = signal(false);
  readonly stale = signal(true);
  readonly error = signal('');
  readonly readable = computed(() => jobSettingsReadable(this.auth));
  private identity = '';
  private request = 0;

  constructor() {
    effect(() => {
      const session = this.auth.session();
      const identity =
        this.readable() && session
          ? `${session.identity.id}:${session.identity.permissionVersion}:${session.csrfToken}`
          : '';
      if (identity === this.identity) return;
      this.identity = identity;
      this.request += 1;
      this.state.set(null);
      this.loaded.set(false);
      this.loading.set(false);
      this.stale.set(true);
      this.error.set('');
      if (identity) untracked(() => void this.refresh());
    });
  }

  async refresh() {
    if (!this.readable()) return;
    const request = ++this.request;
    const session = this.auth.session()?.csrfToken;
    this.loading.set(true);
    this.error.set('');
    try {
      const response = await this.auth.request('/api/job-settings');
      if (!response.ok) throw new Error();
      const text = await response.text();
      // Nest sends an empty 200 body for a nil answer. The contract reads it as null.
      const result = jobSettingsStateSchema
        .nullable()
        .parse(text === '' ? null : JSON.parse(text));
      if (
        request !== this.request ||
        session !== this.auth.session()?.csrfToken ||
        this.auth.interrupted()
      )
        return;
      this.state.set(result);
      this.loaded.set(true);
      this.stale.set(false);
    } catch {
      if (request !== this.request) return;
      this.stale.set(true);
      this.error.set(
        'Saved job settings are unavailable. Check your connection and access, then refresh.',
      );
    } finally {
      if (request === this.request) this.loading.set(false);
    }
  }
}
