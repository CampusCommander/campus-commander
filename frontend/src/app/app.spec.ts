import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import {
  Router,
  provideRouter,
  withDisabledInitialNavigation,
} from '@angular/router';
import { vi } from 'vitest';
import { App } from './app';
import { Startup } from './startup/startup';

@Component({
  selector: 'app-test-startup-page',
  template:
    '<h1>Application service started</h1><p role="status">Frontend process running</p>',
})
class TestStartupPage {}

function configureApp() {
  TestBed.configureTestingModule({
    imports: [App],
    providers: [
      provideRouter(
        [{ path: 'startup', component: TestStartupPage }],
        withDisabledInitialNavigation(),
      ),
    ],
  });
  return TestBed.createComponent(App);
}

describe('App', () => {
  it('shows the loading heading and status before the first route activates', () => {
    const fixture = configureApp();
    fixture.detectChanges();
    const compiled = fixture.nativeElement as HTMLElement;

    expect(compiled.querySelector('h1')?.textContent).toContain(
      'Campus Commander',
    );
    expect(compiled.querySelector('[role="status"]')?.textContent).toContain(
      'Loading the application.',
    );
    expect(compiled.querySelector('app-test-startup-page')).toBeNull();
  });

  it('replaces the loading heading in the same render that activates the first route', async () => {
    const fixture = configureApp();
    fixture.detectChanges();
    const compiled = fixture.nativeElement as HTMLElement;
    expect(compiled.querySelectorAll('h1')).toHaveLength(1);

    await TestBed.inject(Router).navigateByUrl('/startup');

    const headings = compiled.querySelectorAll('h1');
    expect(headings).toHaveLength(1);
    expect(headings[0]?.textContent).toContain('Application service started');
    expect(compiled.querySelector('.initial-loading')).toBeNull();

    fixture.detectChanges();
    expect(compiled.querySelectorAll('h1')).toHaveLength(1);
  });
});

describe('Startup', () => {
  beforeEach(async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockRejectedValue(new Error('Protected startup service unavailable')),
    );
    await TestBed.configureTestingModule({
      imports: [Startup],
    }).compileComponents();
  });

  it('renders truthful Phase 1 startup content', async () => {
    const fixture = TestBed.createComponent(Startup);
    fixture.detectChanges();
    await fixture.whenStable();
    const compiled = fixture.nativeElement as HTMLElement;
    expect(compiled.querySelector('h1')?.textContent).toContain(
      'Application service started',
    );
    expect(compiled.textContent).toContain('Frontend process running');
    expect(compiled.textContent).not.toContain('Sign in');
    await vi.waitFor(() => {
      expect(compiled.textContent).toContain('Installation status unavailable');
    });
  });

  it('renders observed protected startup checks', async () => {
    vi.mocked(fetch).mockResolvedValue(
      new Response(
        JSON.stringify({
          phase: 1,
          status: 'ready',
          checks: [{ name: 'database', status: 'ready' }],
        }),
        { status: 200 },
      ),
    );
    const fixture = TestBed.createComponent(Startup);
    fixture.detectChanges();

    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(fixture.nativeElement.textContent).toContain(
        'Installation checks ready',
      );
      expect(fixture.nativeElement.textContent).toContain('database');
    });
  });
});
