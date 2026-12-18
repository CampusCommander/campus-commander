import {
  actionSchema,
  isAuthorized,
  type Grant,
} from '@campus/application-contracts';

/**
 * Mirrors `cc.full_platform_administrator` (005-platform-access.sql:25-32): every option of
 * `actionSchema` held at platform scope. An active session names an enabled principal. The server
 * stays the authority; a 403 answer still reports the refusal.
 */
export function isPlatformAdministrator(grants: readonly Grant[]): boolean {
  return actionSchema.options.every((action) =>
    isAuthorized(grants, action, { kind: 'platform' }),
  );
}
