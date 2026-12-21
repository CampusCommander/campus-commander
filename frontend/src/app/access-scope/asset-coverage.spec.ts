import { describe, expect, it } from 'vitest';
import type { AssetAction, AssetCoverage } from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import { coverageOf, covered, wholeDomain } from './asset-coverage';
import { devicesReadable } from '../devices/devices.store';
import { usersReadable } from '../users/users.store';
import { jobsActivityReadable, jobsReadable } from '../jobs/jobs.store';

type Entry = { action: AssetAction; coverage: AssetCoverage };

/**
 * The preconditions of each check: the phase, the coverage entries, and the grants. A grant
 * without a coverage entry is the shape that S1-B6 answers for a write-only session.
 */
function auth(options: {
  coverage?: Entry[];
  grants?: { action: string }[];
  phase?: number;
}): InstanceType<typeof AuthStore> {
  return {
    metadata: () => ({ phase: options.phase ?? 3 }),
    session: () => ({
      identity: {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        permissionVersion: 1,
        grants: options.grants ?? [],
        assetCoverage: options.coverage ?? [],
      },
      csrfToken: 'a'.repeat(64),
    }),
    can: () => false,
  } as unknown as InstanceType<typeof AuthStore>;
}

describe('coverageOf', () => {
  it('answers the coverage of one action', () => {
    expect(
      coverageOf(
        auth({ coverage: [{ action: 'devices:read', coverage: 'scoped' }] }),
        'devices:read',
      ),
    ).toBe('scoped');
  });

  it('answers null for an action without an entry', () => {
    expect(
      coverageOf(
        auth({ coverage: [{ action: 'users:read', coverage: 'all' }] }),
        'devices:read',
      ),
    ).toBeNull();
  });

  it('answers null outside phase 3', () => {
    expect(
      coverageOf(
        auth({
          coverage: [{ action: 'devices:read', coverage: 'all' }],
          phase: 1,
        }),
        'devices:read',
      ),
    ).toBeNull();
  });

  it('answers null without a session', () => {
    const store = { metadata: () => ({ phase: 3 }), session: () => null };
    expect(
      coverageOf(
        store as unknown as InstanceType<typeof AuthStore>,
        'devices:read',
      ),
    ).toBeNull();
  });
});

describe('wholeDomain', () => {
  it('answers true only for coverage all', () => {
    expect(
      wholeDomain(
        auth({ coverage: [{ action: 'devices:read', coverage: 'all' }] }),
        'devices:read',
      ),
    ).toBe(true);
    expect(
      wholeDomain(
        auth({ coverage: [{ action: 'devices:read', coverage: 'scoped' }] }),
        'devices:read',
      ),
    ).toBe(false);
  });

  it('answers false without an entry', () => {
    expect(wholeDomain(auth({}), 'devices:read')).toBe(false);
  });
});

describe('covered', () => {
  it('answers true for coverage all and coverage scoped', () => {
    expect(
      covered(
        auth({ coverage: [{ action: 'users:read', coverage: 'all' }] }),
        'users:read',
      ),
    ).toBe(true);
    expect(
      covered(
        auth({ coverage: [{ action: 'users:read', coverage: 'scoped' }] }),
        'users:read',
      ),
    ).toBe(true);
  });

  it('answers false without an entry', () => {
    expect(covered(auth({}), 'users:read')).toBe(false);
  });
});

describe('the read gates', () => {
  it('opens Devices for coverage all and coverage scoped', () => {
    expect(
      devicesReadable(
        auth({ coverage: [{ action: 'devices:read', coverage: 'all' }] }),
      ),
    ).toBe(true);
    expect(
      devicesReadable(
        auth({ coverage: [{ action: 'devices:read', coverage: 'scoped' }] }),
      ),
    ).toBe(true);
  });

  it('closes Devices for a devices:read grant without an entry', () => {
    expect(
      devicesReadable(auth({ grants: [{ action: 'devices:read' }] })),
    ).toBe(false);
  });

  it('opens Users for coverage all and coverage scoped', () => {
    expect(
      usersReadable(
        auth({ coverage: [{ action: 'users:read', coverage: 'all' }] }),
      ),
    ).toBe(true);
    expect(
      usersReadable(
        auth({ coverage: [{ action: 'users:read', coverage: 'scoped' }] }),
      ),
    ).toBe(true);
  });

  it('closes Users for a users:read grant without an entry', () => {
    expect(usersReadable(auth({ grants: [{ action: 'users:read' }] }))).toBe(
      false,
    );
  });

  it('opens Jobs for coverage of jobs:read, jobs:manage, or devices:read', () => {
    for (const action of ['jobs:read', 'jobs:manage', 'devices:read'] as const)
      expect(
        jobsReadable(auth({ coverage: [{ action, coverage: 'all' }] })),
      ).toBe(true);
  });

  it('opens Jobs for scoped coverage of devices:read', () => {
    expect(
      jobsReadable(
        auth({ coverage: [{ action: 'devices:read', coverage: 'scoped' }] }),
      ),
    ).toBe(true);
  });

  it('opens Jobs for users:read coverage alone and keeps the activity menu closed', () => {
    // The page and both routes open for a Users reader (owner ruling 2026-12-13). The activity
    // menu keeps the Jobs gate, because its seen marker writes through cc.job_reader.
    const usersOnly = auth({
      coverage: [{ action: 'users:read', coverage: 'all' }],
    });
    expect(jobsReadable(usersOnly)).toBe(true);
    expect(jobsActivityReadable(usersOnly)).toBe(false);
  });

  it('closes Jobs for grants alone', () => {
    expect(
      jobsReadable(
        auth({
          grants: [
            { action: 'jobs:read' },
            { action: 'jobs:manage' },
            { action: 'devices:read' },
          ],
        }),
      ),
    ).toBe(false);
  });

  it('keeps the write gate on grants', () => {
    // The write gates keep `grants` until S2 (S1 design :183).
    expect(usersReadable(auth({ grants: [{ action: 'users:read' }] }))).toBe(
      false,
    );
  });
});
