import { DOCUMENT } from '@angular/common';
import { TestBed } from '@angular/core/testing';
import type { JobDetail, JobStatus } from '@campus/application-contracts';
import { afterEach, expect, it, vi } from 'vitest';
import { AuthStore } from '../auth.store';
import { LiveFeeds } from '../jobs/live-feeds';
import type { JobEventSource } from '../jobs/job-stream';
import { DevicePreviewRefresh } from './device-preview-refresh';

const jobId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const otherJobId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const displayId = 'REF-001';
const principal = '4f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10';

/** The parts of EventSource that the helper uses through JobStream. */
class FakeSource {
  readyState = 0;
  readonly listeners = new Map<string, ((event: Event) => void)[]>();

  addEventListener(name: string, listener: (event: Event) => void): void {
    const listeners = this.listeners.get(name) ?? [];
    listeners.push(listener);
    this.listeners.set(name, listeners);
  }

  close(): void {
    this.readyState = 2;
  }

  emit(name: string, data?: unknown): void {
    const event =
      data === undefined
        ? new Event(name)
        : new MessageEvent(name, {
            data: typeof data === 'string' ? data : JSON.stringify(data),
          });
    for (const listener of this.listeners.get(name) ?? []) listener(event);
  }
}

const jobOf = (status: JobStatus): JobDetail => ({
  jobId,
  displayId,
  revision: 1,
  action: 'refresh-inventory',
  status,
  entityType: 'device',
  scope: { kind: 'devices', deviceCount: 6 },
  requestedBy: { id: principal, displayName: 'District operator' },
  createdAt: '2026-10-19T12:00:00.000Z',
  startedAt: '2026-10-19T12:01:00.000Z',
  finishedAt: null,
  progress: {
    total: 6,
    succeeded: 2,
    failed: 0,
    unknown: 0,
    skipped: 0,
    expired: 0,
    cancelled: 0,
    pending: 4,
  },
  cancelRequest: null,
  failure: null,
  confirmedBy: { id: principal, displayName: 'District operator' },
  previewDisplayId: null,
  changes: null,
  commandType: null,
  statusAction: null,
  deprovisionReason: null,
  targetOrgUnitPaths: null,
  canCancel: false,
  correlationId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  latestActivity: {
    at: '2026-10-19T12:01:00.000Z',
    failed: { count: 0, operations: [] },
    unknown: { count: 0, operations: [] },
  },
  phase: null,
  exportSummary: null,
  importSummary: null,
  exportFile: null,
  importSource: null,
  plan: null,
  importDisplayId: null,
  planJobs: null,
  executionCounts: null,
});

const jobChanged = (
  id: string,
  jobDisplayId = displayId,
): {
  type: 'job-changed';
  jobId: string;
  displayId: string;
  revision: number;
  requestedBy: string;
} => ({
  type: 'job-changed',
  jobId: id,
  displayId: jobDisplayId,
  revision: 2,
  requestedBy: principal,
});

async function flush(): Promise<void> {
  for (let index = 0; index < 3; index++) {
    await new Promise((resolve) => setTimeout(resolve));
  }
}

function setup(answer: (displayId: string) => Promise<Response>) {
  const request = vi.fn((path: string) => {
    const id = path.slice('/api/jobs/'.length);
    return answer(decodeURIComponent(id));
  });
  TestBed.configureTestingModule({
    providers: [
      {
        provide: DOCUMENT,
        useValue: {
          visibilityState: 'visible',
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
        },
      },
      { provide: AuthStore, useValue: { request } },
    ],
  });
  const feeds = TestBed.inject(LiveFeeds);
  feeds.timeout = 0;
  const refresh = TestBed.inject(DevicePreviewRefresh);
  const sources: FakeSource[] = [];
  const opened: string[] = [];
  refresh.eventSource = (url) => {
    opened.push(url);
    const source = new FakeSource();
    sources.push(source);
    return source as unknown as JobEventSource;
  };
  return { refresh, request, sources, opened };
}

