import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  importUploadLimit,
  proxyApplication,
  requestDeadline,
  userPreviewBodyLimit,
} from './application-edge.mjs';

/** The value preview body cap of card K23b, in wire bytes: 64 MiB. */
const PREVIEW_CAP = 67_108_864;

test('application routes require Phase 3 and exact methods and paths', async () => {
  const listen = (server) =>
    new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = (server) => `http://127.0.0.1:${server.address().port}`;
  const frontend = http.createServer((request, response) =>
    response.end('frontend'),
  );
  const api = http.createServer((request, response) => response.end('api'));
  let edge;
  try {
    await listen(frontend);
    await listen(api);
    let phase = 3;
    edge = http.createServer((request, response) =>
      proxyApplication(
        request,
        response,
        {
          frontend: { url: new URL(origin(frontend)) },
          api: { url: new URL(origin(api)) },
        },
        origin(edge),
        phase,
      ),
    );
    await listen(edge);
    const id = '11111111-1111-4111-8111-111111111111';
    const customerId = 'C'.repeat(32);
    const schoolIds = Array.from({ length: 256 }, () => randomUUID());
    const grantBody = {
      expectedVersion: 2147483647,
      actorVersion: 2147483647,
      enabled: true,
      grants: schoolIds.map((schoolId) => ({
        action: 'security-events:read',
        scope: { kind: 'school', schoolId, customerId },
      })),
      schoolRevisions: schoolIds.map((schoolId) => ({
        schoolId,
        customerId,
        revision: 2147483647,
      })),
      invitationIds: Array.from({ length: 50 }, () => randomUUID()),
      confirmation: 'change-platform-access',
    };
    const confirmation = JSON.stringify(grantBody);
    assert.ok(Buffer.byteLength(confirmation) > 65536);
    for (const operation of ['review', 'access']) {
      assert.equal(
        (
          await fetch(`${origin(edge)}/api/platform-users/${id}/${operation}`, {
            method: 'POST',
            body:
              operation === 'access'
                ? confirmation
                : JSON.stringify({
                    expectedVersion: 2147483647,
                    enabled: true,
                    grants: grantBody.grants,
                  }),
          })
        ).status,
        200,
      );
      assert.equal(
        (
          await fetch(`${origin(edge)}/api/platform-users/${id}/${operation}`, {
            method: 'POST',
            body: 'x'.repeat(98305),
          })
        ).status,
        413,
      );
    }
    assert.equal(
      (
        await fetch(`${origin(edge)}/api/google-connection/candidates`, {
          method: 'POST',
          body: 'x'.repeat(12000),
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await fetch(`${origin(edge)}/api/google-connection/candidates`, {
          method: 'POST',
          body: 'x'.repeat(65537),
        })
      ).status,
      413,
    );
    assert.equal(
      (
        await fetch(
          `${origin(edge)}/api/google-connection/candidates/${id}/confirm`,
          { method: 'POST', body: 'x'.repeat(4097) },
        )
      ).status,
      413,
    );
    const routes = [
      ['GET', '/api/schools', 'api'],
      ['GET', `/api/schools/${id}`, 'api'],
      ['GET', `/api/schools/${id}/audit`, 'api'],
      ['GET', `/api/schools/reviews/${id}`, 'api'],
      ['POST', '/api/schools/reviews', 'api'],
      ['POST', `/api/schools/reviews/${id}/confirm`, 'api'],
      ['GET', '/api/schools/references', 'api'],
      ['POST', '/api/schools/references/refresh', 'api'],
      ['GET', '/api/customer', 'api'],
      ['GET', `/api/customer/receipts/${id}`, 'api'],
      ['POST', '/api/customer/settings', 'api'],
      ['GET', '/api/customer/time-zone', 'api'],
      ['POST', '/api/customer/time-zone', 'api'],
      ['GET', '/api/job-settings', 'api'],
      ['GET', `/api/job-settings/receipts/${id}`, 'api'],
      ['POST', '/api/job-settings', 'api'],
      ['GET', '/customer-settings', 'frontend'],
      ['GET', '/schools', 'frontend'],
      ['GET', '/api/google-connection', 'api'],
      ['GET', '/api/google-connection/health', 'api'],
      ['GET', '/api/google-connection/credentials', 'api'],
      ['POST', '/api/google-connection/replacements', 'api'],
      ['POST', `/api/google-connection/replacements/${id}/activate`, 'api'],
      ['POST', '/api/google-connection/credentials/rotate-key', 'api'],
      ['POST', '/api/google-connection/credentials/disconnect', 'api'],
      ['POST', '/api/google-connection/health/check', 'api'],
      ['GET', `/api/google-connection/candidates/${id}`, 'api'],
      ['POST', '/api/google-connection/candidates', 'api'],
      ['POST', '/api/google-connection/check', 'api'],
      ['POST', `/api/google-connection/candidates/${id}/confirm`, 'api'],
      ['GET', '/api/google-connection/drive', 'api'],
      ['POST', '/api/google-connection/drive', 'api'],
      ['GET', '/invitations', 'frontend'],
      ['GET', '/platform-users', 'frontend'],
      ['GET', '/invitation', 'frontend'],
      ['GET', '/google-connection', 'frontend'],
      ['GET', '/api/auth/invitations', 'api'],
      ['GET', '/api/auth/invitations/status', 'api'],
      ['POST', '/api/auth/invitations', 'api'],
      ['POST', '/api/auth/invitations/redeem', 'api'],
      ['POST', `/api/auth/invitations/${id}/confirm`, 'api'],
      ['POST', `/api/auth/invitations/${id}/revoke`, 'api'],
      ['GET', '/api/platform-users', 'api'],
      ['GET', `/api/platform-users/${id}`, 'api'],
      ['GET', `/api/platform-users/${id}/receipts`, 'api'],
      ['POST', `/api/platform-users/${id}/review`, 'api'],
      ['POST', `/api/platform-users/${id}/access`, 'api'],
      ['GET', '/api/devices/sync', 'api'],
      ['POST', '/api/devices/sync', 'api'],
      ['POST', '/api/devices/query', 'api'],
      ['POST', '/api/devices/groups', 'api'],
      ['POST', '/api/devices/selection', 'api'],
      ['POST', '/api/devices/selection/ops', 'api'],
      ['POST', '/api/devices/selection/refresh', 'api'],
      ['POST', '/api/devices/selection/resolve', 'api'],
      ['POST', '/api/devices/domain/refresh', 'api'],
      ['POST', '/api/devices/by-ids', 'api'],
      ['POST', '/api/devices/freshness', 'api'],
      ['GET', '/api/devices/synthetic-device-1', 'api'],
      ['GET', '/api/devices/org-units', 'api'],
      ['GET', '/api/devices/fleet-status?timeZone=America%2FNew_York', 'api'],
      ['GET', '/api/users/sync', 'api'],
      ['POST', '/api/users/sync', 'api'],
      ['POST', '/api/users/query', 'api'],
      ['POST', '/api/users/by-ids', 'api'],
      ['POST', '/api/users/freshness', 'api'],
      ['POST', '/api/users/selection', 'api'],
      ['POST', '/api/users/selection/ops', 'api'],
      ['POST', '/api/users/selection/refresh', 'api'],
      ['POST', '/api/users/selection/resolve', 'api'],
      ['POST', '/api/users/domain/refresh', 'api'],
      ['GET', '/api/users/synthetic-user-1', 'api'],
      ['GET', '/api/users/org-units', 'api'],
      ['GET', '/api/users/fleet-status', 'api'],
      ['GET', '/api/users/attribute-categories', 'api'],
      ['POST', '/api/users/attribute-categories/refresh', 'api'],
      // Card K15 stores one category plan, reads it, and confirms it.
      ['GET', `/api/users/attribute-categories/plans/${id}`, 'api'],
      ['POST', '/api/users/attribute-categories/plans', 'api'],
      ['POST', `/api/users/attribute-categories/plans/${id}/confirm`, 'api'],
      // Card K23 stores one value preview, reads it, pages its rows, and confirms it.
      ['POST', '/api/users/attribute-previews', 'api'],
      ['GET', `/api/users/attribute-previews/${id}`, 'api'],
      ['GET', `/api/users/attribute-previews/${id}/targets`, 'api'],
      ['POST', `/api/users/attribute-previews/${id}/confirm`, 'api'],
      // Users S4-B3: the destination picker, one account preview, and the actions of one user.
      ['GET', '/api/users/account-org-units', 'api'],
      ['POST', '/api/users/account-previews', 'api'],
      ['GET', `/api/users/account-previews/${id}`, 'api'],
      ['GET', `/api/users/account-previews/${id}/targets?view=all`, 'api'],
      ['POST', `/api/users/account-previews/${id}/confirm`, 'api'],
      ['GET', '/api/users/synthetic-user-1/account-actions', 'api'],
      // Users S5-B5: the user export start and its file download.
      ['POST', '/api/users/exports', 'api'],
      ['GET', '/api/users/exports/EXP-001/file', 'api'],
      // A single device segment still reads as a device route, and only a POST to it streams.
      ['GET', '/api/devices/imports', 'api'],
      ['GET', '/devices', 'frontend'],
      ['GET', '/devices/synthetic-device-1', 'frontend'],
      ['GET', '/users', 'frontend'],
      ['GET', '/fleet-status', 'frontend'],
      ['GET', '/job-settings', 'frontend'],
      ['GET', '/users/synthetic-user-1', 'frontend'],
      ['GET', '/api/jobs', 'api'],
      ['GET', '/api/jobs/UPD-001', 'api'],
      ['GET', '/api/jobs/UPD-001/operations', 'api'],
      ['POST', '/api/jobs/UPD-001/operations/1/reconcile', 'api'],
      ['POST', '/api/jobs/UPD-001/cancel', 'api'],
      ['GET', '/api/jobs/UPD-001/schedule', 'api'],
      ['POST', '/api/jobs/UPD-001/schedule', 'api'],
      ['POST', '/api/jobs/UPD-001/schedule/change', 'api'],
      ['POST', '/api/jobs/UPD-001/schedule/pause', 'api'],
      ['POST', '/api/jobs/UPD-001/schedule/resume', 'api'],
      ['POST', '/api/jobs/UPD-001/schedule/delete', 'api'],
      ['GET', '/api/job-schedules', 'api'],
      ['GET', '/api/job-schedules/SCH-001', 'api'],
      ['GET', '/api/jobs/UPD-001/executions', 'api'],
      ['GET', '/api/jobs/UPD-001/targets', 'api'],
      ['POST', '/api/jobs/REF-001/cancel', 'api'],
      ['GET', '/api/jobs/CMD-001', 'api'],
      ['GET', '/api/jobs/CMD-001/operations', 'api'],
      ['POST', '/api/jobs/CMD-001/operations/1/reconcile', 'api'],
      ['GET', '/api/jobs/STS-001', 'api'],
      ['POST', '/api/jobs/STS-001/operations/1/reconcile', 'api'],
      // The one import job of Execute (IMP-2 addendum G2) reads and cancels by its CHG ID.
      ['GET', '/api/jobs/CHG-001', 'api'],
      ['GET', '/api/jobs/CHG-001/operations', 'api'],
      ['POST', '/api/jobs/CHG-001/operations/1/reconcile', 'api'],
      ['POST', '/api/jobs/CHG-001/cancel', 'api'],
      ['GET', '/api/jobs/activity', 'api'],
      ['POST', '/api/jobs/activity/seen', 'api'],
      ['GET', '/api/jobs/requesters', 'api'],
      // The one stream carries the job feed and the device feed.
      ['GET', '/api/events', 'api'],
      ['GET', '/api/devices/updates/access', 'api'],
      ['GET', '/api/devices/updates/org-units', 'api'],
      ['POST', '/api/devices/updates/access/check', 'api'],
      ['POST', '/api/devices/updates/previews', 'api'],
      ['POST', '/api/devices/updates/edit-previews', 'api'],
      ['GET', `/api/devices/updates/previews/${id}`, 'api'],
      ['GET', `/api/devices/updates/previews/${id}/targets`, 'api'],
      ['POST', `/api/devices/updates/previews/${id}/confirm`, 'api'],
      ['POST', '/api/devices/commands/previews', 'api'],
      ['GET', `/api/devices/commands/previews/${id}`, 'api'],
      ['GET', `/api/devices/commands/previews/${id}/targets`, 'api'],
      ['POST', `/api/devices/commands/previews/${id}/confirm`, 'api'],
      ['POST', '/api/devices/status-changes/previews', 'api'],
      ['GET', `/api/devices/status-changes/previews/${id}`, 'api'],
      ['GET', `/api/devices/status-changes/previews/${id}/targets`, 'api'],
      ['POST', `/api/devices/status-changes/previews/${id}/confirm`, 'api'],
      ['GET', '/jobs', 'frontend'],
      ['GET', '/jobs/UPD-001', 'frontend'],
      ['GET', '/jobs/schedules/SCH-004', 'frontend'],
      // The job page of the one import job (IMP-2 addendum G2).
      ['GET', '/jobs/CHG-001', 'frontend'],
      // The export and import paths of design section 1.
      ['POST', '/api/devices/exports', 'api'],
      ['GET', '/api/devices/exports/EXP-001/file', 'api'],
      [
        'POST',
        '/api/devices/imports?mode=sync-all&name=devices-2026-10-29.csv',
        'api',
      ],
      ['POST', '/api/devices/imports/IMP-001/revalidate', 'api'],
      ['GET', '/api/devices/imports/IMP-001/report', 'api'],
      ['GET', '/api/devices/imports/IMP-001/rejected', 'api'],
      ['POST', '/api/devices/imports/IMP-001/execute', 'api'],
      ['POST', '/api/devices/imports/IMP-001/cancel', 'api'],
      // Job routes and job pages carry both file kinds.
      ['GET', '/api/jobs/EXP-001', 'api'],
      ['GET', '/api/jobs/EXP-001/operations', 'api'],
      ['POST', '/api/jobs/EXP-001/cancel', 'api'],
      ['GET', '/api/jobs/IMP-001', 'api'],
      ['GET', '/api/jobs/IMP-001/operations', 'api'],
      ['POST', '/api/jobs/IMP-001/cancel', 'api'],
      ['GET', '/jobs/EXP-001', 'frontend'],
      ['GET', '/jobs/IMP-001', 'frontend'],
      // A category job of document B section 7.1 reaches its header, its operations, its cancel,
      // and its page. A value job of section 7.2 answers a UAT receipt, so the dialog reads it here.
      ['GET', '/api/jobs/CAT-001', 'api'],
      ['GET', '/api/jobs/CAT-001/operations', 'api'],
      ['GET', '/api/jobs/CAT-001/attribute-rows', 'api'],
      ['POST', '/api/jobs/CAT-001/cancel', 'api'],
      ['GET', '/jobs/CAT-001', 'frontend'],
      ['GET', '/api/jobs/UAT-001', 'api'],
      ['GET', '/api/jobs/UAT-001/operations', 'api'],
      ['GET', '/api/jobs/UAT-001/attribute-rows?view=failed&limit=100', 'api'],
      ['POST', '/api/jobs/UAT-001/operations/1/reconcile', 'api'],
      ['POST', '/api/jobs/UAT-001/cancel', 'api'],
      ['GET', '/jobs/UAT-001', 'frontend'],
      // An account job of the S4 design carries a UAC ID and reads its own result rows.
      ['GET', '/api/jobs/UAC-001', 'api'],
      ['GET', '/api/jobs/UAC-001/account-rows?view=failed&limit=100', 'api'],
      ['GET', '/api/jobs/UAC-001/executions', 'api'],
      ['POST', '/api/jobs/UAC-001/cancel', 'api'],
      ['GET', '/jobs/UAC-001', 'frontend'],
      // The three Drive routes of design section 1 and the Drive import submission. A file ID
      // holds 1 to 128 letters, digits, hyphens, or underscores.
      ['GET', '/api/google/drive', 'api'],
      ['POST', '/api/google/drive/session', 'api'],
      ['GET', '/api/google/drive/files/synthetic-file-1/tabs', 'api'],
      ['GET', `/api/google/drive/files/${'x'.repeat(128)}/tabs`, 'api'],
      ['POST', '/api/devices/imports/drive', 'api'],
      // Card S1-B5: the eight access reads, the nine access writes, and the three access pages.
      ['GET', '/api/access/me', 'api'],
      ['GET', '/api/access/permissions', 'api'],
      ['GET', '/api/access/roles', 'api'],
      ['GET', `/api/access/roles/${id}`, 'api'],
      ['POST', '/api/access/roles', 'api'],
      ['POST', `/api/access/roles/${id}`, 'api'],
      ['POST', `/api/access/roles/${id}/delete`, 'api'],
      ['GET', '/api/access/org-units', 'api'],
      ['POST', '/api/access/org-units/refresh', 'api'],
      ['GET', '/api/access/collections', 'api'],
      ['GET', `/api/access/collections/${id}`, 'api'],
      ['POST', '/api/access/collections', 'api'],
      ['POST', `/api/access/collections/${id}`, 'api'],
      ['POST', `/api/access/collections/${id}/delete`, 'api'],
      ['GET', '/api/access/assignments', 'api'],
      ['POST', '/api/access/assignments', 'api'],
      ['POST', `/api/access/assignments/${id}/delete`, 'api'],
      ['GET', '/access/roles', 'frontend'],
      ['GET', '/access/collections', 'frontend'],
      ['GET', '/access/assignments', 'frontend'],
      // Audit cards 11, 12, 14, and 15: the Audit page, its reads, the report start, the report
      // file, and the RPT jobs reach the edge at phase 3.
      ['GET', '/audit-records', 'frontend'],
      ['GET', '/api/audit/records', 'api'],
      [
        'GET',
        '/api/audit/records?source=jobs&entityType=device&entityId=synthetic-device-1&limit=50',
        'api',
      ],
      ['GET', '/api/audit/people?query=&limit=20', 'api'],
      ['POST', '/api/audit/reports', 'api'],
      ['GET', '/api/audit/reports/RPT-001/file', 'api'],
      ['GET', '/api/audit/reports/RPT-001/file?execution=2', 'api'],
      ['GET', '/api/jobs/RPT-001', 'api'],
      ['GET', '/api/jobs/RPT-001/executions', 'api'],
      ['GET', '/api/jobs/RPT-001/operations', 'api'],
      ['POST', '/api/jobs/RPT-001/cancel', 'api'],
      ['GET', '/jobs/RPT-001', 'frontend'],
    ];
    for (const [method, path, expected] of routes) {
      const response = await fetch(`${origin(edge)}${path}`, { method });
      assert.equal(response.status, 200, `${method} ${path}`);
      assert.equal(await response.text(), expected);
      assert.equal(response.headers.get('cache-control'), 'no-store');
    }
    // G16: the new read paths admit GET and HEAD, and no write method.
    for (const path of [
      '/api/job-schedules',
      '/api/job-schedules/SCH-001',
      '/api/jobs/UPD-001/executions',
      '/api/jobs/UPD-001/targets',
      '/audit-records',
      '/api/audit/records',
      '/api/audit/people',
      '/api/audit/reports/RPT-001/file',
    ]) {
      const response = await fetch(`${origin(edge)}${path}`, {
        method: 'HEAD',
      });
      assert.equal(response.status, 200, `HEAD ${path}`);
    }
    for (const [method, path, status] of [
      ['POST', '/api/schools', 405],
      ['GET', '/api/devices', 404],
      ['GET', '/jobs/UPD-001/receipt', 404],
      ['GET', '/jobs/schedules/abc', 404],
      ['GET', '/devices/update', 404],
      ['GET', `/devices/update/previews/${id}`, 404],
      ['GET', `/devices/update/previews/${id}/confirm`, 404],
      ['GET', '/devices/a/b', 404],
      ['GET', `/users/${'x'.repeat(129)}`, 404],
      ['GET', '/api/devices/a/b', 404],
      ['GET', `/api/devices/${'x'.repeat(129)}`, 404],
      ['POST', '/api/devices/synthetic-device-1', 405],
      ['POST', '/api/devices/fleet-status', 405],
      ['POST', '/api/users/synthetic-user-1', 405],
      ['POST', '/api/users/fleet-status', 405],
      ['GET', '/api/users/a/b', 404],
      ['GET', `/api/users/${'x'.repeat(129)}`, 404],
      // The plan paths take one UUID plan ID, no extra segment, and one method each.
      ['GET', '/api/users/attribute-categories/plans/not-a-uuid', 404],
      ['POST', '/api/users/attribute-categories/plans/not-a-uuid/confirm', 404],
      ['GET', `/api/users/attribute-categories/plans/${id}/extra`, 404],
      [
        'POST',
        `/api/users/attribute-categories/plans/${id}/confirm/extra`,
        404,
      ],
      ['GET', '/api/users/attribute-categories/plans', 405],
      ['POST', `/api/users/attribute-categories/plans/${id}`, 405],
      ['GET', `/api/users/attribute-categories/plans/${id}/confirm`, 405],
      // The value preview paths take one UUID preview ID, no extra segment, and one method each.
      ['GET', '/api/users/attribute-previews', 405],
      ['GET', `/api/users/attribute-previews/${id}/confirm`, 405],
      ['POST', `/api/users/attribute-previews/${id}`, 405],
      ['POST', `/api/users/attribute-previews/${id}/targets`, 405],
      ['GET', '/api/users/attribute-previews/not-a-uuid', 404],
      ['GET', `/api/users/attribute-previews/${id}/private`, 404],
      ['GET', `/api/users/attribute-previews/${id}/targets/extra`, 404],
      ['POST', '/api/users/attribute-previews/not-a-uuid/confirm', 404],
      ['POST', `/api/users/attribute-previews/${id}/confirm/extra`, 404],
      // The account paths of S4-B3 follow the same rules. The preview words and the picker word
      // are never a user ID.
      ['GET', '/api/users/account-previews', 405],
      ['GET', `/api/users/account-previews/${id}/confirm`, 405],
      ['POST', `/api/users/account-previews/${id}`, 405],
      ['POST', `/api/users/account-previews/${id}/targets`, 405],
      ['POST', '/api/users/account-org-units', 405],
      ['POST', '/api/users/synthetic-user-1/account-actions', 405],
      ['GET', '/api/users/account-previews/not-a-uuid', 404],
      ['GET', '/api/users/account-previews/not-a-uuid/targets', 404],
      ['POST', '/api/users/account-previews/not-a-uuid/confirm', 404],
      ['GET', `/api/users/account-previews/${id}/extra`, 404],
      ['GET', `/api/users/account-previews/${id}/targets/extra`, 404],
      ['POST', `/api/users/account-previews/${id}/confirm/extra`, 404],
      ['POST', '/api/users/account-previews/extra', 404],
      ['GET', '/api/users/account-org-units/extra', 404],
      ['GET', '/api/users/synthetic-user-1/account-actions/extra', 404],
      ['GET', `/api/users/${'x'.repeat(129)}/account-actions`, 404],
      ['GET', '/api/users/account-previews/account-actions', 404],
      ['GET', '/api/users/attribute-previews/account-actions', 404],
      ['GET', '/api/users/account-org-units/account-actions', 404],
      // Users S5-B5: the export routes keep one method each and the EXP form.
      ['GET', '/api/users/exports', 405],
      ['GET', '/api/users/exports/account-actions', 404],
      ['POST', '/api/users/exports/EXP-001/file', 405],
      ['GET', '/api/users/exports/UPD-001/file', 404],
      ['GET', '/api/users/exports/EXP-1/file', 404],
      ['GET', '/api/users/exports/EXP-001', 404],
      ['GET', '/api/users/exports/EXP-001/file/extra', 404],
      ['POST', '/api/devices/selection/other', 404],
      ['POST', '/api/devices/by-ids/extra', 404],
      ['GET', '/api/devices/selection/ops', 405],
      ['PUT', '/api/devices/groups', 405],
      ['GET', '/api/schools/reviews', 405],
      ['POST', `/api/schools/${id}`, 405],
      ['GET', `/api/schools/reviews/${id}/confirm`, 405],
      ['GET', '/api/schools/not-a-uuid', 404],
      ['GET', `/api/schools/reviews/${id}/audit`, 404],
      ['POST', '/api/schools/references', 405],
      ['GET', '/api/schools/references/refresh', 405],
      ['GET', '/api/schools/references/private', 404],
      ['POST', '/api/google-connection/health', 405],
      ['GET', '/api/google-connection/health/check', 405],
      ['GET', '/api/google-connection/health/private', 404],
      ['POST', '/api/customer', 405],
      ['GET', '/api/customer/settings', 405],
      ['POST', `/api/customer/receipts/${id}`, 405],
      ['GET', '/api/customer/receipts/not-a-uuid', 404],
      ['POST', `/api/job-settings/receipts/${id}`, 405],
      ['GET', '/api/job-settings/receipts/not-a-uuid', 404],
      ['GET', '/api/job-settings/private', 404],
      ['POST', '/api/job-settings/receipts', 404],
      ['GET', `/api/auth/invitations/${id}/confirm`, 405],
      ['POST', '/api/auth/invitations/status', 405],
      ['DELETE', '/api/auth/invitations', 405],
      ['POST', '/api/auth/invitations/not-a-uuid/revoke', 404],
      ['POST', `/api/auth/invitations/${id}/arbitrary`, 404],
      ['GET', '/api/auth/invitations/private', 404],
      ['GET', `/api/platform-users/${id}/access`, 405],
      ['POST', `/api/platform-users/${id}`, 405],
      ['POST', `/api/platform-users/${id}/receipts`, 405],
      ['POST', '/api/platform-users/not-a-uuid/access', 404],
      ['POST', '/api/jobs', 405],
      ['GET', '/api/jobs/activity/seen', 405],
      ['POST', '/api/jobs/UPD-001', 405],
      ['POST', '/api/jobs/UPD-001/operations', 405],
      ['GET', '/api/jobs/UPD-001/operations/1/reconcile', 405],
      // The schedule read and its five writes of slice 11a.
      ['GET', '/api/jobs/UPD-001/schedule/pause', 405],
      ['GET', '/api/jobs/UPD-001/schedule/change', 405],
      ['PUT', '/api/jobs/UPD-001/schedule', 405],
      ['POST', '/api/jobs/UPD-001/schedule/run', 404],
      ['POST', '/api/jobs/UPD-001/schedule/change/extra', 404],
      // The schedule list and read of slice 11c1 are reads alone.
      ['POST', '/api/job-schedules', 405],
      ['POST', '/api/job-schedules/SCH-001', 405],
      ['GET', '/api/job-schedules/abc', 404],
      ['GET', '/api/job-schedules/SCH-01', 404],
      ['POST', '/api/jobs/UPD-001/executions', 405],
      ['POST', '/api/jobs/UPD-001/targets', 405],
      ['GET', '/api/jobs/UPD-001/executions/extra', 404],
      ['GET', '/api/jobs/UPD-001/targets/extra', 404],
      ['POST', '/api/customer/time-zone/extra', 404],
      ['GET', '/api/customer/time-zone/private', 404],
      ['POST', '/api/events', 405],
      // The one stream answers GET alone. Its HEAD request answers 405, not the upstream.
      ['HEAD', '/api/events', 405],
      ['POST', '/api/jobs/requesters', 405],
      ['GET', '/api/jobs/not-a-display-id', 404],
      ['GET', '/api/jobs/UPD-001/private', 404],
      ['POST', '/api/jobs/UPD-001/operations/0/reconcile', 404],
      ['POST', '/api/jobs/UPD-001/operations/one/reconcile', 404],
      // The cancel route takes one display ID and no part after it.
      ['GET', '/api/jobs/UPD-001/cancel', 405],
      ['POST', '/api/jobs/UPD-001/cancel/extra', 404],
      ['POST', '/api/jobs/UPD-001/cancelled', 404],
      ['POST', '/api/jobs/activity/cancel', 404],
      ['POST', '/api/jobs/not-a-display-id/cancel', 404],
      // A CHG ID of fewer than three digits, or with a field suffix, names no job.
      ['GET', '/api/jobs/CHG-01', 404],
      ['GET', '/api/jobs/CHG-001-1', 404],
      ['POST', '/api/jobs/CHG-001', 405],
      ['GET', '/jobs/CHG-01', 404],
      ['GET', '/api/devices/updates/access/check', 405],
      ['POST', '/api/devices/updates/access', 405],
      ['GET', '/api/devices/updates/previews', 405],
      ['GET', '/api/devices/updates/edit-previews', 405],
      ['POST', `/api/devices/updates/previews/${id}`, 405],
      ['GET', `/api/devices/updates/previews/${id}/confirm`, 405],
      ['POST', `/api/devices/updates/previews/${id}/targets`, 405],
      ['GET', '/api/devices/updates/previews/not-a-uuid', 404],
      ['GET', '/api/devices/commands/previews', 405],
      ['POST', `/api/devices/commands/previews/${id}`, 405],
      ['GET', `/api/devices/commands/previews/${id}/confirm`, 405],
      ['POST', `/api/devices/commands/previews/${id}/targets`, 405],
      ['GET', '/api/devices/status-changes/previews', 405],
      ['POST', `/api/devices/status-changes/previews/${id}`, 405],
      ['GET', `/api/devices/status-changes/previews/${id}/confirm`, 405],
      ['POST', `/api/devices/status-changes/previews/${id}/targets`, 405],
      ['GET', '/api/devices/status-changes/previews/not-a-uuid', 404],
      ['PUT', '/api/devices/commands/previews', 405],
      // The file routes are reads, and the other new paths keep one method each.
      ['POST', '/api/devices/exports/EXP-001/file', 405],
      ['GET', '/api/devices/imports/IMP-001/execute', 405],
      ['GET', '/api/devices/imports/IMP-001/cancel', 405],
      ['GET', '/api/devices/imports/IMP-001/revalidate', 405],
      ['POST', '/api/devices/imports/IMP-001/report', 405],
      ['POST', '/api/devices/imports/IMP-001/rejected', 405],
      // A file path names the job kind of its own route, so another kind answers 404.
      ['GET', '/api/devices/exports/UPD-001/file', 404],
      ['GET', '/api/devices/imports/UPD-001/report', 404],
      ['POST', '/api/devices/imports/EXP-001/cancel', 404],
      ['GET', '/api/devices/exports/EXP-001', 404],
      ['POST', '/api/devices/imports/IMP-001', 404],
      ['GET', '/api/devices/imports/IMP-1/report', 404],
      ['POST', '/api/devices/imports/IMP-001/execute/extra', 404],
      ['GET', '/api/jobs/EXP-1', 404],
      ['GET', '/api/jobs/IMP-1/operations', 404],
      // A category display ID keeps three digits, and an unknown prefix stays refused.
      ['GET', '/api/jobs/CAT-01', 404],
      ['GET', '/api/jobs/CAT-01/operations', 404],
      ['POST', '/api/jobs/CAT-01/cancel', 404],
      ['GET', '/api/jobs/XYZ-001', 404],
      ['GET', '/jobs/CAT-01', 404],
      ['GET', '/jobs/XYZ-001', 404],
      // A value display ID keeps three digits and its own prefix.
      ['GET', '/api/jobs/UAT-01', 404],
      ['GET', '/api/jobs/UAT-01/operations', 404],
      ['POST', '/api/jobs/UAT-01/cancel', 404],
      ['POST', '/api/jobs/UAT-01/operations/1/reconcile', 404],
      ['GET', '/jobs/UAT-01', 404],
      // An account display ID keeps three digits, and its rows are one read.
      ['GET', '/api/jobs/UAC-01', 404],
      ['GET', '/api/jobs/UAC-01/account-rows', 404],
      ['GET', '/jobs/UAC-01', 404],
      ['POST', '/api/jobs/UAC-001/account-rows', 405],
      ['GET', '/api/jobs/UAC-001/account-rows/extra', 404],
      // A bad Drive file ID answers 404, and each Drive path keeps one method.
      ['GET', `/api/google/drive/files/${'x'.repeat(129)}/tabs`, 404],
      ['GET', '/api/google/drive/files/not.a.file/tabs', 404],
      ['GET', '/api/google/drive/files/synthetic-file-1', 404],
      ['GET', '/api/google/drive/files/synthetic-file-1/tabs/extra', 404],
      ['GET', '/api/google/drive/session', 405],
      ['POST', '/api/google/drive', 405],
      ['POST', '/api/google/drive/files/synthetic-file-1/tabs', 405],
      ['PUT', '/api/google/drive/session', 405],
      ['POST', '/api/google/drive/session/extra', 404],
      ['GET', '/api/devices/imports/drive', 405],
      ['DELETE', '/api/devices/imports/drive', 405],
      ['GET', '/api/google-connection/drive/extra', 404],
      // Card S1-B5: the method split and the exact ID form of the access routes.
      ['GET', `/api/access/roles/${id}/delete`, 405],
      ['GET', `/api/access/collections/${id}/delete`, 405],
      ['GET', `/api/access/assignments/${id}/delete`, 405],
      ['GET', '/api/access/org-units/refresh', 405],
      ['POST', '/api/access/me', 405],
      ['POST', '/api/access/permissions', 405],
      ['POST', '/api/access/org-units', 405],
      ['PUT', '/api/access/roles', 405],
      ['DELETE', '/api/access/collections', 405],
      ['PATCH', '/api/access/assignments', 405],
      ['GET', '/api/access/roles/not-a-uuid', 404],
      ['POST', '/api/access/roles/not-a-uuid', 404],
      ['GET', '/api/access/roles/ABCDEF01-2345-4678-8ABC-DEF012345678', 404],
      ['GET', `/api/access/assignments/${id}`, 404],
      ['POST', `/api/access/assignments/${id}`, 404],
      ['GET', '/api/access/roles/extra/segment', 404],
      ['GET', '/api/access', 404],
      ['GET', '/api/access/private', 404],
      ['POST', '/api/access/org-units/refresh/extra', 404],
      // The Audit page, the two reads, and the report file are reads, and the report start is
      // one POST.
      ['POST', '/audit-records', 405],
      ['POST', '/api/audit/records', 405],
      ['POST', '/api/audit/people', 405],
      ['GET', '/api/audit/reports', 405],
      ['HEAD', '/api/audit/reports', 405],
      ['PUT', '/api/audit/reports', 405],
      ['DELETE', '/api/audit/records', 405],
      ['POST', '/api/audit/reports/RPT-001/file', 405],
      ['GET', '/api/jobs/RPT-001/cancel', 405],
      // The audit rules admit exact paths, the report file names an RPT display ID alone, and
      // an RPT job keeps the job ID form of three or more digits.
      ['GET', '/audit-records/extra', 404],
      ['GET', '/audit-records/RPT-001', 404],
      ['GET', '/audit', 404],
      ['GET', '/api/audit', 404],
      ['GET', '/api/audit/other', 404],
      ['GET', '/api/audit/records/extra', 404],
      ['GET', '/api/audit/people/extra', 404],
      ['GET', '/api/audit/reports/RPT-001', 404],
      ['GET', '/api/audit/reports/RPT-001/file/extra', 404],
      ['POST', '/api/audit/reports/extra', 404],
      ['GET', '/api/audit/reports/EXP-001/file', 404],
      ['GET', '/api/audit/reports/RPT-01/file', 404],
      ['GET', '/api/audit/reports/rpt-001/file', 404],
      ['GET', '/api/jobs/RPT-01', 404],
      ['GET', '/jobs/RPT-001/receipt', 404],
    ]) {
      assert.equal(
        (await fetch(`${origin(edge)}${path}`, { method })).status,
        status,
        path,
      );
    }
    // The Users page pattern admits one segment, so a deeper path answers the edge refusal.
    for (const path of ['/users/a/b', '/users/synthetic-user-1/extra']) {
      const response = await fetch(`${origin(edge)}${path}`);
      assert.equal(response.status, 404, path);
      assert.equal(await response.text(), 'Route unavailable.\n', path);
    }
    assert.equal(
      (
        await fetch(`${origin(edge)}/api/schools/references/refresh`, {
          method: 'POST',
          body: 'x'.repeat(4097),
        })
      ).status,
      413,
    );
    // The report start keeps the default 4,096-byte cap.
    for (const [size, status] of [
      [4096, 200],
      [4097, 413],
    ])
      assert.equal(
        (
          await fetch(`${origin(edge)}/api/audit/reports`, {
            method: 'POST',
            body: 'x'.repeat(size),
          })
        ).status,
        status,
        `audit reports ${size} bytes`,
      );
    // Device selection and query bodies carry ID batches, group routes, and set filters.
    for (const [size, status] of [
      [65536, 200],
      [98305, 413],
    ])
      assert.equal(
        (
          await fetch(`${origin(edge)}/api/devices/selection/resolve`, {
            method: 'POST',
            body: 'x'.repeat(size),
          })
        ).status,
        status,
        `${size} bytes`,
      );
    // A by-ids body carries up to 500 device IDs.
    for (const [size, status] of [
      [65536, 200],
      [98305, 413],
    ])
      assert.equal(
        (
          await fetch(`${origin(edge)}/api/devices/by-ids`, {
            method: 'POST',
            body: 'x'.repeat(size),
          })
        ).status,
        status,
        `by-ids ${size} bytes`,
      );
    // The Users grid refreshes up to 500 held rows in one by-ids request, and a query body
    // carries the same ID batches and set filters. Both account writes keep the same cap.
    for (const path of [
      '/api/users/by-ids',
      '/api/users/query',
      '/api/users/account-previews',
      `/api/users/account-previews/${id}/confirm`,
    ])
      for (const [size, status] of [
        [65536, 200],
        [98305, 413],
      ])
        assert.equal(
          (
            await fetch(`${origin(edge)}${path}`, {
              method: 'POST',
              body: 'x'.repeat(size),
            })
          ).status,
          status,
          `${path} ${size} bytes`,
        );
    // The edit route accepts an edit list of 98,304 bytes and refuses one byte more.
    for (const [size, status] of [
      [98304, 200],
      [98305, 413],
    ])
      assert.equal(
        (
          await fetch(`${origin(edge)}/api/devices/updates/edit-previews`, {
            method: 'POST',
            body: 'x'.repeat(size),
          })
        ).status,
        status,
        `edit-previews ${size} bytes`,
      );
    // The value preview POST accepts the published 2,500-edit shape (about 232 KB) and a supported
    // multi-value edit list of 600 edits with 30 values of 500 characters in each requested list
    // and baseline (about 18 MB). A declared body above its own bounded cap answers 413 before
    // any byte arrives.
    const wideBody = JSON.stringify({
      edits: Array.from({ length: 600 }, (_, index) => ({
        userId: `user-${Math.floor(index / 2)}`,
        attribute: `attr:StudentInfo.${index % 2 === 0 ? 'Programs' : 'Activities'}`,
        mode: 'replace',
        values: Array.from(
          { length: 30 },
          (_, value) => `${'x'.repeat(497)}${String(value).padStart(2, '0')}`,
        ),
        baselineValue: Array.from(
          { length: 30 },
          (_, value) => `${'y'.repeat(497)}${String(value).padStart(2, '0')}`,
        ),
      })),
    });
    assert.ok(Buffer.byteLength(wideBody) > 16 * 1024 * 1024);
    for (const [body, status] of [
      ['x'.repeat(231961), 200],
      [wideBody, 200],
    ])
      assert.equal(
        (
          await fetch(`${origin(edge)}/api/users/attribute-previews`, {
            method: 'POST',
            body,
          })
        ).status,
        status,
        `attribute-previews ${Buffer.byteLength(body)} bytes`,
      );
    {
      const answer = await new Promise((resolve, reject) => {
        const request = http.request(
          `${origin(edge)}/api/users/attribute-previews`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'content-length': String(userPreviewBodyLimit + 1),
            },
          },
          (response) => {
            let text = '';
            response.setEncoding('utf8');
            response.on('data', (chunk) => (text += chunk));
            response.on('end', () => {
              request.destroy();
              resolve({ status: response.statusCode, text });
            });
          },
        );
        request.on('error', reject);
        request.flushHeaders();
      });
      assert.equal(answer.status, 413);
      assert.equal(answer.text, 'The request exceeds the size limit.\n');
    }
    // The selection preview and its confirm keep the 4,096-byte cap.
    for (const path of [
      '/api/devices/updates/previews',
      `/api/devices/updates/previews/${id}/confirm`,
    ])
      assert.equal(
        (
          await fetch(`${origin(edge)}${path}`, {
            method: 'POST',
            body: 'x'.repeat(4097),
          })
        ).status,
        413,
        `${path} 4097 bytes`,
      );
    // Every import path but the upload keeps the 4,096-byte buffered cap. The Drive import sends
    // a file ID and a tab ID, so it buffers under the same cap.
    for (const [size, status] of [
      [4096, 200],
      [4097, 413],
    ])
      assert.equal(
        (
          await fetch(
            `${origin(edge)}/api/devices/imports/IMP-001/revalidate`,
            { method: 'POST', body: 'x'.repeat(size) },
          )
        ).status,
        status,
        `revalidate ${size} bytes`,
      );
    for (const [size, status] of [
      [4096, 200],
      [4097, 413],
    ])
      assert.equal(
        (
          await fetch(`${origin(edge)}/api/devices/imports/drive`, {
            method: 'POST',
            body: 'x'.repeat(size),
          })
        ).status,
        status,
        `imports/drive ${size} bytes`,
      );
    // E5: the access write family takes 98,304 bytes and refuses one byte more, for a declared
    // body and for a chunked body. The worst collection save of S3 stays under the cap.
    const chunkedPost = (path, size) =>
      new Promise((resolve, reject) => {
        const request = http.request(
          `${origin(edge)}${path}`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'transfer-encoding': 'chunked',
            },
          },
          (response) => {
            let text = '';
            response.setEncoding('utf8');
            response.on('data', (chunk) => (text += chunk));
            response.on('end', () => {
              request.destroy();
              resolve({ status: response.statusCode, text });
            });
          },
        );
        request.on('error', reject);
        for (let sent = 0; sent < size; sent += 16384)
          request.write('x'.repeat(Math.min(16384, size - sent)));
        request.end();
      });
    for (const [size, status] of [
      [98304, 200],
      [98305, 413],
    ]) {
      assert.equal(
        (
          await fetch(`${origin(edge)}/api/access/collections/${id}`, {
            method: 'POST',
            body: 'x'.repeat(size),
          })
        ).status,
        status,
        `access declared ${size} bytes`,
      );
      assert.equal(
        (await chunkedPost(`/api/access/collections/${id}`, size)).status,
        status,
        `access chunked ${size} bytes`,
      );
    }
    {
      const entries = Array.from({ length: 500 }, (_, index) => ({
        orgUnitId: `${'a'.repeat(120)}${String(index).padStart(8, '0')}`,
        includeDescendants: index % 2 === 0,
      }));
      // The name holds 100 non-BMP code points. The body crosses the edge as escaped wire text, so
      // each surrogate pair costs twelve bytes (`\uXXXX\uXXXX`), the worst form of the body.
      const name = '😀'.repeat(100);
      const worst = JSON.stringify({
        expectedRevision: 1,
        name,
        entries,
      }).replace(
        /[\u007f-\uffff]/g,
        (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
      );
      assert.equal([...name].length, 100);
      assert.ok(Buffer.byteLength(worst) > 80000);
      assert.ok(Buffer.byteLength(worst) < 98304);
      assert.equal(
        (
          await fetch(`${origin(edge)}/api/access/collections/${id}`, {
            method: 'POST',
            body: worst,
          })
        ).status,
        200,
        `worst collection save ${Buffer.byteLength(worst)} bytes`,
      );
    }
    phase = 2;
    // Every phase 3 route refuses before phase 3, and the edge owns the answer.
    for (const [method, path] of routes) {
      const response = await fetch(`${origin(edge)}${path}`, { method });
      assert.equal(response.status, 404, path);
      assert.equal(await response.text(), 'Route unavailable.\n', path);
    }
  } finally {
    for (const server of [edge, frontend, api])
      if (server) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
  }
});

