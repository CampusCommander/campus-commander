import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { MatTooltip } from '@angular/material/tooltip';
import { provideRouter } from '@angular/router';
import { vi } from 'vitest';
import type { IRowNode } from 'ag-grid-community';
import type { UserRow } from '@campus/application-contracts';
import { UserDetailsCell } from './user-details-cell';
import { UserNameCell } from './user-name-cell';
import {
  STALE_MARKER_SHOW_DELAY_MS,
  STALE_MARKER_TEXT,
} from '../entity-kit/stale-marker';

const row = (extra: Partial<UserRow> = {}): UserRow => ({
  userId: '110000000000000000001',
  primaryEmail: 'aaliyah.brooks@example.org',
  orgUnitPath: '/Students/High School',
  givenName: 'Aaliyah',
  familyName: 'Brooks',
  fullName: 'Aaliyah Brooks',
  suspended: false,
  suspensionReason: null,
  archived: false,
  lastLoginTime: null,
  creationTime: null,
  twoStepEnrolled: false,
  isAdmin: false,
  isDelegatedAdmin: false,
  department: null,
  title: null,
  aliases: [],
  customSchemas: {},
  lastEntitySync: '2026-11-16T12:00:00.000Z',
  stale: false,
  recordVersion: 1,
  ...extra,
});

const node = { rowIndex: 4, group: false } as unknown as IRowNode<UserRow>;

function params(data: UserRow) {
  return {
    data,
    node,
    value: data.fullName ?? '',
    api: {} as never,
    context: {},
    colDef: { colId: 'details' },
    column: {} as never,
    rowIndex: 4,
    eGridCell: document.createElement('div'),
    eParentOfValue: document.createElement('span'),
    refreshCell: () => undefined,
    setValue: () => undefined,
    formatValue: () => undefined,
  };
}

describe('the users details control', () => {
  it('opens the user with an accessible name and tooltip', () => {
    TestBed.configureTestingModule({ providers: [provideRouter([])] });
    const onDetails = vi.fn();
    const fixture = TestBed.createComponent(UserDetailsCell);
    fixture.componentInstance.agInit({
      ...params(row()),
      onDetails,
    } as never);
    fixture.detectChanges();
    const button = (fixture.nativeElement as HTMLElement).querySelector(
      'button',
    ) as HTMLButtonElement;
    expect(button.getAttribute('aria-label')).toBe(
      'Open details for Aaliyah Brooks',
    );
    expect(button.getAttribute('title')).toBe(
      'Open details for Aaliyah Brooks',
    );
    button.click();
    expect(onDetails).toHaveBeenCalledWith(row(), node);
  });

  it('names the email when Google holds no name', () => {
    TestBed.configureTestingModule({ providers: [provideRouter([])] });
    const fixture = TestBed.createComponent(UserDetailsCell);
    fixture.componentInstance.agInit({
      ...params(row({ fullName: null })),
      onDetails: vi.fn(),
    } as never);
    fixture.detectChanges();
    expect(
      (fixture.nativeElement as HTMLElement)
        .querySelector('button')
        ?.getAttribute('aria-label'),
    ).toBe('Open details for aaliyah.brooks@example.org');
  });

  it('draws the stroke sync icon on a stale row and names the stale state', () => {
    TestBed.configureTestingModule({ providers: [provideRouter([])] });
    const onDetails = vi.fn();
    const data = row({ stale: true });
    const fixture = TestBed.createComponent(UserDetailsCell);
    fixture.componentInstance.agInit({
      ...params(data),
      onDetails,
    } as never);
    fixture.detectChanges();
    const element = fixture.nativeElement as HTMLElement;
    const button = element.querySelector('button') as HTMLButtonElement;
    const paths = [...element.querySelectorAll('svg path')].map((path) =>
      path.getAttribute('d'),
    );
    expect(paths).toContain('M4.5 12a7.5 7.5 0 0 1 12.8-5.3L19.5 9');
    expect(paths).toContain('M19.5 12a7.5 7.5 0 0 1-12.8 5.3L4.5 15');
    expect(element.querySelector('svg circle')).toBeNull();
    expect(button.getAttribute('aria-label')).toBe(
      `Open details for Aaliyah Brooks. ${STALE_MARKER_TEXT}`,
    );
    expect(button.getAttribute('title')).toBeNull();
    expect(button.hasAttribute('aria-describedby')).toBe(false);
    const tooltip = fixture.debugElement
      .query(By.directive(MatTooltip))
      .injector.get(MatTooltip);
    expect(tooltip.message).toBe(STALE_MARKER_TEXT);
    expect(tooltip.showDelay).toBe(STALE_MARKER_SHOW_DELAY_MS);
    button.click();
    expect(onDetails).toHaveBeenCalledTimes(1);
    expect(onDetails).toHaveBeenCalledWith(data, node);
  });

  it('keeps the eye icon on a current row', () => {
    TestBed.configureTestingModule({ providers: [provideRouter([])] });
    const fixture = TestBed.createComponent(UserDetailsCell);
    fixture.componentInstance.agInit({
      ...params(row()),
      onDetails: vi.fn(),
    } as never);
    fixture.detectChanges();
    const element = fixture.nativeElement as HTMLElement;
    expect(element.querySelector('svg circle')).not.toBeNull();
    expect(element.querySelector('svg path')?.getAttribute('d')).toContain(
      'M2.2 12s3.5-6.2 9.8-6.2',
    );
  });

  it('does not open a row that holds no user', () => {
    TestBed.configureTestingModule({ providers: [provideRouter([])] });
    const onDetails = vi.fn();
    const fixture = TestBed.createComponent(UserDetailsCell);
    fixture.componentInstance.agInit({
      ...params(row()),
      data: null,
      onDetails,
    } as never);
    fixture.detectChanges();
    (fixture.nativeElement as HTMLElement).querySelector('button')?.click();
    expect(onDetails).not.toHaveBeenCalled();
  });
});

describe('the users name link', () => {
  it('links to the details page and records the row it opens', () => {
    TestBed.configureTestingModule({ providers: [provideRouter([])] });
    const onOpen = vi.fn();
    const fixture = TestBed.createComponent(UserNameCell);
    fixture.componentInstance.agInit({
      ...params(row()),
      onOpen,
    } as never);
    fixture.detectChanges();
    const link = (fixture.nativeElement as HTMLElement).querySelector(
      'a',
    ) as HTMLAnchorElement;
    expect(link.textContent?.trim()).toBe('Aaliyah Brooks');
    expect(link.getAttribute('href')).toBe('/users/110000000000000000001');
    // The link hands the row to the page and the router carries the navigation.
    // A modified click leaves navigation to the router, so the test exercises the hand-off only.
    const noNavigation = (event: Event) => event.preventDefault();
    document.addEventListener('click', noNavigation, {
      capture: true,
      once: true,
    });
    link.dispatchEvent(
      new MouseEvent('click', {
        bubbles: true,
        cancelable: true,
        ctrlKey: true,
      }),
    );
    expect(onOpen).toHaveBeenCalledWith(row(), node);
  });

  it('shows the email as its text when Google holds no name', () => {
    TestBed.configureTestingModule({ providers: [provideRouter([])] });
    const fixture = TestBed.createComponent(UserNameCell);
    fixture.componentInstance.agInit({
      ...params(row({ fullName: null })),
      onOpen: vi.fn(),
    } as never);
    fixture.detectChanges();
    expect(
      (fixture.nativeElement as HTMLElement).querySelector('a')?.textContent,
    ).toBe('aaliyah.brooks@example.org');
  });
});
