import { ChangeDetectionStrategy, Component, input } from '@angular/core';

/**
 * The contextual help aside of the Roles and Access assignments pages and their dialogs
 * (S1-F1 Scope item 8). The page and the dialog each own a disclosure control; this pane
 * draws the sourced text only.
 */
@Component({
  selector: 'app-access-help',
  templateUrl: './access-help.html',
  styleUrl: './access-help.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AccessHelp {
  readonly titleId = input.required<string>();
  readonly title = input.required<string>();
  readonly intro = input.required<string>();
  readonly rules = input.required<readonly string[]>();
}
