import { TestBed } from '@angular/core/testing';
import { describe, expect, it, vi } from 'vitest';
import type { JobDetail } from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import {
  UserAttributeEditFlow,
  attributeAnswerMessage,
} from './user-attribute-edit-flow';

describe('the card form refusals', () => {
  it('names the size limit with the exact words of the card', () => {
    expect(attributeAnswerMessage(413, { code: 'payload-too-large' })).toBe(
      'The request exceeds the size limit.',
    );
  });

  it('names the category and preview conflicts', () => {
    expect(attributeAnswerMessage(409, { reason: 'category-changed' })).toBe(
      'Another change reached this category. Review the values and save again.',
    );
    expect(attributeAnswerMessage(409, { reason: 'preview-conflict' })).toBe(
      'A value changed in Google after you opened the form. Review the values and save again.',
    );
    expect(attributeAnswerMessage(409, { reason: 'preview-changed' })).toBe(
      'The preview changed. Save the changes again.',
    );
  });

  it('names an expired preview with 410 Gone', () => {
    expect(attributeAnswerMessage(410, { reason: 'preview-expired' })).toBe(
      'The preview expired. Save the changes again.',
    );
  });

  it('keeps the API message of a refused value', () => {
    expect(
      attributeAnswerMessage(422, {
        message: 'Grade level holds a value from 0 to 12.',
      }),
    ).toBe('Grade level holds a value from 0 to 12.');
  });

  it('reads the Google failure of a user read', () => {
    expect(
      attributeAnswerMessage(503, {
        reason: 'user-read-failed',
        failure: 'credential-rejected',
      }),
    ).toContain('Credential rejected');
  });

  it('names a forbidden save and a missing preview', () => {
    expect(attributeAnswerMessage(403, {})).toBe(
      'You do not have permission to set user attribute values.',
    );
    expect(attributeAnswerMessage(404, {})).toBe(
      'Campus Commander could not read the preview. Retry the save.',
    );
  });

  it('gives the grid save and Set attributes their own sentences (W1 to W4)', () => {
    expect(attributeAnswerMessage(422, { reason: 'nothing-to-update' })).toBe(
      'No change needed. The card already holds these values.',
    );
    expect(
      attributeAnswerMessage(422, { reason: 'nothing-to-update' }, 'grid'),
    ).toBe('No change needed. Google already holds these values.');
    expect(attributeAnswerMessage(503, { reason: 'user-read-failed' })).toBe(
      'Campus Commander could not read this user from Google. Your changes are still here.',
    );
    expect(
      attributeAnswerMessage(503, { reason: 'user-read-failed' }, 'grid'),
    ).toBe(
      'Campus Commander could not read the users from Google. Your changes are still here.',
    );
    expect(attributeAnswerMessage(404, {}, 'grid')).toBe(
      'Campus Commander could not read the preview. Select Retry.',
    );
    // A refusal that the server sent keeps its words on every surface.
    expect(attributeAnswerMessage(503, { reason: 'unavailable' }, 'grid')).toBe(
      'Campus Commander refused the save. Your changes are still here.',
    );
    expect(attributeAnswerMessage(500, {}, 'grid')).toBe(
      'Campus Commander refused the save. Your changes are still here.',
    );
  });
});

describe('the job read of a surface', () => {
  function jobFlow(body: unknown): UserAttributeEditFlow {
    TestBed.configureTestingModule({
      providers: [
        {
          provide: AuthStore,
          useValue: { request: vi.fn().mockResolvedValue(Response.json(body)) },
        },
      ],
    });
    return TestBed.inject(UserAttributeEditFlow);
  }

  it('names an unreadable job answer on the grid and keeps the card sentence (W5)', async () => {
    const flow = jobFlow({ displayId: 'UAT-015' });
    expect(await flow.readJob('UAT-015', 'grid')).toEqual({
      ok: false,
      message:
        'Campus Commander could not read the job. Open the job to see the result.',
    });
    expect(await flow.readJob('UAT-015')).toEqual({
      ok: false,
      message: 'The values did not save.',
    });
  });

  it('maps scope-changed with text 2 and carries the reason on reads and confirms (S2-F2)', async () => {
    const text =
      'Your access changed after this preview was prepared. Prepare a new preview.';
    expect(attributeAnswerMessage(409, { reason: 'scope-changed' })).toBe(text);
    expect(
      attributeAnswerMessage(409, { reason: 'scope-changed' }, 'grid'),
    ).toBe(text);
    expect(attributeAnswerMessage(409, { reason: 'preview-changed' })).toBe(
      'The preview changed. Save the changes again.',
    );
    const request = vi.fn();
    TestBed.configureTestingModule({
      providers: [{ provide: AuthStore, useValue: { request } }],
    });
    const flow = TestBed.inject(UserAttributeEditFlow);
    request.mockResolvedValueOnce(
      Response.json({ reason: 'scope-changed' }, { status: 409 }),
    );
    expect(await flow.readTargetsPage('p1', null)).toEqual({
      ok: false,
      message: text,
      reason: 'scope-changed',
    });
    request.mockResolvedValueOnce(
      Response.json({ reason: 'scope-changed' }, { status: 409 }),
    );
    expect(await flow.readTargets('p1', 'grid')).toEqual({
      ok: false,
      message: text,
      reason: 'scope-changed',
    });
    request.mockResolvedValueOnce(
      Response.json({ reason: 'scope-changed' }, { status: 409 }),
    );
    expect(await flow.confirm('p1', 'digest', 'grid')).toEqual({
      ok: false,
      message: text,
      uncertain: false,
      reason: 'scope-changed',
    });
  });
});

