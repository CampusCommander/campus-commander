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
import { ASSET_ACTIONS } from '@campus/application-contracts';

function shellPaths(): (string | undefined)[] {
  const shell = routes.find((route) => route.path === '');
  return (shell?.children ?? []).map((route) => route.path);
}

function shellRoute(path: string) {
  const shell = routes.find((route) => route.path === '');
  return shell?.children?.find((route) => route.path === path);
}

function guardResult(
  grants: string[],
  path = 'fleet-status',
): boolean | UrlTree {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      {
        provide: AuthStore,
        useValue: {
          metadata: () => ({ phase: 3 }),
          session: signal({
            identity: {
              id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
              grants: grants.map((action) => ({
                action,
                scope: { kind: 'platform' },
              })),
              assetCoverage: ASSET_ACTIONS.filter((action) =>
                grants.includes(action),
              ).map((action) => ({ action, coverage: 'all' as const })),
            },
          }),
          can: (action: string) => grants.includes(action),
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
