import { TestBed } from '@angular/core/testing';
import { DeviceOrgUnitPicker } from './device-org-unit-picker';
import type { OrgUnitTreeRow } from './device-org-unit-tree.store';

const units: OrgUnitTreeRow[] = [
  {
    id: 'ou-root',
    name: 'example.org',
    path: '/',
    parentId: null,
    writable: true,
  },
  {
    id: 'ou-smith',
    name: 'Smith Elementary',
    path: '/Smith Elementary',
    parentId: 'ou-root',
    writable: true,
  },
  {
    id: 'ou-jones',
    name: 'Jones Middle',
    path: '/Jones Middle',
    parentId: 'ou-root',
    writable: false,
  },
];

async function setup(
  overrides: { selectedId?: string | null; confirmLabel?: string } = {},
) {
  await TestBed.configureTestingModule({
    imports: [DeviceOrgUnitPicker],
  }).compileComponents();
  const fixture = TestBed.createComponent(DeviceOrgUnitPicker);
  fixture.componentRef.setInput('open', true);
  fixture.componentRef.setInput('units', units);
  fixture.componentRef.setInput('deviceCount', 6);
  fixture.componentRef.setInput('selectedId', overrides.selectedId ?? null);
  if (overrides.confirmLabel)
    fixture.componentRef.setInput('confirmLabel', overrides.confirmLabel);
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  const host: HTMLElement = fixture.nativeElement;
  const label = overrides.confirmLabel ?? 'Choose';
  const confirm = () =>
    [...host.querySelectorAll('button')].find(
      (button) => button.textContent?.replace(/\s+/g, ' ').trim() === label,
    ) as HTMLButtonElement | undefined;
  const row = (name: string) =>
    [...host.querySelectorAll<HTMLElement>('[role="treeitem"]')].find(
      (item) => item.querySelector('.label')?.textContent?.trim() === name,
    );
  const settle = async () => {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };
  return { fixture, host, confirm, row, settle };
}

it('opens with a readable but non-writable unit selected and keeps Choose disabled (S2-F1)', async () => {
  const { confirm, host, row, settle } = await setup({
    selectedId: 'ou-jones',
  });
  const jones = row('Jones Middle');
  expect(jones).toBeTruthy();
  expect(jones?.getAttribute('aria-disabled')).toBe('true');
  expect(jones?.classList.contains('is-unavailable')).toBe(true);
  expect(host.querySelector('.selected-path')?.textContent?.trim()).toBe(
    'Selected: /Jones Middle',
  );
  expect(confirm()?.disabled).toBe(true);
  // A writable unit enables the confirm action.
  row('Smith Elementary')?.click();
  await settle();
  expect(confirm()?.disabled).toBe(false);
  expect(host.querySelector('.selected-path')?.textContent?.trim()).toBe(
    'Selected: /Smith Elementary',
  );
});

it('keeps Stage change disabled while the highlighted unit is not writable (S2-F1)', async () => {
  const { confirm, row, settle } = await setup({
    selectedId: 'ou-jones',
    confirmLabel: 'Stage change',
  });
  expect(confirm()?.disabled).toBe(true);
  row('Smith Elementary')?.click();
  await settle();
  expect(confirm()?.disabled).toBe(false);
});

it('does not move the highlight to a non-writable unit on click (S2-F1)', async () => {
  const { fixture, host, confirm, row, settle } = await setup();
  const chosen: OrgUnitTreeRow[] = [];
  fixture.componentInstance.chosen.subscribe((unit) => chosen.push(unit));
  row('Smith Elementary')?.click();
  await settle();
  expect(confirm()?.disabled).toBe(false);
  row('Jones Middle')?.click();
  await settle();
  expect(host.querySelector('.selected-path')?.textContent?.trim()).toBe(
    'Selected: /Smith Elementary',
  );
  expect(confirm()?.disabled).toBe(false);
  confirm()?.click();
  expect(chosen.map((unit) => unit.id)).toEqual(['ou-smith']);
});
