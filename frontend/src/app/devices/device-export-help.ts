import {
  ChangeDetectionStrategy,
  Component,
  computed,
  input,
  output,
} from '@angular/core';
import { MatButtonToggleModule } from '@angular/material/button-toggle';
import { HELP_TITLE, type ExportHelpTopic } from './device-export-messages';
import type { HelpTopic } from './export-import-profile';

/**
 * The docked help pane of states 06, 07, 11, and 13 to 15. The profile of the grid holds the
 * topics, and the dialog owns the shown topic. This pane only shows them.
 */
@Component({
  selector: 'app-device-export-help',
  imports: [MatButtonToggleModule],
  templateUrl: './device-export-help.html',
  styleUrl: './device-export-help.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DeviceExportHelp {
  readonly topics = input.required<readonly HelpTopic[]>();
  readonly topic = input.required<ExportHelpTopic>();
  readonly topicChange = output<ExportHelpTopic>();

  protected readonly HELP_TITLE = HELP_TITLE;
  protected readonly blocks = computed(
    () => this.topics().find(({ id }) => id === this.topic())?.blocks ?? [],
  );

  protected setTopic(value: unknown): void {
    const topic = this.topics().find(({ id }) => id === value);
    if (topic) this.topicChange.emit(topic.id);
  }
}
