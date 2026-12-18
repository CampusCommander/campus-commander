import {
  actionSchema,
  grantsForPreset,
  type Grant,
} from '@campus/application-contracts';
import { isPlatformAdministrator } from './platform-administrator';

const platform = grantsForPreset('platform-administrator', {
  kind: 'platform',
});

describe('isPlatformAdministrator', () => {
  it('requires every application action at platform scope', () => {
    expect(isPlatformAdministrator(platform)).toBe(true);
    expect(isPlatformAdministrator([])).toBe(false);
    for (const action of actionSchema.options) {
      expect(
        isPlatformAdministrator(
          platform.filter((grant) => grant.action !== action),
        ),
      ).toBe(false);
    }
  });

  it('does not accept a district or school grant in place of a platform grant', () => {
    const district: Grant[] = platform.map((grant) =>
      grant.action === 'customer:write'
        ? { ...grant, scope: { kind: 'district', customerId: 'C0123456' } }
        : grant,
    );
    expect(isPlatformAdministrator(district)).toBe(false);
    const school: Grant[] = platform.map((grant) =>
      grant.action === 'customer:read'
        ? {
            ...grant,
            scope: {
              kind: 'school',
              customerId: 'C0123456',
              schoolId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            },
          }
        : grant,
    );
    expect(isPlatformAdministrator(school)).toBe(false);
  });

  it('does not accept a customer:write holder as a platform administrator', () => {
    const districtAdministrator = grantsForPreset('district-administrator', {
      kind: 'district',
      customerId: 'C0123456',
    });
    expect(isPlatformAdministrator(districtAdministrator)).toBe(false);
  });
});
