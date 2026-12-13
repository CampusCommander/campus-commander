import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { MatTooltip } from '@angular/material/tooltip';
import { vi } from 'vitest';
import type { IRowNode } from 'ag-grid-community';
import type { DeviceRow } from '@campus/application-contracts';
import { DeviceDetailsCell } from './device-details-cell';
import {
  STALE_MARKER_SHOW_DELAY_MS,
  STALE_MARKER_TEXT,
} from '../entity-kit/stale-marker';

const row = (extra: Partial<DeviceRow> = {}): DeviceRow => ({
  deviceId: 'device-d1',
  serialNumber: 'C0A1-0000',
  model: null,
  assetTag: null,
  orgUnitPath: '/',
  lastContact: '2026-10-05T12:00:00.000Z',
  annotatedLocation: null,
  annotatedUser: null,
  notes: null,
  status: 'ACTIVE',
  battery: { status: 'no-report' },
  lastEntitySync: '2026-10-04T12:00:00.000Z',
  stale: false,
  ...extra,
});

const node = { rowIndex: 4, group: false } as unknown as IRowNode<DeviceRow>;

function params(data: DeviceRow | null) {
  return {
    data,
    node,
    value: data?.serialNumber ?? '',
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

function render(data: DeviceRow | null, group = false) {
  const onDetails = vi.fn();
  const fixture = TestBed.createComponent(DeviceDetailsCell);
  fixture.componentInstance.agInit({
    ...params(data),
    node: { ...node, group } as unknown as IRowNode<DeviceRow>,
    onDetails,
  } as never);
  fixture.detectChanges();
  return { fixture, onDetails };
}

describe('the devices details control', () => {
  it('shows the visibility glyph with a name and title on a current row', () => {
    TestBed.configureTestingModule({});
    const { fixture } = render(row());
    const element = fixture.nativeElement as HTMLElement;
    const button = element.querySelector('button') as HTMLButtonElement;
    expect(
      element.querySelector('.material-symbols-outlined')?.textContent,
    ).toBe('visibility');
    expect(button.getAttribute('aria-label')).toBe(
      'Open details for C0A1-0000',
    );
    expect(button.getAttribute('title')).toBe('Open details for C0A1-0000');
  });

  it('shows the sync glyph on a stale row and names the stale state', () => {
    TestBed.configureTestingModule({});
    const { fixture } = render(row({ stale: true }));
    const element = fixture.nativeElement as HTMLElement;
    const button = element.querySelector('button') as HTMLButtonElement;
    expect(
      element.querySelector('.material-symbols-outlined')?.textContent,
    ).toBe('sync');
    expect(button.getAttribute('aria-label')).toBe(
      `Open details for C0A1-0000. ${STALE_MARKER_TEXT}`,
    );
    expect(button.getAttribute('title')).toBeNull();
    expect(button.hasAttribute('aria-describedby')).toBe(false);
  });

  it('hosts the tooltip on the whole cell, not on the button', () => {
    TestBed.configureTestingModule({});
    const { fixture } = render(row({ stale: true }));
    const host = (fixture.nativeElement as HTMLElement).querySelector(
      '.details-host',
    );
    expect(host).not.toBeNull();
    const tooltip = fixture.debugElement
      .query(By.directive(MatTooltip))
      .injector.get(MatTooltip);
    expect(tooltip.message).toBe(STALE_MARKER_TEXT);
    expect(tooltip.showDelay).toBe(STALE_MARKER_SHOW_DELAY_MS);
  });

  it('opens the device once with the row and the node', () => {
    TestBed.configureTestingModule({});
    const data = row();
    const { fixture, onDetails } = render(data);
    (fixture.nativeElement as HTMLElement).querySelector('button')?.click();
    expect(onDetails).toHaveBeenCalledTimes(1);
    expect(onDetails).toHaveBeenCalledWith(data, node);
  });

  it('renders no control on a group row', () => {
    TestBed.configureTestingModule({});
    const { fixture } = render(row({ stale: true }), true);
    expect(
      (fixture.nativeElement as HTMLElement).querySelector('button'),
    ).toBeNull();
  });
});
