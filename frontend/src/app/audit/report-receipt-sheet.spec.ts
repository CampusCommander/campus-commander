import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { Router, provideRouter } from '@angular/router';
import { CdkTrapFocus } from '@angular/cdk/a11y';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RECEIPT_HEADING,
  RECEIPT_NEXT_STEP,
} from '../jobs/job-receipt-messages';
import {
  ReportReceiptSheet,
  jobCountText,
  reportReceiptLine,
  type ReportReceiptView,
} from './report-receipt-sheet';

const view: ReportReceiptView = {
  receipt: {
    jobId: '11111111-1111-4111-8111-111111111111',
    displayId: 'RPT-001',
  },
  title: '5CDHZNHYAH',
  total: 5,
};

function setup(report: ReportReceiptView | null = view, open = true) {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({ providers: [provideRouter([])] });
  const router = TestBed.inject(Router);
  const navigate = vi.spyOn(router, 'navigate').mockResolvedValue(true);
  const fixture = TestBed.createComponent(ReportReceiptSheet);
  const closed = vi.fn();
  fixture.componentInstance.closed.subscribe(closed);
  fixture.componentRef.setInput('open', open);
  fixture.componentRef.setInput('report', report);
  fixture.detectChanges();
  const element = fixture.nativeElement as HTMLElement;
  const dialog = () => element.querySelector<HTMLElement>('.bulk-sheet');
  const button = (name: string) =>
    [...element.querySelectorAll('button')].find(
      (candidate) => candidate.textContent?.trim() === name,
    );
  return { fixture, element, dialog, button, navigate, closed };
}

describe('report receipt copy', () => {
  it('counts jobs with a singular form', () => {
    expect(jobCountText(1)).toBe('1 job');
    expect(jobCountText(5)).toBe('5 jobs');
    expect(jobCountText(1284)).toBe('1,284 jobs');
  });

  it('writes the count line with the history total', () => {
    expect(reportReceiptLine('5CDHZNHYAH', 5)).toBe(
      '5CDHZNHYAH · 5 jobs. The report file is not ready yet.',
    );
    expect(reportReceiptLine('Amara Okafor', 1)).toBe(
      'Amara Okafor · 1 job. The report file is not ready yet.',
    );
  });
});

describe('ReportReceiptSheet', () => {
  const originalWidth = globalThis.innerWidth;
  afterEach(() => {
    globalThis.innerWidth = originalWidth;
    TestBed.resetTestingModule();
  });

  it('renders nothing while closed', () => {
    const { element } = setup(view, false);
    expect(element.querySelector('.bulk-sheet')).toBeNull();
    expect(element.querySelector('.sheet-scrim')).toBeNull();
  });

  it('shows the one-step receipt of R15 with no stepper', async () => {
    const { fixture, element, dialog, button } = setup();
    await fixture.whenStable();
    fixture.detectChanges();
    const sheet = dialog();
    expect(sheet?.classList.contains('is-open')).toBe(true);
    expect(sheet?.classList.contains('no-stepper')).toBe(true);
    expect(sheet?.getAttribute('role')).toBe('dialog');
    expect(sheet?.getAttribute('aria-labelledby')).toBe('report-receipt-title');
    expect(
      element.querySelector('#report-receipt-title')?.textContent?.trim(),
    ).toBe('Report job created');
    expect(element.querySelector('.subtitle')?.textContent?.trim()).toBe(
      'Job RPT-001 · Accepted',
    );
    expect(element.querySelector('.sheet-body h2')?.textContent?.trim()).toBe(
      RECEIPT_HEADING,
    );
    expect(element.textContent).toContain(
      '5CDHZNHYAH · 5 jobs. The report file is not ready yet.',
    );
    expect(element.textContent).toContain(RECEIPT_NEXT_STEP);
    expect(element.querySelector('.stepper')).toBeNull();
    expect(
      element.querySelector('.sheet-head button[aria-label="Close"]'),
    ).not.toBeNull();
    expect(
      [...element.querySelectorAll('.sheet-foot button')].map((item) =>
        item.textContent?.trim(),
      ),
    ).toEqual(['View job', 'Done']);
    expect(button('Download report')).toBeUndefined();
    expect(document.activeElement).toBe(
      element.querySelector('#report-receipt-title'),
    );
  });

  it('opens the job page from View job and closes on Done, Close, and Escape', async () => {
    const { fixture, element, dialog, button, navigate, closed } = setup();
    await fixture.whenStable();
    fixture.detectChanges();
    button('View job')!.click();
    expect(navigate).toHaveBeenCalledWith(['/jobs', 'RPT-001']);

    button('Done')!.click();
    expect(closed).toHaveBeenCalledTimes(1);
    (
      element.querySelector(
        '.sheet-head button[aria-label="Close"]',
      ) as HTMLButtonElement
    ).click();
    expect(closed).toHaveBeenCalledTimes(2);
    dialog()!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
    expect(closed).toHaveBeenCalledTimes(3);
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it('keeps desktop keyboard access outside the sheet and traps focus below 600 px', () => {
    globalThis.innerWidth = 1440;
    const wide = setup();
    const wideSection = wide.dialog();
    const wideScrim = wide.element.querySelector<HTMLElement>('.sheet-scrim');
    expect(wideSection?.getAttribute('aria-modal')).toBeNull();
    expect(wideSection?.classList.contains('is-modal')).toBe(false);
    expect(wideScrim?.classList.contains('is-visible')).toBe(false);
    expect(
      wide.fixture.debugElement
        .query(By.directive(CdkTrapFocus))
        ?.injector.get(CdkTrapFocus).enabled,
    ).toBe(false);
    wideScrim?.click();
    expect(wide.closed).not.toHaveBeenCalled();

    globalThis.innerWidth = 420;
    globalThis.dispatchEvent(new Event('resize'));
    wide.fixture.detectChanges();
    expect(wideSection?.getAttribute('aria-modal')).toBe('true');
    expect(wideSection?.classList.contains('is-modal')).toBe(true);
    expect(wideScrim?.classList.contains('is-visible')).toBe(true);
    expect(
      wide.fixture.debugElement
        .query(By.directive(CdkTrapFocus))
        ?.injector.get(CdkTrapFocus).enabled,
    ).toBe(true);
    wideScrim?.click();
    expect(wide.closed).toHaveBeenCalledTimes(1);
  });
});
