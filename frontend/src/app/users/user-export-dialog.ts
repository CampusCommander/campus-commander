import {
  ChangeDetectionStrategy,
  Component,
  computed,
  input,
  output,
} from '@angular/core';
import type { UserExportRequest } from '@campus/application-contracts';
import { ExportImportDialog } from '../devices/device-export-import-dialog';
import { ExportImportStore } from '../devices/device-export-import.store';
import { USER_GRID_ID } from './user-descriptor';
import { UserExportStore } from './user-export.store';
import type { UserExportTypes } from './user-export-profile';

/** The Export and Reports dialog of the Users grid: the shared dialog with its own store. */
@Component({
  selector: 'app-user-export-dialog',
  imports: [ExportImportDialog],
  template: `<app-export-import-dialog
    [source]="source()"
    (closed)="closed.emit()"
  />`,
  providers: [{ provide: ExportImportStore, useExisting: UserExportStore }],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class UserExportDialog {
  /** The tab whose selection the request names. */
  readonly tabId = input.required<string>();
  /** The grid sort of the export request. */
  readonly sort = input.required<UserExportRequest['sort']>();
  /** The dialog closed. The page returns focus and drops a spent job link. */
  readonly closed = output<void>();

  protected readonly source = computed<UserExportTypes['source']>(() => ({
    gridId: USER_GRID_ID,
    tabId: this.tabId(),
    sort: this.sort(),
  }));
}
