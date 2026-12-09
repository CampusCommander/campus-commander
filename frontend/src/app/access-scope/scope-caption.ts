import { Component, computed, inject, input } from '@angular/core';
import type { AssetAction } from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import { AccessMeStore } from './access-me.store';
import { coverageOf } from './asset-coverage';

/**
 * The access caption of a scoped person (M1 A, notes choices 5 and 20).
 *
 * It sits under the subtitle inside the page header and reads `Your access: <collection>`.
 * It is a state line, not a note: it explains no control and adds no line above a grid.
 * It renders nothing while the names are empty, and nothing for coverage `all`.
 */
@Component({
  selector: 'app-scope-caption',
  template: `
    @if (visible() && joined(); as names) {
      <p class="scope-line">
        <span class="material-symbols-outlined" aria-hidden="true"
          >visibility_lock</span
        >
        <span
          >Your access: <strong>{{ names }}</strong></span
        >
      </p>
    }
  `,
  styles: `
    .scope-line {
      display: flex;
      align-items: center;
      gap: var(--cc-space-xs);
      margin: var(--cc-space-xs) 0 0;
      color: var(--cc-text-secondary);
    }
    .scope-line .material-symbols-outlined {
      color: var(--cc-text-secondary);
      font-size: 18px;
    }
    .scope-line strong {
      color: var(--cc-text-primary);
      font-weight: 500;
    }
  `,
})
export class ScopeCaption {
  private readonly auth = inject(AuthStore);
  private readonly me = inject(AccessMeStore);
  /** The read actions of the page. The caption shows when one of them is scoped. */
  readonly actions = input.required<readonly AssetAction[]>();

  protected readonly visible = computed(() =>
    this.actions().some((action) => coverageOf(this.auth, action) === 'scoped'),
  );
  protected readonly joined = computed(() => this.me.names().join(', '));

  constructor() {
    this.me.ensure();
  }
}
