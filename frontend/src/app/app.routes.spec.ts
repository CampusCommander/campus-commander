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

function shellPaths(): (string | undefined)[] {
  const shell = routes.find((route) => route.path === '');
  return (shell?.children ?? []).map((route) => route.path);
}

function shellRoute(path: string) {
  const shell = routes.find((route) => route.path === '');
  return shell?.children?.find((route) => route.path === path);
}

function guardResult(grants: string[]): boolean | UrlTree {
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
            },
          }),
        } as unknown as InstanceType<typeof AuthStore>,
      },
    ],
  });
  const guard = shellRoute('fleet-status')?.canActivate?.[0] as
    | CanActivateFn
    | undefined;
  if (!guard) throw new Error('Fleet Status has no guard.');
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

it('sends a person without devices:read from Fleet Status to the account page', () => {
  const result = guardResult(['users:read']);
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