test('the live event stream outlives the request timeout while pings flow', async () => {
  const listen = (server) =>
    new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = (server) => `http://127.0.0.1:${server.address().port}`;
  const api = http.createServer((request, response) => {
    if (!request.url.startsWith('/api/events')) return;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write('retry: 3000\n\n');
    // A silent stream must end at the edge.
    if (request.url.endsWith('silent=1')) return;
    let sent = 0;
    const timer = setInterval(() => {
      response.write('event: ping\ndata: {}\n\n');
      sent += 1;
      if (sent === 6) {
        clearInterval(timer);
        response.end();
      }
    }, 50);
  });
  const frontend = http.createServer((request, response) =>
    response.end('frontend'),
  );
  let edge;
  try {
    await listen(api);
    await listen(frontend);
    edge = http.createServer((request, response) =>
      proxyApplication(
        request,
        response,
        {
          frontend: { url: new URL(origin(frontend)) },
          api: { url: new URL(origin(api)) },
        },
        origin(edge),
        3,
        { request: 120, events: 200 },
      ),
    );
    await listen(edge);
    const guard = () => ({ signal: AbortSignal.timeout(2000) });
    // The one stream of /api/events carries the event idle timeout.
    const all = await fetch(`${origin(edge)}/api/events`, guard());
    assert.equal(all.headers.get('content-type'), 'text/event-stream');
    assert.equal(all.headers.get('cache-control'), 'no-store');
    assert.equal(
      (await all.text()).split('event: ping').length - 1,
      6,
      'The one stream ran past the 120 ms request timeout.',
    );
    const silentAll = await fetch(
      `${origin(edge)}/api/events?silent=1`,
      guard(),
    );
    const quietAll = Date.now();
    await assert.rejects(silentAll.text());
    assert.ok(
      Date.now() - quietAll < 1000,
      'The edge ended the silent stream.',
    );
    // Every other request keeps the request timeout.
    assert.equal(
      (await fetch(`${origin(edge)}/api/devices/sync`, guard())).status,
      502,
    );
  } finally {
    for (const server of [edge, frontend, api])
      if (server) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
  }
});

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Wait for a condition and fail with the message when it stays false. */
async function until(condition, message, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (condition()) return;
    await delay(10);
  }
  assert.fail(message);
}

