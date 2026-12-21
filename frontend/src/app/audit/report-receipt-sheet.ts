import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { CdkTrapFocus } from '@angular/cdk/a11y';
import { MatButtonModule } from '@angular/material/button';
import { Router } from '@angular/router';
import type { AuditReportReceipt } from '@campus/application-contracts';
import {
  RECEIPT_HEADING,
  RECEIPT_NEXT_STEP,
  receiptSubtitle,
} from '../jobs/job-receipt-messages';

/** The created report job and the history total that the receipt names. */
export interface ReportReceiptView {
  readonly receipt: AuditReportReceipt;
  readonly title: string;
  readonly total: number;
}

/** "<N> jobs" with the singular form. */
export function jobCountText(count: number): string {
  return `${count.toLocaleString('en-US')} ${count === 1 ? 'job' : 'jobs'}`;
}

/** "<title> · <N> jobs. The report file is not ready yet." (Build ruling 7). */
export function reportReceiptLine(title: string, total: number): string {
  return `${title} · ${jobCountText(total)}. The report file is not ready yet.`;
}

/**
 * The one-step receipt of the Create report action (Build ruling 7, R15). It shows no stepper,
 * keeps the shared bulk sheet chrome, and sends View job to the job page.
 */
@Component({
  selector: 'app-report-receipt-sheet',
  imports: [CdkTrapFocus, MatButtonModule],
  templateUrl: './report-receipt-sheet.html',
  styleUrls: ['../devices/bulk-action-sheet.css', './report-receipt-sheet.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ReportReceiptSheet {
  readonly open = input.required<boolean>();
  readonly report = input<ReportReceiptView | null>(null);
  readonly closed = output<void>();

  private readonly router = inject(Router);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);
  private readonly width = signal(globalThis.innerWidth ?? 1024);
  private readonly resize = () => this.width.set(globalThis.innerWidth);
  private readonly sheetTitle =
    viewChild<ElementRef<HTMLElement>>('sheetTitle');
  /** Below 600 px the sheet is a modal with a trap and a scrim, as the bulk sheet. */
  protected readonly modal = computed(() => this.width() < 600);
  protected readonly RECEIPT_HEADING = RECEIPT_HEADING;
  protected readonly RECEIPT_NEXT_STEP = RECEIPT_NEXT_STEP;
  protected readonly subtitle = computed(() => {
    const report = this.report();
    if (!report) return '';
    // A created report job starts as Accepted; the start answer holds only jobId and displayId.
    return receiptSubtitle({
      displayId: report.receipt.displayId,
      status: 'accepted',
    });
  });
  protected readonly countLine = computed(() => {
    const report = this.report();
    return report ? reportReceiptLine(report.title, report.total) : '';
  });

  constructor() {
    globalThis.addEventListener?.('resize', this.resize);
    this.destroyRef.onDestroy(() => {
      globalThis.removeEventListener?.('resize', this.resize);
    });
    effect(() => {
      if (this.open()) {
        afterNextRender(() => this.sheetTitle()?.nativeElement.focus(), {
          injector: this.injector,
        });
      }
    });
  }

  protected requestClose(): void {
    this.closed.emit();
  }

  /** A click on the scrim dismisses the modal sheet only. */
  protected dismiss(): void {
    if (this.modal()) this.requestClose();
  }

  protected viewJob(): void {
    const displayId = this.report()?.receipt.displayId;
    if (!displayId) return;
    void this.router.navigate(['/jobs', displayId]);
  }
}