/**
 * One read of a value job. Only the status matters to the poller.
 */
function jobAnswer(status: string): { ok: true; value: JobDetail } {
  return {
    ok: true,
    value: { displayId: 'UAT-015', status } as unknown as JobDetail,
  };
}

function flowService(): UserAttributeEditFlow {
  TestBed.configureTestingModule({
    providers: [{ provide: AuthStore, useValue: { request: vi.fn() } }],
  });
  return TestBed.inject(UserAttributeEditFlow);
}

describe('the confirmation of a surface', () => {
  function confirmFlow(body: unknown): UserAttributeEditFlow {
    TestBed.configureTestingModule({
      providers: [
        {
          provide: AuthStore,
          useValue: { request: vi.fn().mockResolvedValue(Response.json(body)) },
        },
      ],
    });
    return TestBed.inject(UserAttributeEditFlow);
  }

  it('names an unreadable confirmation answer on the grid and keeps the card sentence (W3)', async () => {
    const flow = confirmFlow({});
    expect(
      await flow.confirm('example-preview', 'a'.repeat(64), 'grid'),
    ).toEqual({
      ok: false,
      message: 'Campus Commander could not read the preview. Select Retry.',
      uncertain: true,
    });
    expect(await flow.confirm('example-preview', 'a'.repeat(64))).toEqual({
      ok: false,
      message: 'Campus Commander could not read the preview. Retry the save.',
      uncertain: true,
    });
  });
});

describe('the value job observation', () => {
  it('keeps reading after a transient failure (R1-E)', async () => {
    const flow = flowService();
    const read = vi
      .spyOn(flow, 'readJob')
      .mockResolvedValueOnce({
        ok: false,
        message: 'Cannot reach Campus Commander. Your changes are still here.',
      })
      .mockResolvedValueOnce(jobAnswer('running'))
      .mockResolvedValueOnce(jobAnswer('completed'));
    const answer = await flow.waitForJob('UAT-015', 5, 0);
    expect(answer).toEqual(jobAnswer('completed'));
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('settles on a terminal answer at the final allowed read (R1-E)', async () => {
    const flow = flowService();
    const read = vi
      .spyOn(flow, 'readJob')
      .mockResolvedValueOnce(jobAnswer('running'))
      .mockResolvedValueOnce(jobAnswer('completed'));
    const answer = await flow.waitForJob('UAT-015', 2, 0);
    expect(answer).toEqual(jobAnswer('completed'));
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('keeps the receipt when the final read fails', async () => {
    const flow = flowService();
    vi.spyOn(flow, 'readJob')
      .mockResolvedValueOnce(jobAnswer('running'))
      .mockResolvedValueOnce({
        ok: false,
        message: 'Cannot reach Campus Commander. Your changes are still here.',
      });
    const answer = await flow.waitForJob('UAT-015', 2, 0);
    expect(answer.ok).toBe(false);
  });

  it('stops polling when its card ended', async () => {
    const flow = flowService();
    const read = vi
      .spyOn(flow, 'readJob')
      .mockResolvedValue(jobAnswer('running'));
    let reads = 0;
    const answer = await flow.waitForJob('UAT-015', 10, 0, () => {
      reads++;
      return reads > 1;
    });
    expect(answer.ok).toBe(false);
    expect(read.mock.calls.length).toBeLessThan(10);
  });

  it('ends its poll sleep and stops reading when the root injector is destroyed', async () => {
    vi.useFakeTimers();
    try {
      const flow = flowService();
      const read = vi
        .spyOn(flow, 'readJob')
        .mockResolvedValue(jobAnswer('running'));
      const pending = flow.waitForJob('UAT-015', 10, 1000);
      for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      // A test file ends and destroys the root injector while the poll sleep waits.
      TestBed.resetTestingModule();
      expect(vi.getTimerCount()).toBe(0);
      const answer = await pending;
      expect(answer.ok).toBe(false);
      expect(read).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1000);
      expect(read).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