/**
 * Write a body of `bytes` bytes to the client request. The first `first` bytes arrive before the
 * callback runs, so a test reads the upstream while the body is still open.
 */
async function writeStream(
  request,
  bytes,
  { chunk = 65536, first = 0, between = async () => undefined },
) {
  const block = Buffer.alloc(chunk, 0x61);
  const write = (size) =>
    new Promise((resolve) => {
      if (request.write(size === chunk ? block : block.subarray(0, size)))
        resolve();
      else request.once('drain', resolve);
    });
  let sent = 0;
  const more = async (limit) => {
    while (sent < limit) {
      const size = Math.min(chunk, limit - sent);
      sent += size;
      await write(size);
    }
  };
  await more(Math.min(first, bytes));
  if (first > 0) await between();
  await more(bytes);
  request.end();
}

/** Post a body of `bytes` bytes to the edge and settle with its answer. */
function streamPost(origin, path, bytes, options = {}) {
  return new Promise((resolve) => {
    const request = http.request(
      `${origin}${path}`,
      {
        method: 'POST',
        headers: { 'content-type': 'text/csv', 'content-length': bytes },
        agent: false,
      },
      (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () =>
          resolve({
            status: response.statusCode,
            body: Buffer.concat(chunks).toString('utf8'),
            headers: response.headers,
          }),
        );
        response.on('aborted', () =>
          resolve({ status: response.statusCode, aborted: true }),
        );
      },
    );
    request.on('error', (error) =>
      resolve({ error: error.code ?? error.message }),
    );
    // The refused upload closes the connection under the writer.
    writeStream(request, bytes, options).catch(() => undefined);
  });
}

