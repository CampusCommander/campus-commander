import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import {
  Router,
  UrlTree,
  provideRouter,
  type CanActivateFn,
} from '@angular/router';
import { AuthStore } from './auth.store';
import { routes } from './app.routes';
import {
  ASSET_ACTIONS,
  grantsForPreset,
  isAuthorized,
  type AssetAction,
  type AssetCoverage,
  type Grant,
  type ResourceScope,
} from '@campus/application-contracts';

const CUSTOMER_ID = 'C0123456';

function shellPaths(): (string | undefined)[] {
  const shell = routes.find((route) => route.path === '');
  return (shell?.children ?? []).map((route) => route.path);
}

function shellRoute(path: string) {
  const shell = routes.find((route) => route.path === '');
  return shell?.children?.find((route) => route.path === path);
}

function guardedShellPaths(): string[] {
  const shell = routes.find((route) => route.path === '');
  return (shell?.children ?? [])
    .filter(
      (route) => route.path && route.path !== '**' && route.canActivate?.length,
    )
    .map((route) => route.path as string);
}

function identityFor(
  grants: Grant[],
  assetCoverage: { action: AssetAction; coverage: AssetCoverage }[],
) {
  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    displayName: 'Example Person',
    permissions: ['identity:read'] as const,
    permissionVersion: 1,
    grants,
    assetCoverage,
    scopeRevision: 1,
    preferences: { theme: 'system' as const, navigationCollapsed: false },
  };
}

function guardResult(
  actions: string[] = [],
  path = 'fleet-status',
  options: {
    grants?: Grant[];
    assetCoverage?: { action: AssetAction; coverage: AssetCoverage }[];
  } = {},
): boolean | UrlTree {
  const grants: Grant[] =
    options.grants ??
    actions.map((action) => ({
      action: action as Grant['action'],
      scope: { kind: 'platform' as const },
    }));
  const assetCoverage =
    options.assetCoverage ??
    (options.grants
      ? []
      : ASSET_ACTIONS.filter((action) =>
          grants.some(
            (grant) =>
              grant.action === action && grant.scope.kind === 'platform',
          ),
        ).map((action) => ({ action, coverage: 'all' as const })));
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      {
        provide: AuthStore,
        useValue: {
          metadata: () => ({ phase: 3 }),
          session: signal({ identity: identityFor(grants, assetCoverage) }),
          can: (action: Grant['action'], resource: ResourceScope) =>
            isAuthorized(grants, action, resource),
        } as unknown as InstanceType<typeof AuthStore>,
      },
    ],
  });
  const guard = shellRoute(path)?.canActivate?.[0] as CanActivateFn | undefined;
  if (!guard) throw new Error(`${path} has no guard.`);
  return TestBed.runInInjectionContext(
    () => guard({} as never, {} as never) as boolean | UrlTree,
  );
}

it('declares the Fleet Status page beside Devices with its title', () => {
  const route = shellRoute('fleet-status');
  expect(route?.title).toBe('Fleet Status · Campus Commander');
  expect(route?.canActivate).toHaveLength(1);
});

it('allows Fleet Status with devices:read', () => {
  expect(guardResult(['devices:read'])).toBe(true);
});

it('allows Fleet Status with users:read alone', () => {
  expect(guardResult(['users:read'])).toBe(true);
});

it('sends a person without devices:read or users:read from Fleet Status to the account page', () => {
  const result = guardResult(['jobs:read']);
  expect(result).toBeInstanceOf(UrlTree);
  expect(result instanceof UrlTree ? result.toString() : '').toBe('/account');
  expect(TestBed.inject(Router)).toBeDefined();
});

it('declares the Devices grid and the device detail route', () => {
  const paths = shellPaths();
  expect(paths).toContain('devices');
  expect(paths).toContain('devices/:deviceId');
});

it('declares the Jobs page beside Devices', () => {
  const paths = shellPaths();
  expect(paths).toContain('jobs');
  expect(paths).toContain('devices');
});

it('allows the Jobs list, the schedule page, and the job detail with users:read alone', () => {
  // Owner ruling 2026-12-13: a Users reader opens the Jobs page and its own job page.
  expect(guardResult(['users:read'], 'jobs')).toBe(true);
  expect(guardResult(['users:read'], 'jobs/schedules/:scheduleDisplayId')).toBe(
    true,
  );
  expect(guardResult(['users:read'], 'jobs/:displayId')).toBe(true);
});