afterEach(() => {
  TestBed.resetTestingModule();
});

it('reads the job on a matching event and settles once at a terminal status', async () => {
  let status: JobStatus = 'running';
  const { refresh, request, sources, opened } = setup(() =>
    Promise.resolve(Response.json(jobOf(status))),
  );
  const settled = vi.fn();
  refresh.follow(jobId, settled);
  expect(opened).toEqual(['/api/events']);
  expect(sources).toHaveLength(1);

  sources[0].emit('job-changed', jobChanged(jobId));
  await flush();
  expect(request).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledWith(`/api/jobs/${displayId}`);
  expect(settled).not.toHaveBeenCalled();

  status = 'completed';
  sources[0].emit('job-changed', jobChanged(jobId));
  await flush();
  expect(request).toHaveBeenCalledTimes(2);
  expect(settled).toHaveBeenCalledTimes(1);

  // The subscription ended, so a later event reads nothing and settles nothing again.
  sources[0].emit('job-changed', jobChanged(jobId));
  await flush();
  expect(request).toHaveBeenCalledTimes(2);
  expect(settled).toHaveBeenCalledTimes(1);
});

it('ignores another job ID and malformed data, and keeps following after a failed read', async () => {
  let fail = true;
  let status: JobStatus = 'failed';
  const { refresh, request, sources } = setup(() => {
    if (fail) return Promise.reject(new TypeError('offline'));
    return Promise.resolve(Response.json(jobOf(status)));
  });
  const settled = vi.fn();
  refresh.follow(jobId, settled);

  sources[0].emit('job-changed', jobChanged(otherJobId));
  sources[0].emit('job-changed', 'not-json');
  await flush();
  expect(request).not.toHaveBeenCalled();

  sources[0].emit('job-changed', jobChanged(jobId));
  await flush();
  expect(request).toHaveBeenCalledTimes(1);
  expect(settled).not.toHaveBeenCalled();

  status = 'running';
  fail = false;
  sources[0].emit('job-changed', jobChanged(jobId));
  await flush();
  expect(request).toHaveBeenCalledTimes(2);
  expect(settled).not.toHaveBeenCalled();

  status = 'cancelled';
  sources[0].emit('job-changed', jobChanged(jobId));
  await flush();
  expect(request).toHaveBeenCalledTimes(3);
  expect(settled).toHaveBeenCalledTimes(1);
});

it('stop ends the subscription and drops a late job answer', async () => {
  let resolveAnswer: (response: Response) => void = () => undefined;
  const { refresh, request, sources } = setup(
    () =>
      new Promise<Response>((resolve) => {
        resolveAnswer = resolve;
      }),
  );
  const settled = vi.fn();
  refresh.follow(jobId, settled);
  sources[0].emit('job-changed', jobChanged(jobId));
  await flush();
  expect(request).toHaveBeenCalledTimes(1);

  refresh.stop();
  resolveAnswer(Response.json(jobOf('completed')));
  await flush();
  expect(settled).not.toHaveBeenCalled();

  sources[0].emit('job-changed', jobChanged(jobId));
  await flush();
  expect(request).toHaveBeenCalledTimes(1);
});

it('a new follow replaces the earlier subscription', async () => {
  let status: JobStatus = 'completed';
  const { refresh, request, sources } = setup(() =>
    Promise.resolve(Response.json(jobOf(status))),
  );
  const first = vi.fn();
  const second = vi.fn();
  refresh.follow(jobId, first);
  refresh.follow(otherJobId, second);
  expect(sources).toHaveLength(2);

  sources[0].emit('job-changed', jobChanged(jobId));
  await flush();
  expect(request).not.toHaveBeenCalled();

  status = 'needs-review';
  sources[1].emit('job-changed', jobChanged(otherJobId));
  await flush();
  expect(request).toHaveBeenCalledTimes(1);
  expect(first).not.toHaveBeenCalled();
  expect(second).toHaveBeenCalledTimes(1);
});