test(
  'the import upload streams its body and answers 413 above 1 GiB',
  { timeout: 180000 },
  async () => {
    const listen = (server) =>
      new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = (server) => `http://127.0.0.1:${server.address().port}`;
    const received = [];
    const api = http.createServer((request, response) => {
      const entry = {
        url: request.url,
        headers: { ...request.headers },
        size: 0,
        complete: false,
      };
      received.push(entry);
      request.on('data', (chunk) => (entry.size += chunk.length));
      request.on('end', () => {
        entry.complete = true;
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('api');
      });
    });
    const frontend = http.createServer((request, response) =>
      response.end('frontend'),
    );
    let edge;
    try {
      await listen(api);
      await listen(frontend);
      edge = http.createServer((request, response) =>
        proxyApplication(
          request,
          response,
          {
            frontend: { url: new URL(origin(frontend)) },
            api: { url: new URL(origin(api)) },
          },
          origin(edge),
          3,
        ),
      );
      await listen(edge);
      const query = '?mode=sync-changes&name=devices-2026-10-29.csv';
      // The accepted upload carries its query, and the API reads bytes before the body ends.
      const accepted = await streamPost(
        origin(edge),
        `/api/devices/imports${query}`,
        importUploadLimit,
        {
          first: 65536,
          between: () =>
            until(
              () => received.at(-1)?.size > 0,
              'The API received no byte before the upload ended.',
            ),
        },
      );
      assert.equal(accepted.status, 200);
      const upload = received.at(-1);
      assert.equal(upload.url, `/api/devices/imports${query}`);
      assert.equal(upload.headers['content-type'], 'text/csv');
      // The edge forwards the file as it arrives, so it never learns the length first.
      assert.equal(upload.headers['content-length'], undefined);
      assert.equal(upload.headers['transfer-encoding'], 'chunked');
      assert.equal(upload.complete, true);
      assert.equal(
        upload.size,
        importUploadLimit,
        'The API received every byte of the accepted file.',
      );
      // One more byte than the cap answers 413, and the API gets no byte past the cap.
      const refused = await streamPost(
        origin(edge),
        `/api/devices/imports${query}`,
        importUploadLimit + 1,
      );
      assert.equal(refused.status, 413);
      assert.equal(refused.body, 'The request exceeds the size limit.\n');
      const partial = received.at(-1);
      assert.ok(
        partial.size <= importUploadLimit,
        `The API received ${partial.size} bytes of the refused upload.`,
      );
      assert.equal(partial.complete, false);
    } finally {
      for (const server of [edge, api, frontend])
        if (server) {
          server.closeAllConnections();
          await new Promise((resolve) => server.close(resolve));
        }
    }
  },
);

