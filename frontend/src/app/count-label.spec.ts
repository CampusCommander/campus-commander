import { countLabel } from './count-label';

describe('countLabel', () => {
  it('writes the plural noun for a count of zero', () => {
    expect(countLabel(0, 'device', 'devices')).toBe('0 devices');
  });

  it('writes the singular noun for a count of one', () => {
    expect(countLabel(1, 'device', 'devices')).toBe('1 device');
  });

  it('writes the plural noun for a count of two', () => {
    expect(countLabel(2, 'device', 'devices')).toBe('2 devices');
  });

  it('groups thousands as en-US writes them', () => {
    expect(countLabel(1000, 'device', 'devices')).toBe('1,000 devices');
    expect(countLabel(4812, 'device', 'devices')).toBe('4,812 devices');
    expect(countLabel(128431, 'device', 'devices')).toBe('128,431 devices');
  });

  it('writes a noun phrase with the number in front', () => {
    expect(countLabel(1, 'matching device', 'matching devices')).toBe(
      '1 matching device',
    );
    expect(countLabel(6, 'matching device', 'matching devices')).toBe(
      '6 matching devices',
    );
  });
});