it('declares the schedule page with its title beside the Jobs routes', () => {
  const paths = shellPaths();
  expect(paths).toContain('jobs/schedules/:scheduleDisplayId');
  expect(paths.indexOf('jobs/schedules/:scheduleDisplayId')).toBeLessThan(
    paths.indexOf('jobs/:displayId'),
  );
  const route = shellRoute('jobs/schedules/:scheduleDisplayId');
  expect(route?.title).toBe('Schedule details · Campus Commander');
  expect(route?.canActivate).toHaveLength(1);
});

it('sends a person without a read action from Jobs to the account page', () => {
  for (const path of [
    'jobs',
    'jobs/schedules/:scheduleDisplayId',
    'jobs/:displayId',
  ]) {
    const result = guardResult(['schools:read'], path);
    expect(result).toBeInstanceOf(UrlTree);
    expect(result instanceof UrlTree ? result.toString() : '').toBe('/account');
  }
});

it('keeps the job detail route without the receipt page', () => {
  const paths = shellPaths();
  expect(paths).toContain('jobs/:displayId');
  expect(paths).not.toContain('jobs/:displayId/receipt');
});

it('removes the four update pages from the routes', () => {
  const paths = shellPaths();
  expect(paths).not.toContain('devices/update');
  expect(paths).not.toContain('devices/update/previews/:previewId');
  expect(paths).not.toContain('devices/update/previews/:previewId/confirm');
});

it('declares the Job settings page after Customer settings with its title', () => {
  const paths = shellPaths();
  expect(paths).toContain('job-settings');
  expect(paths.indexOf('job-settings')).toBeGreaterThan(
    paths.indexOf('customer-settings'),
  );
  const route = shellRoute('job-settings');
  expect(route?.title).toBe('Job settings · Campus Commander');
  expect(route?.canActivate).toHaveLength(1);
});

it('allows Job settings with job-settings:read', () => {
  expect(guardResult(['job-settings:read'], 'job-settings')).toBe(true);
});

it('sends a person without job-settings:read from Job settings to the account page', () => {
  const result = guardResult(['job-settings:manage'], 'job-settings');
  expect(result).toBeInstanceOf(UrlTree);
  expect(result instanceof UrlTree ? result.toString() : '').toBe('/account');
});

it('declares the Roles, OrgUnit collections, and Access assignments pages beside invitations', () => {
  const paths = shellPaths();
  expect(paths).toContain('access/roles');
  expect(paths).toContain('access/collections');
  expect(paths).toContain('access/assignments');
  expect(paths.indexOf('access/roles')).toBeGreaterThan(
    paths.indexOf('invitations'),
  );
  expect(paths.indexOf('access/collections')).toBeGreaterThan(
    paths.indexOf('access/roles'),
  );
  expect(paths.indexOf('access/assignments')).toBeGreaterThan(
    paths.indexOf('access/collections'),
  );
  const roles = shellRoute('access/roles');
  const collections = shellRoute('access/collections');
  const assignments = shellRoute('access/assignments');
  expect(roles?.title).toBe('Roles · Campus Commander');
  expect(collections?.title).toBe('OrgUnit collections · Campus Commander');
  expect(assignments?.title).toBe('Access assignments · Campus Commander');
  expect(roles?.canActivate).toHaveLength(1);
  expect(collections?.canActivate).toHaveLength(1);
  expect(assignments?.canActivate).toHaveLength(1);
});

it('allows each access page with platform-users:read', () => {
  expect(guardResult(['platform-users:read'], 'access/roles')).toBe(true);
  expect(guardResult(['platform-users:read'], 'access/collections')).toBe(true);
  expect(guardResult(['platform-users:read'], 'access/assignments')).toBe(true);
});

it('sends a person without platform-users:read from each access page to the account page', () => {
  for (const path of [
    'access/roles',
    'access/collections',
    'access/assignments',
  ]) {
    const result = guardResult(['platform-users:manage'], path);
    expect(result).toBeInstanceOf(UrlTree);
    expect(result instanceof UrlTree ? result.toString() : '').toBe('/account');
  }
});