test('the three file routes pass the attachment header and every other route drops it', async () => {
  const listen = (server) =>
    new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = (server) => `http://127.0.0.1:${server.address().port}`;
  const attachment = 'attachment; filename="devices-2026-10-29.csv"';
  const api = http.createServer((request, response) => {
    response.writeHead(200, {
      'content-type': 'text/csv',
      'content-disposition': attachment,
    });
    response.end('api');
  });
  const frontend = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end('frontend');
  });
  let edge;
  try {
    await listen(api);
    await listen(frontend);
    edge = http.createServer((request, response) =>
      proxyApplication(
        request,
        response,
        {
          frontend: { url: new URL(origin(frontend)) },
          api: { url: new URL(origin(api)) },
        },
        origin(edge),
        3,
      ),
    );
    await listen(edge);
    for (const path of [
      '/api/devices/exports/EXP-001/file',
      '/api/devices/imports/IMP-001/rejected',
      '/api/users/imports/IMP-001/rejected',
      '/api/audit/reports/RPT-001/file',
    ]) {
      const response = await fetch(`${origin(edge)}${path}`);
      assert.equal(response.status, 200, path);
      assert.equal(
        response.headers.get('content-disposition'),
        attachment,
        path,
      );
    }
    for (const [method, path] of [
      ['GET', '/api/jobs'],
      ['GET', '/api/devices/imports/IMP-001/report'],
      ['GET', '/api/users/imports/IMP-001/report'],
      ['GET', '/api/jobs/IMP-001'],
      ['POST', '/api/devices/exports'],
      ['POST', '/api/devices/imports/IMP-001/cancel'],
      ['GET', '/api/devices/synthetic-device-1'],
      ['GET', '/devices'],
      ['GET', '/api/audit/records'],
      ['GET', '/api/audit/people'],
      ['POST', '/api/audit/reports'],
      ['GET', '/api/jobs/RPT-001'],
    ]) {
      const response = await fetch(`${origin(edge)}${path}`, { method });
      assert.equal(response.status, 200, `${method} ${path}`);
      assert.equal(
        response.headers.get('content-disposition'),
        null,
        `${method} ${path}`,
      );
    }
    // The edge keeps dropping the header on its own answers.
    for (const path of [
      '/api/devices/exports/EXP-001/file/extra',
      '/api/users/imports/IMP-001/unknown',
    ]) {
      const missing = await fetch(`${origin(edge)}${path}`);
      assert.equal(missing.status, 404, path);
      assert.equal(missing.headers.get('content-disposition'), null, path);
    }
  } finally {
    for (const server of [edge, api, frontend])
      if (server) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
  }
});

