import { savedJobLine } from './access-messages';

it('builds the saved note line for devices with 2 or more', () => {
  expect(
    savedJobLine({ displayId: 'UPD-041', entity: 'device', skippedCount: 48 }),
  ).toBe('Job UPD-041 skips its 48 remaining devices.');
});

it('builds the saved note line for one device', () => {
  expect(
    savedJobLine({ displayId: 'UPD-041', entity: 'device', skippedCount: 1 }),
  ).toBe('Job UPD-041 skips its 1 remaining device.');
});

it('builds the saved note line for users with 2 or more', () => {
  expect(
    savedJobLine({ displayId: 'UAT-012', entity: 'user', skippedCount: 48 }),
  ).toBe('Job UAT-012 skips its 48 remaining users.');
});

it('builds the saved note line for one user', () => {
  expect(
    savedJobLine({ displayId: 'UAT-012', entity: 'user', skippedCount: 1 }),
  ).toBe('Job UAT-012 skips its 1 remaining user.');
});

it('prints the count without a separator', () => {
  expect(
    savedJobLine({
      displayId: 'UPD-041',
      entity: 'device',
      skippedCount: 1234,
    }),
  ).toBe('Job UPD-041 skips its 1234 remaining devices.');
});