it('declares the Audit records page after Access assignments with its title', () => {
  const paths = shellPaths();
  expect(paths).toContain('audit-records');
  expect(paths.indexOf('audit-records')).toBeGreaterThan(
    paths.indexOf('access/assignments'),
  );
  const route = shellRoute('audit-records');
  expect(route?.title).toBe('Audit records · Campus Commander');
  expect(route?.canActivate).toHaveLength(1);
});

it('allows Audit records with audit:read at platform scope', () => {
  expect(guardResult(['audit:read'], 'audit-records')).toBe(true);
});

it('sends a person without audit:read from Audit records to the account page', () => {
  for (const grants of [
    ['jobs:read'],
    ['security-events:read'],
    ['audit:write'],
  ]) {
    const result = guardResult(grants, 'audit-records');
    expect(result).toBeInstanceOf(UrlTree);
    expect(result instanceof UrlTree ? result.toString() : '').toBe('/account');
  }
});

const nonAssetDistrictActions = [
  'customer:read',
  'customer:write',
  'connection:read',
  'connection:diagnose',
  'schools:read',
  'schools:manage',
  'security-events:read',
  'job-settings:read',
  'job-settings:manage',
] as const;

const assetShellPaths = [
  'devices',
  'devices/:deviceId',
  'fleet-status',
  'users',
  'users/:userId',
  'jobs',
  'jobs/schedules/:scheduleDisplayId',
  'jobs/:displayId',
];

const assetPagesOpen = (
  grants: Grant[],
  assetCoverage: { action: AssetAction; coverage: AssetCoverage }[],
) => {
  for (const path of assetShellPaths)
    expect(
      guardResult([], path, { grants, assetCoverage }),
      `${path} opens`,
    ).toBe(true);
};

const nonAssetPagesClosed = (
  grants: Grant[],
  assetCoverage: { action: AssetAction; coverage: AssetCoverage }[],
) => {
  for (const path of guardedShellPaths().filter(
    (name) => !assetShellPaths.includes(name),
  )) {
    const result = guardResult([], path, { grants, assetCoverage });
    expect(result, `${path} closes`).toBeInstanceOf(UrlTree);
    expect(result instanceof UrlTree ? result.toString() : '').toBe('/account');
  }
};

it('the Platform Admin preset keeps the nine district actions, the 16 asset coverages, and every guarded shell page', () => {
  const grants = grantsForPreset('platform-administrator', {
    kind: 'platform',
  });
  const assetCoverage = ASSET_ACTIONS.map((action) => ({
    action,
    coverage: 'all' as const,
  }));
  for (const action of nonAssetDistrictActions)
    expect(
      isAuthorized(grants, action, {
        kind: 'district',
        customerId: CUSTOMER_ID,
      }),
      action,
    ).toBe(true);
  for (const action of ASSET_ACTIONS)
    expect(
      isAuthorized(grants, action, {
        kind: 'district',
        customerId: CUSTOMER_ID,
      }),
      `${action} refuses the district resource`,
    ).toBe(false);
  for (const path of guardedShellPaths())
    expect(
      guardResult([], path, { grants, assetCoverage }),
      `${path} opens`,
    ).toBe(true);
});

it('an Asset Super Admin without grants opens the asset pages through coverage all and keeps the non-asset pages closed', () => {
  const grants: Grant[] = [];
  const assetCoverage = ASSET_ACTIONS.map((action) => ({
    action,
    coverage: 'all' as const,
  }));
  assetPagesOpen(grants, assetCoverage);
  nonAssetPagesClosed(grants, assetCoverage);
});

it('a root-collection holder without grants opens the asset pages through coverage scoped and keeps the non-asset pages closed', () => {
  const grants: Grant[] = [];
  const assetCoverage = ASSET_ACTIONS.map((action) => ({
    action,
    coverage: 'scoped' as const,
  }));
  assetPagesOpen(grants, assetCoverage);
  nonAssetPagesClosed(grants, assetCoverage);
});

it('asset grants alone without coverage open no shell page', () => {
  const grants = ASSET_ACTIONS.map((action) => ({
    action,
    scope: { kind: 'platform' as const },
  }));
  for (const path of assetShellPaths) {
    const result = guardResult([], path, { grants, assetCoverage: [] });
    expect(result).toBeInstanceOf(UrlTree);
    expect(result instanceof UrlTree ? result.toString() : '').toBe('/account');
  }
});