/** One supported preview body padded with trailing spaces to an exact wire size. */
function previewBodyOfSize(size) {
  const base = JSON.stringify({
    edits: [
      {
        userId: 'user-1',
        attribute: 'attr:StudentInfo.Homeroom',
        mode: 'set',
        values: ['B12'],
        baselineValue: 'B11',
      },
    ],
  });
  assert.ok(Buffer.byteLength(base) <= size);
  return base + ' '.repeat(size - Buffer.byteLength(base));
}

/** Post a preview body without a declared length, so the edge counts the chunks itself. */
function chunkedPreviewPost(origin, body) {
  return new Promise((resolve, reject) => {
    let answered = false;
    const request = http.request(
      `${origin}/api/users/attribute-previews`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        agent: false,
      },
      (response) => {
        answered = true;
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => (text += chunk));
        response.on('end', () =>
          resolve({ status: response.statusCode, text }),
        );
      },
    );
    // The edge answers 413 at the cap and then closes the transfer under the writer.
    request.on('error', (error) => {
      if (!answered) reject(error);
    });
    const encoded = Buffer.from(body);
    for (let index = 0; index < encoded.length; index += 1 << 20)
      request.write(encoded.subarray(index, index + (1 << 20)));
    request.end();
  });
}

test('the value preview body cap is 64 MiB at the edge', () => {
  // The owner set the in-grid change cap on 2026-11-25: "For in grid changes make it 64mb."
  assert.equal(userPreviewBodyLimit, PREVIEW_CAP);
});

test(
  'the value preview POST passes a body of exactly 64 MiB and refuses one byte more',
  { timeout: 300000 },
  async () => {
    const listen = (server) =>
      new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = (server) => `http://127.0.0.1:${server.address().port}`;
    let requests = 0;
    let received = 0;
    const frontend = http.createServer((request, response) =>
      response.end('frontend'),
    );
    const api = http.createServer((request, response) => {
      requests += 1;
      request.on('data', (chunk) => (received += chunk.length));
      request.on('end', () => response.end('api'));
    });
    let edge;
    try {
      await listen(frontend);
      await listen(api);
      edge = http.createServer((request, response) =>
        proxyApplication(
          request,
          response,
          {
            frontend: { url: new URL(origin(frontend)) },
            api: { url: new URL(origin(api)) },
          },
          origin(edge),
          3,
        ),
      );
      await listen(edge);
      const declared = async (body) => {
        requests = 0;
        received = 0;
        const response = await fetch(
          `${origin(edge)}/api/users/attribute-previews`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body,
          },
        );
        return { status: response.status, text: await response.text() };
      };
      const exact = previewBodyOfSize(PREVIEW_CAP);
      // A declared body at the cap passes, and every byte reaches the API.
      const atCap = await declared(exact);
      assert.equal(atCap.status, 200, atCap.text);
      assert.equal(requests, 1);
      assert.equal(received, PREVIEW_CAP);
      // A declared body one byte above the cap answers 413 before any upstream request.
      const aboveCap = await declared(previewBodyOfSize(PREVIEW_CAP + 1));
      assert.equal(aboveCap.status, 413);
      assert.equal(aboveCap.text, 'The request exceeds the size limit.\n');
      assert.equal(requests, 0);
      assert.equal(received, 0);
      // The same two answers hold without a declared length, where the read counts the bytes.
      requests = 0;
      received = 0;
      const chunkedAtCap = await chunkedPreviewPost(origin(edge), exact);
      assert.equal(chunkedAtCap.status, 200, chunkedAtCap.text);
      assert.equal(requests, 1);
      assert.equal(received, PREVIEW_CAP);
      requests = 0;
      received = 0;
      const chunkedAbove = await chunkedPreviewPost(
        origin(edge),
        previewBodyOfSize(PREVIEW_CAP + 1),
      );
      assert.equal(chunkedAbove.status, 413);
      assert.equal(chunkedAbove.text, 'The request exceeds the size limit.\n');
      assert.equal(requests, 0);
      assert.equal(received, 0);
    } finally {
      for (const server of [edge, api, frontend])
        if (server) {
          server.closeAllConnections();
          await new Promise((resolve) => server.close(resolve));
        }
    }
  },
);

test('the edge opens one POST and one read of a password reset, and no other reset path', async () => {
  const listen = (server) =>
    new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = (server) => `http://127.0.0.1:${server.address().port}`;
  /** Each request that reaches the API. */
  const reached = [];
  const api = http.createServer((request, response) => {
    reached.push(`${request.method} ${request.url}`);
    request.resume();
    response.end('api');
  });
  let phase = 3;
  const edge = http.createServer((request, response) =>
    proxyApplication(
      request,
      response,
      {
        frontend: { url: new URL(origin(api)) },
        api: { url: new URL(origin(api)) },
      },
      origin(edge),
      phase,
    ),
  );
  const statusOf = async (method, path, options = {}) => {
    const response = await fetch(`${origin(edge)}${path}`, {
      method,
      ...options,
    });
    await response.arrayBuffer();
    return response.status;
  };
  try {
    await listen(api);
    await listen(edge);
    const id = randomUUID();
    const resets = '/api/users/password-resets';
    const reads = ['GET', 'HEAD'];
    const writes = ['POST', 'PUT', 'PATCH', 'DELETE'];
    for (const [paths, methods] of [
      [
        [
          resets,
          `${resets}/`,
          `${resets}/${id}`,
          `${resets}/${id}/`,
          `${resets}/${id}/confirm`,
          `${resets}/${id}/extra`,
          `${resets}/${id}/targets`,
          `${resets}/${id.toUpperCase()}`,
          `${resets}/not-a-uuid`,
          `${resets}/account-actions`,
          `${resets}/confirm`,
          `${resets}/query`,
          `${resets}/selection`,
          `${resets}%2F${id}`,
          `/api/password-resets`,
          `/api/password-resets/${id}`,
          `/api/users/password-reset-previews/${id}`,
          `/api/users/password-reset-previews/${id}/confirm`,
          '/api/users/selection/password-resets',
          '/api/users/synthetic-user-1/password',
          '/api/users/synthetic-user-1/password-reset',
          '/api/users/synthetic-user-1/password-resets',
          '/api/users/synthetic-user-1/reset-password',
          '/api/jobs/UAC-001/password',
          '/api/jobs/UAC-001/password-resets',
        ],
        [...reads, ...writes],
      ],
      // One other word after the prefix reads as a user ID, and no write reaches it.
      [
        [
          '/api/users/password',
          '/api/users/passwords',
          '/api/users/password-reset',
          '/api/users/password-reset-previews',
          '/api/users/reset-password',
        ],
        writes,
      ],
    ])
      for (const path of paths)
        for (const method of methods) {
          const status = await statusOf(method, path);
          assert.ok([200, 404, 405].includes(status), `${method} ${path}`);
        }
    assert.deepEqual(reached.toSorted(), [
      `GET ${resets}/${id}`,
      `HEAD ${resets}/${id}`,
      `POST ${resets}`,
    ]);

    reached.length = 0;
    for (const [method, path, status] of [
      ['GET', resets, 405],
      ['HEAD', resets, 405],
      ['PUT', resets, 405],
      ['POST', `${resets}/${id}`, 405],
      ['DELETE', `${resets}/${id}`, 405],
      ['GET', `${resets}/not-a-uuid`, 404],
      ['POST', `${resets}/not-a-uuid`, 404],
      ['GET', `${resets}/${id}/extra`, 404],
      ['POST', `${resets}/extra`, 404],
      ['GET', `${resets}/account-actions`, 404],
    ])
      assert.equal(await statusOf(method, path), status, `${method} ${path}`);
    // The body names one user, so it keeps the smallest cap, declared or streamed.
    for (const body of [
      'x'.repeat(4097),
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(4097));
          controller.close();
        },
      }),
    ])
      assert.equal(
        await statusOf('POST', resets, { body, duplex: 'half' }),
        413,
      );
    assert.deepEqual(reached, []);
    assert.equal(
      await statusOf('POST', resets, { body: 'x'.repeat(4096) }),
      200,
    );
    // Both routes belong to phase 3.
    reached.length = 0;
    phase = 2;
    assert.deepEqual(
      [
        await statusOf('POST', resets),
        await statusOf('GET', `${resets}/${id}`),
      ],
      [404, 404],
    );
    assert.deepEqual(reached, []);
  } finally {
    edge.closeAllConnections();
    api.closeAllConnections();
    await Promise.all(
      [edge, api].map(
        (server) => new Promise((resolve) => server.close(resolve)),
      ),
    );
  }
});

test('the largest scheduled confirm body of each start route stays under the 4,096-byte edge cap and answers no 413', async () => {
  const listen = (server) =>
    new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = (server) => `http://127.0.0.1:${server.address().port}`;
  const frontend = http.createServer((request, response) =>
    response.end('frontend'),
  );
  const upstream = [];
  const api = http.createServer((request, response) => {
    upstream.push(request.url);
    request.resume();
    response.end('api');
  });
  let edge;
  try {
    await listen(frontend);
    await listen(api);
    edge = http.createServer((request, response) =>
      proxyApplication(
        request,
        response,
        {
          frontend: { url: new URL(origin(frontend)) },
          api: { url: new URL(origin(api)) },
        },
        origin(edge),
        3,
      ),
    );
    await listen(edge);
    const schedule = {
      frequency: 'weekly',
      runTime: '23:59',
      timeZone: 'America/Argentina/Rio_Gallegos',
      startDate: '1000-01-01',
      endDate: '9999-12-31',
      weekdays: [1, 2, 3, 4, 5, 6, 7],
      weekInterval: 2147483647,
    };
    const update = {
      manifestDigest: 'f'.repeat(64),
      acknowledged: true,
      schedule,
    };
    const action = { ...update, typedPhrase: 'W'.repeat(64) };
    const exportBody = {
      gridId: 'devices',
      tabId: '33333333-3333-4333-8333-333333333333',
      purpose: 'report',
      format: 'csv',
      sort: { field: 'annotatedLocation', direction: 'desc' },
      columns: [
        'serialNumber',
        'model',
        'autoUpdateThrough',
        'assetTag',
        'orgUnitPath',
        'status',
        'battery',
        'lastContact',
        'annotatedLocation',
        'annotatedUser',
        'notes',
      ],
      schedule,
    };
    const cases = [
      [
        '/api/devices/updates/previews/11111111-1111-4111-8111-111111111111/confirm',
        update,
        302,
      ],
      [
        '/api/devices/commands/previews/11111111-1111-4111-8111-111111111111/confirm',
        action,
        383,
      ],
      [
        '/api/devices/status-changes/previews/11111111-1111-4111-8111-111111111111/confirm',
        action,
        383,
      ],
      ['/api/devices/exports', exportBody, 511],
    ];
    for (const [path, body, expectedBytes] of cases) {
      const encoded = JSON.stringify(body);
      assert.equal(Buffer.byteLength(encoded), expectedBytes, path);
      assert.ok(Buffer.byteLength(encoded) < 4096, path);
      const before = upstream.length;
      const response = await fetch(`${origin(edge)}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: encoded,
      });
      assert.equal(response.status, 200, path);
      assert.equal(upstream.length, before + 1, path);
    }
  } finally {
    for (const server of [edge, api, frontend])
      if (server) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
  }
});

/** One edge in front of an API stub that records each request that reaches it. */
async function withUserExportEdge(run) {
  const listen = (server) =>
    new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = (server) => `http://127.0.0.1:${server.address().port}`;
  const reached = [];
  const api = http.createServer((request, response) => {
    reached.push(`${request.method} ${request.url}`);
    request.resume();
    response.writeHead(200, {
      'content-type': 'text/csv',
      'content-disposition':
        'attachment; filename="users-for-editing-EXP-001.csv"',
    });
    response.end('api');
  });
  const frontend = http.createServer((request, response) =>
    response.end('frontend'),
  );
  let edge;
  try {
    await listen(api);
    await listen(frontend);
    edge = http.createServer((request, response) =>
      proxyApplication(
        request,
        response,
        {
          frontend: { url: new URL(origin(frontend)) },
          api: { url: new URL(origin(api)) },
        },
        origin(edge),
        3,
      ),
    );
    await listen(edge);
    await run({ origin: origin(edge), reached });
  } finally {
    for (const server of [edge, api, frontend])
      if (server) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
  }
}

/** The report body of 100 attribute keys, each key at its longest (about 41 KB). */
function userReportBody() {
  const long = (letter, index) =>
    `${letter.repeat(196)}${String(index).padStart(4, '0')}`;
  const columns = Array.from(
    { length: 100 },
    (_, index) => `attr:${long('S', index)}.${long('F', index)}`,
  );
  return JSON.stringify({
    gridId: 'users',
    tabId: '33333333-3333-4333-8333-333333333333',
    purpose: 'report',
    sort: { field: 'fullName', direction: 'asc' },
    columns,
  });
}

test('S5-B6 the edge admits the user import rows read', async () => {
  await withUserExportEdge(async ({ origin, reached }) => {
    const path = '/api/jobs/CHG-001/user-import-rows?view=failed&page=1';
    const response = await fetch(`${origin}${path}`);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'api');
    assert.deepEqual(reached, [`GET ${path}`]);
  });
});

test('S5-B7 user import routes report and rejected open an IMP ID alone and the file keeps its attachment header', async () => {
  await withUserExportEdge(async ({ origin, reached }) => {
    for (const [method, path] of [
      ['GET', '/api/users/imports/IMP-001/report?view=proposed&page=1'],
      ['HEAD', '/api/users/imports/IMP-001/report?view=rejected&page=2'],
      ['GET', '/api/users/imports/IMP-001/rejected'],
      ['HEAD', '/api/users/imports/IMP-1234/rejected'],
    ]) {
      const response = await fetch(`${origin}${path}`, { method });
      assert.equal(response.status, 200, `${method} ${path}`);
      await response.arrayBuffer();
    }
    const report = await fetch(
      `${origin}/api/users/imports/IMP-001/report?view=proposed&page=1`,
    );
    assert.equal(
      report.headers.get('content-disposition'),
      null,
      'The report keeps no attachment header.',
    );
    await report.arrayBuffer();
    const rejected = await fetch(
      `${origin}/api/users/imports/IMP-001/rejected`,
    );
    assert.match(
      rejected.headers.get('content-disposition') ?? '',
      /^attachment; filename="users-for-editing-EXP-001\.csv"$/,
      'The rejected rows keep the attachment header.',
    );
    await rejected.arrayBuffer();
    for (const [method, path, status] of [
      ['GET', '/api/users/imports/EXP-001/report', 404],
      ['GET', '/api/users/imports/EXP-001/rejected', 404],
      ['GET', '/api/users/imports/DEV-001/report', 404],
      [
        'GET',
        '/api/users/imports/11111111-1111-4111-8111-111111111111/report',
        404,
      ],
      ['GET', '/api/users/imports/IMP-001/report/extra', 404],
      ['GET', '/api/users/imports/IMP-001/rejected/extra', 404],
      ['GET', '/api/users/imports/IMP-1/report', 404],
      ['GET', '/api/users/imports/IMP-01/report', 404],
      ['GET', '/api/users/imports/imp-001/report', 404],
      ['GET', '/api/users/imports/IMP-001/REPORT', 404],
      ['POST', '/api/users/imports/IMP-001/report', 405],
      ['POST', '/api/users/imports/IMP-001/rejected', 405],
    ]) {
      const response = await fetch(`${origin}${path}`, { method });
      assert.equal(response.status, status, `${method} ${path}`);
      await response.arrayBuffer();
    }
    assert.ok(
      isDeepStrictEqual(reached, [
        'GET /api/users/imports/IMP-001/report?view=proposed&page=1',
        'HEAD /api/users/imports/IMP-001/report?view=rejected&page=2',
        'GET /api/users/imports/IMP-001/rejected',
        'HEAD /api/users/imports/IMP-1234/rejected',
        'GET /api/users/imports/IMP-001/report?view=proposed&page=1',
        'GET /api/users/imports/IMP-001/rejected',
      ]),
      'Only the admitted report and rejected reads reach the API.',
    );
  });
});

test('S5-B8 user import routes cancel, revalidate, and execute take POST under 4,096 bytes and keep drive and file closed', async () => {
  await withUserExportEdge(async ({ origin, reached }) => {
    for (const [method, path, body] of [
      [
        'POST',
        '/api/users/imports/IMP-001/cancel',
        JSON.stringify({
          planId: '11111111-1111-4111-8111-111111111111',
          planRevision: 1,
        }),
      ],
      ['POST', '/api/users/imports/IMP-1234/revalidate', '{}'],
      ['POST', '/api/users/imports/IMP-001/revalidate', ' '.repeat(4096)],
      [
        'POST',
        '/api/users/imports/IMP-001/execute',
        JSON.stringify({
          planId: '11111111-1111-4111-8111-111111111111',
          planRevision: 1,
        }),
      ],
    ]) {
      const response = await fetch(`${origin}${path}`, {
        method,
        headers: { 'content-type': 'application/json' },
        body,
      });
      assert.equal(response.status, 200, `${method} ${path}`);
      await response.arrayBuffer();
    }
    const oversized = ' '.repeat(4097);
    for (const path of [
      '/api/users/imports/IMP-001/cancel',
      '/api/users/imports/IMP-001/revalidate',
      '/api/users/imports/IMP-001/execute',
    ]) {
      const response = await fetch(`${origin}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: oversized,
      });
      assert.equal(response.status, 413, `POST ${path} 4,097 bytes`);
    }
    for (const [method, path, status] of [
      ['GET', '/api/users/imports/IMP-001/cancel', 405],
      ['HEAD', '/api/users/imports/IMP-001/cancel', 405],
      ['GET', '/api/users/imports/IMP-001/revalidate', 405],
      ['HEAD', '/api/users/imports/IMP-001/revalidate', 405],
      ['GET', '/api/users/imports/IMP-001/execute', 405],
      ['HEAD', '/api/users/imports/IMP-001/execute', 405],
      ['POST', '/api/users/imports/EXP-001/cancel', 404],
      ['POST', '/api/users/imports/EXP-001/execute', 404],
      ['POST', '/api/users/imports/IMP-001/drive', 404],
      ['GET', '/api/users/imports/IMP-001/drive', 404],
      ['POST', '/api/users/imports/IMP-001/file', 404],
      ['GET', '/api/users/imports/IMP-001/file', 404],
      ['POST', '/api/users/imports/IMP-001', 404],
      ['POST', '/api/users/imports/IMP-001/cancel/extra', 404],
    ]) {
      const response = await fetch(`${origin}${path}`, { method });
      assert.equal(response.status, status, `${method} ${path}`);
      await response.arrayBuffer();
    }
    assert.ok(
      isDeepStrictEqual(reached, [
        'POST /api/users/imports/IMP-001/cancel',
        'POST /api/users/imports/IMP-1234/revalidate',
        'POST /api/users/imports/IMP-001/revalidate',
        'POST /api/users/imports/IMP-001/execute',
      ]),
      'Only the admitted cancel, revalidate, and execute writes reach the API.',
    );
  });
});

test('S5-B7 user import routes imports is no user ID', async () => {
  await withUserExportEdge(async ({ origin, reached }) => {
    for (const [method, path, status] of [
      ['GET', '/api/users/imports', 405],
      ['HEAD', '/api/users/imports', 405],
      ['POST', '/api/users/imports/IMP-001/cancel/extra', 404],
      ['GET', '/api/users/imports/account-actions', 404],
      ['POST', '/api/users/imports/account-actions', 404],
      ['GET', '/api/users/imports/IMP-001/account-actions', 404],
    ]) {
      const response = await fetch(`${origin}${path}`, { method });
      assert.equal(response.status, status, `${method} ${path}`);
      await response.arrayBuffer();
    }
    assert.ok(
      isDeepStrictEqual(reached, []),
      'No request whose first segment is imports reaches the API as a user route.',
    );
  });
});

test(
  'S5-B7 user import routes both upload paths stream their body, stop at the limit, and take the long deadline',
  { timeout: 240000 },
  async () => {
    const listen = (server) =>
      new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = (server) => `http://127.0.0.1:${server.address().port}`;
    const deadlines = { request: 100, importUpload: 9000, events: 100 };
    for (const path of ['/api/devices/imports', '/api/users/imports']) {
      assert.equal(requestDeadline('POST', path, deadlines), 9000, path);
      assert.equal(
        requestDeadline('POST', `${path}?mode=sync-changes`, deadlines),
        9000,
        path,
      );
      assert.equal(requestDeadline('GET', path, deadlines), 100, path);
    }
    const received = [];
    const api = http.createServer((request, response) => {
      const entry = { url: request.url, size: 0, complete: false };
      received.push(entry);
      request.on('data', (chunk) => (entry.size += chunk.length));
      request.on('end', () => {
        entry.complete = true;
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('api');
      });
    });
    const frontend = http.createServer((request, response) =>
      response.end('frontend'),
    );
    let edge;
    try {
      await listen(api);
      await listen(frontend);
      edge = http.createServer((request, response) =>
        proxyApplication(
          request,
          response,
          {
            frontend: { url: new URL(origin(frontend)) },
            api: { url: new URL(origin(api)) },
          },
          origin(edge),
          3,
        ),
      );
      await listen(edge);
      for (const path of ['/api/devices/imports', '/api/users/imports']) {
        const query = '?mode=sync-changes&name=users-2026-12-31.csv';
        const accepted = await streamPost(
          origin(edge),
          `${path}${query}`,
          importUploadLimit,
          {
            first: 65536,
            between: () =>
              until(
                () => received.at(-1)?.size > 0,
                `${path} received no byte before the upload ended.`,
              ),
          },
        );
        assert.equal(accepted.status, 200, path);
        const upload = received.at(-1);
        assert.equal(upload.url, `${path}${query}`, path);
        assert.equal(upload.complete, true, `${path} completed`);
        assert.equal(upload.size, importUploadLimit, path);
        const refused = await streamPost(
          origin(edge),
          `${path}${query}`,
          importUploadLimit + 1,
        );
        assert.equal(refused.status, 413, path);
        assert.equal(
          refused.body,
          'The request exceeds the size limit.\n',
          path,
        );
        const partial = received.at(-1);
        assert.ok(
          partial.size <= importUploadLimit,
          `${path} received ${partial.size} bytes of the refused upload.`,
        );
        assert.equal(partial.complete, false, path);
      }
    } finally {
      for (const server of [edge, api, frontend])
        if (server) {
          server.closeAllConnections();
          await new Promise((resolve) => server.close(resolve));
        }
    }
  },
);

test('S5-B5 user export routes the write route takes POST and only POST', async () => {
  await withUserExportEdge(async ({ origin, reached }) => {
    const post = await fetch(`${origin}/api/users/exports`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(post.status, 200);
    assert.ok(
      reached.includes('POST /api/users/exports'),
      'The POST reaches the API.',
    );
    for (const [method, path, status, text] of [
      ['GET', '/api/users/exports', 405, 'Method unavailable.\n'],
      ['HEAD', '/api/users/exports', 405, 'Method unavailable.\n'],
      ['POST', '/api/users/exports/extra', 404, 'Route unavailable.\n'],
      ['POST', '/api/users/selection/exports', 404, 'Route unavailable.\n'],
    ]) {
      const response = await fetch(`${origin}${path}`, { method });
      assert.equal(response.status, status, `${method} ${path}`);
      // A HEAD answer carries no body.
      if (method !== 'HEAD')
        assert.equal(await response.text(), text, `${method} ${path}`);
      else await response.arrayBuffer();
    }
    assert.ok(
      isDeepStrictEqual(reached, ['POST /api/users/exports']),
      'Only the export start reaches the API.',
    );
  });
});

test('S5-B5 user export routes the file route opens an EXP ID alone', async () => {
  await withUserExportEdge(async ({ origin, reached }) => {
    for (const path of [
      '/api/users/exports/EXP-001/file',
      '/api/users/exports/EXP-1234/file',
    ]) {
      const response = await fetch(`${origin}${path}`);
      assert.equal(response.status, 200, path);
      await response.arrayBuffer();
    }
    for (const [method, path, status] of [
      ['GET', '/api/users/exports/DEV-001/file', 404],
      ['GET', '/api/users/exports/UPD-001/file', 404],
      ['GET', '/api/users/exports/EXP-1/file', 404],
      ['GET', '/api/users/exports/EXP-01/file', 404],
      ['GET', '/api/users/exports/exp-001/file', 404],
      ['GET', '/api/users/exports/EXP-001', 404],
      ['GET', '/api/users/exports/EXP-001/file/extra', 404],
      ['GET', '/api/users/exports/EXP-001/FILE', 404],
      ['POST', '/api/users/exports/EXP-001/file', 405],
      ['GET', '/api/users/exports', 405],
    ]) {
      const response = await fetch(`${origin}${path}`, { method });
      assert.equal(response.status, status, `${method} ${path}`);
      await response.arrayBuffer();
    }
    assert.ok(
      isDeepStrictEqual(reached, [
        'GET /api/users/exports/EXP-001/file',
        'GET /api/users/exports/EXP-1234/file',
      ]),
      'No other form reaches the API.',
    );
  });
});

test('S5-B5 user export routes the cap takes a real report body up to 98,304 bytes', async () => {
  await withUserExportEdge(async ({ origin, reached }) => {
    const base = userReportBody();
    const bytes = Buffer.byteLength(base);
    assert.ok(bytes > 4096, 'The report body is above the default cap.');
    assert.ok(bytes < 98304, 'The report body is below the export cap.');
    for (const [size, status] of [
      [bytes, 200],
      [98304, 200],
      [98305, 413],
    ]) {
      const body = size === bytes ? base : base + ' '.repeat(size - bytes);
      assert.equal(Buffer.byteLength(body), size);
      const before = reached.length;
      const response = await fetch(`${origin}/api/users/exports`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
      assert.equal(response.status, status, `report body of ${size} bytes`);
      await response.arrayBuffer();
      if (status === 200) assert.equal(reached.length, before + 1);
      else assert.equal(reached.length, before);
    }
  });
});

test('S5-B5 user export routes exports is no user ID', async () => {
  await withUserExportEdge(async ({ origin, reached }) => {
    for (const [method, path, status, text] of [
      ['GET', '/api/users/exports', 405, 'Method unavailable.\n'],
      [
        'GET',
        '/api/users/exports/account-actions',
        404,
        'Route unavailable.\n',
      ],
      [
        'POST',
        '/api/users/exports/account-actions',
        404,
        'Route unavailable.\n',
      ],
      ['GET', '/api/users/exports/exports', 404, 'Route unavailable.\n'],
    ]) {
      const response = await fetch(`${origin}${path}`, { method });
      assert.equal(response.status, status, `${method} ${path}`);
      assert.equal(await response.text(), text, `${method} ${path}`);
    }
    assert.ok(
      isDeepStrictEqual(reached, []),
      'No export word reaches the API.',
    );
  });
});

test('S5-B5 user export routes the file route passes its attachment header', async () => {
  await withUserExportEdge(async ({ origin }) => {
    const attachment = 'attachment; filename="users-for-editing-EXP-001.csv"';
    for (const path of [
      '/api/users/exports/EXP-001/file',
      '/api/users/exports/EXP-1234/file',
    ]) {
      const response = await fetch(`${origin}${path}`);
      assert.equal(response.status, 200, path);
      assert.equal(
        response.headers.get('content-disposition'),
        attachment,
        path,
      );
      await response.arrayBuffer();
    }
    for (const [method, path] of [
      ['POST', '/api/users/exports'],
      ['GET', '/api/users/exports/EXP-001'],
      ['GET', '/api/users/exports/EXP-001/file/extra'],
      ['POST', '/api/users/exports/EXP-001/file'],
      ['GET', '/api/users/exports/DEV-001/file'],
    ]) {
      const response = await fetch(`${origin}${path}`, { method });
      assert.equal(
        response.headers.get('content-disposition'),
        null,
        `${method} ${path}`,
      );
      await response.arrayBuffer();
    }
  });
});
