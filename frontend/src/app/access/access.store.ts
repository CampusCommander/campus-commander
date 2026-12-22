import { effect, inject, Injector, untracked } from '@angular/core';
import { patchState, signalStore, withMethods, withState } from '@ngrx/signals';
import type * as z from 'zod';
import {
  accessAssignmentPageSchema,
  accessAssignmentRowSchema,
  accessCollectionDetailSchema,
  accessCollectionListSchema,
  accessDeleteResultSchema,
  accessOrgUnitsSchema,
  accessRejectionSchema,
  accessRoleDetailSchema,
  accessRoleListSchema,
  accessRoleRecordSchema,
  accessSaveResultSchema,
  assetPermissionCatalogSchema,
  orgUnitRefreshSchema,
  platformPrincipalPageSchema,
  type AccessRunningJob,
  type PlatformPrincipal,
  type SessionResponse,
} from '@campus/application-contracts';
import { AuthStore } from '../auth.store';

export type AccessPermissionCatalog = z.infer<
  typeof assetPermissionCatalogSchema
>;
type AccessRoleList = z.infer<typeof accessRoleListSchema>;
export type AccessRoleListItem = AccessRoleList['items'][number];
type AccessRoleDetail = z.infer<typeof accessRoleDetailSchema>;
export type AccessRoleRecord = z.infer<typeof accessRoleRecordSchema>;
/** The saved role and the running jobs that its save affects (design 3.13, S2-B8). */
export interface AccessRoleSave {
  readonly role: AccessRoleRecord;
  readonly runningJobs: readonly AccessRunningJob[];
}
type AccessCollectionList = z.infer<typeof accessCollectionListSchema>;
export type AccessCollectionListItem = AccessCollectionList['items'][number];
export type AccessCollectionDetail = z.infer<
  typeof accessCollectionDetailSchema
>;
export type AccessCollectionEntry = AccessCollectionDetail['entries'][number];
/** The hierarchy answer of GET /api/access/org-units and the refresh route. */
export type AccessOrgUnits = z.infer<typeof accessOrgUnitsSchema>;
export type AccessOrgUnitRow = AccessOrgUnits['units'][number];
export type AccessOrgUnitRefresh = z.infer<typeof orgUnitRefreshSchema>;
type AccessAssignmentPage = z.infer<typeof accessAssignmentPageSchema>;
export type AccessAssignmentRow = z.infer<typeof accessAssignmentRowSchema>;
type AccessSaveResult = z.infer<typeof accessSaveResultSchema>;
type AccessDeleteResult = z.infer<typeof accessDeleteResultSchema>;

/** The reasons of a refused write: the server reasons plus the transport kinds. */
export type AccessWriteFailureReason =
  | z.infer<typeof accessRejectionSchema>['reason']
  | 'forbidden'
  | 'not-found'
  | 'unavailable';

/** A refused or unreadable write keeps the editor open with its inputs. */
export interface AccessWriteFailure {
  readonly ok: false;
  readonly reason: AccessWriteFailureReason;
  readonly assignmentCount: number | null;
}

export type AccessWriteResult<T> =
  | { readonly ok: true; readonly value: T }
  | AccessWriteFailure;

/** One role card: the identity and the assignment count of the opened row. */
export interface AccessRoleSummary {
  readonly roleId: string;
  readonly name: string;
  readonly revision: number;
  readonly assignmentCount: number;
}

interface AccessState {
  /** The identity, permission version, and CSRF token that the held answers belong to. */
  sessionKey: string | null;
  permissions: AccessPermissionCatalog | null;
  permissionsLoading: boolean;
  permissionsFailed: boolean;
  roles: AccessRoleList | null;
  rolesLoading: boolean;
  rolesFailed: boolean;
  roleId: string | null;
  roleDetail: AccessRoleDetail | null;
  roleLoading: boolean;
  roleFailed: boolean;
  collections: AccessCollectionList | null;
  collectionsLoading: boolean;
  collectionsFailed: boolean;
  collectionId: string | null;
  collectionDetail: AccessCollectionDetail | null;
  collectionLoading: boolean;
  collectionFailed: boolean;
  /** The last hierarchy read of GET /api/access/org-units, replaced by a granted refresh. */
  orgUnits: AccessOrgUnits | null;
  orgUnitsLoading: boolean;
  orgUnitsFailed: boolean;
  platformUsers: PlatformPrincipal[] | null;
  platformUsersLoading: boolean;
  platformUsersFailed: boolean;
  assignmentRows: AccessAssignmentRow[];
  assignmentTotal: number;
  assignmentsLoaded: boolean;
  assignmentsLoading: boolean;
  assignmentsFailed: boolean;
}

const initialState: AccessState = {
  sessionKey: null,
  permissions: null,
  permissionsLoading: false,
  permissionsFailed: false,
  roles: null,
  rolesLoading: false,
  rolesFailed: false,
  roleId: null,
  roleDetail: null,
  roleLoading: false,
  roleFailed: false,
  collections: null,
  collectionsLoading: false,
  collectionsFailed: false,
  collectionId: null,
  collectionDetail: null,
  collectionLoading: false,
  collectionFailed: false,
  orgUnits: null,
  orgUnitsLoading: false,
  orgUnitsFailed: false,
  platformUsers: null,
  platformUsersLoading: false,
  platformUsersFailed: false,
  assignmentRows: [],
  assignmentTotal: 0,
  assignmentsLoaded: false,
  assignmentsLoading: false,
  assignmentsFailed: false,
};

/** The state after a change of the identity, the permission version, or the CSRF token. */
const clearedState: AccessState = { ...initialState };

const ASSIGNMENT_PAGE_SIZE = 100;
const PLATFORM_USER_PAGE_SIZE = 100;

function sessionKeyOf(session: SessionResponse | null): string | null {
  return session
    ? `${session.identity.id}:${session.identity.permissionVersion}:${session.csrfToken}`
    : null;
}

/**
 * The access reads and writes of S1-F1. Every request goes through `auth.request`, and every
 * answer parses with its shared schema. A change of the identity, the permission version, or
 * the CSRF token drops the held answers and repeats the reads that a page began (U18).
 */
export const AccessStore = signalStore(
  { providedIn: 'root' },
  withState<AccessState>(initialState),
  withMethods(
    (store, auth = inject(AuthStore), injector = inject(Injector)) => {
      /** The reads that a page began, so a session change can repeat them once. */
      const replays = new Map<string, () => Promise<unknown>>();
      const keyOf = () => sessionKeyOf(auth.session());
      /**
       * Every fence (a key change or a resume after an interruption) increments the
       * generation. A read from an older generation never publishes, even when the
       * identity, permission version, and CSRF token return unchanged.
       */
      let generation = 0;
      const current = (token: string | null, readGeneration: number) =>
        readGeneration === generation &&
        token === keyOf() &&
        !auth.interrupted();
      const remember = (name: string, run: () => Promise<unknown>): void => {
        replays.set(name, run);
      };
      /**
       * The lifetime of the open collection editor. Each open and each close increments it, so
       * a hierarchy read, a refresh, or a replay of a closed editor publishes nothing (R2).
       */
      let editorGeneration = 0;
      const editorCurrent = (token: number) => token === editorGeneration;
      const clearEditorState = (): void => {
        patchState(store, {
          collectionId: null,
          collectionDetail: null,
          collectionLoading: false,
          collectionFailed: false,
          orgUnits: null,
          orgUnitsLoading: false,
          orgUnitsFailed: false,
        });
      };

      const loadPermissions = async (): Promise<void> => {
        remember('permissions', loadPermissions);
        if (store.permissions() || store.permissionsLoading()) return;
        const token = keyOf();
        const readGeneration = generation;
        patchState(store, {
          permissionsLoading: true,
          permissionsFailed: false,
        });
        try {
          const response = await auth.request('/api/access/permissions');
          if (!response.ok) throw new Error();
          const catalog = assetPermissionCatalogSchema.parse(
            await response.json(),
          );
          if (!current(token, readGeneration)) return;
          patchState(store, {
            permissions: catalog,
            permissionsLoading: false,
          });
        } catch {
          if (!current(token, readGeneration)) return;
          patchState(store, {
            permissionsFailed: true,
            permissionsLoading: false,
          });
        }
      };

      const loadRoles = async (): Promise<void> => {
        remember('roles', loadRoles);
        const token = keyOf();
        const readGeneration = generation;
        patchState(store, { rolesLoading: true, rolesFailed: false });
        try {
          const response = await auth.request('/api/access/roles');
          if (!response.ok) throw new Error();
          const roles = accessRoleListSchema.parse(await response.json());
          if (!current(token, readGeneration)) return;
          patchState(store, { roles, rolesLoading: false });
        } catch {
          if (!current(token, readGeneration)) return;
          patchState(store, { rolesFailed: true, rolesLoading: false });
        }
      };

      const loadRole = async (roleId: string): Promise<void> => {
        remember('role', () => loadRole(roleId));
        const token = keyOf();
        const readGeneration = generation;
        patchState(store, {
          roleId,
          roleDetail: null,
          roleLoading: true,
          roleFailed: false,
        });
        try {
          const response = await auth.request(
            `/api/access/roles/${encodeURIComponent(roleId)}`,
          );
          if (!response.ok) throw new Error();
          const detail = accessRoleDetailSchema.parse(await response.json());
          if (!current(token, readGeneration) || store.roleId() !== roleId)
            return;
          patchState(store, { roleDetail: detail, roleLoading: false });
        } catch {
          if (!current(token, readGeneration) || store.roleId() !== roleId)
            return;
          patchState(store, { roleFailed: true, roleLoading: false });
        }
      };

      /** The detail read of the collection editor (Scope item 4). */
      const loadCollection = async (collectionId: string): Promise<void> => {
        remember('collection', () => loadCollection(collectionId));
        const token = keyOf();
        const readGeneration = generation;
        const editor = editorGeneration;
        patchState(store, {
          collectionId,
          collectionDetail: null,
          collectionLoading: true,
          collectionFailed: false,
        });
        try {
          const response = await auth.request(
            `/api/access/collections/${encodeURIComponent(collectionId)}`,
          );
          if (!response.ok) throw new Error();
          const detail = accessCollectionDetailSchema.parse(
            await response.json(),
          );
          if (
            !current(token, readGeneration) ||
            !editorCurrent(editor) ||
            store.collectionId() !== collectionId
          )
            return;
          patchState(store, {
            collectionDetail: detail,
            collectionLoading: false,
          });
        } catch {
          if (
            !current(token, readGeneration) ||
            !editorCurrent(editor) ||
            store.collectionId() !== collectionId
          )
            return;
          patchState(store, {
            collectionFailed: true,
            collectionLoading: false,
          });
        }
      };

      /**
       * One hierarchy read per editor open (Scope item 11). The answer replaces the held
       * hierarchy, so a null `failure` clears the band (U14). An answer that arrives after the
       * editor closed, or after a later editor opened, publishes nothing (R2).
       */
      const loadOrgUnits = async (): Promise<void> => {
        remember('orgUnits', loadOrgUnits);
        const token = keyOf();
        const readGeneration = generation;
        const editor = editorGeneration;
        patchState(store, { orgUnitsLoading: true, orgUnitsFailed: false });
        try {
          const response = await auth.request('/api/access/org-units');
          if (!response.ok) throw new Error();
          const answer = accessOrgUnitsSchema.parse(await response.json());
          if (!current(token, readGeneration) || !editorCurrent(editor)) return;
          patchState(store, {
            orgUnits: answer,
            orgUnitsLoading: false,
          });
        } catch {
          if (!current(token, readGeneration) || !editorCurrent(editor)) return;
          patchState(store, { orgUnitsFailed: true, orgUnitsLoading: false });
        }
      };

      const loadCollections = async (): Promise<void> => {
        remember('collections', loadCollections);
        const token = keyOf();
        const readGeneration = generation;
        patchState(store, {
          collectionsLoading: true,
          collectionsFailed: false,
        });
        try {
          const response = await auth.request('/api/access/collections');
          if (!response.ok) throw new Error();
          const collections = accessCollectionListSchema.parse(
            await response.json(),
          );
          if (!current(token, readGeneration)) return;
          patchState(store, {
            collections,
            collectionsLoading: false,
          });
        } catch {
          if (!current(token, readGeneration)) return;
          patchState(store, {
            collectionsFailed: true,
            collectionsLoading: false,
          });
        }
      };

      const loadPlatformUsers = async (): Promise<void> => {
        remember('platformUsers', loadPlatformUsers);
        const token = keyOf();
        const readGeneration = generation;
        patchState(store, {
          platformUsersLoading: true,
          platformUsersFailed: false,
        });
        const users: PlatformPrincipal[] = [];
        let offset = 0;
        let total = 0;
        try {
          do {
            const response = await auth.request(
              `/api/platform-users?offset=${offset}&limit=${PLATFORM_USER_PAGE_SIZE}`,
            );
            if (!response.ok) throw new Error();
            const page = platformPrincipalPageSchema.parse(
              await response.json(),
            );
            if (!current(token, readGeneration)) return;
            total = page.total;
            users.push(...page.items.filter((item) => item.enabled));
            if (!page.items.length) break;
            offset += page.items.length;
          } while (offset < total);
          if (!current(token, readGeneration)) return;
          patchState(store, {
            platformUsers: users,
            platformUsersLoading: false,
          });
        } catch {
          if (!current(token, readGeneration)) return;
          patchState(store, {
            platformUsersFailed: true,
            platformUsersLoading: false,
          });
        }
      };

      /** The assignment list reads one page at a time. A reset fences the running answer. */
      let assignmentRead: Promise<void> | null = null;
      let assignmentReadVersion = 0;
      let assignmentReset: Promise<void> | null = null;

      const startAssignmentRead = (offset: number): Promise<void> => {
        const version = ++assignmentReadVersion;
        const token = keyOf();
        const readGeneration = generation;
        patchState(store, {
          assignmentsLoading: true,
          assignmentsFailed: false,
        });
        const read = (async () => {
          try {
            const response = await auth.request(
              `/api/access/assignments?offset=${offset}&limit=${ASSIGNMENT_PAGE_SIZE}`,
            );
            if (!response.ok) throw new Error();
            const page: AccessAssignmentPage = accessAssignmentPageSchema.parse(
              await response.json(),
            );
            if (
              version !== assignmentReadVersion ||
              !current(token, readGeneration)
            )
              return;
            patchState(store, {
              assignmentRows:
                offset === 0
                  ? page.items
                  : [...store.assignmentRows(), ...page.items],
              assignmentTotal: page.total,
              assignmentsLoaded: true,
              assignmentsLoading: false,
            });
          } catch {
            if (
              version !== assignmentReadVersion ||
              !current(token, readGeneration)
            )
              return;
            patchState(store, {
              assignmentsFailed: true,
              assignmentsLoading: false,
            });
          }
        })();
        assignmentRead = read;
        void read.finally(() => {
          if (assignmentRead === read) assignmentRead = null;
        });
        return read;
      };

      const loadAssignments = (offset = 0): Promise<void> => {
        remember('assignments', () => loadAssignments(0));
        if (offset === 0) {
          // A reset clears the list, so a running page read must not publish its answer.
          // The reset waits for that read, then reads the first page again (U17).
          if (assignmentRead) {
            assignmentReadVersion += 1;
            if (!assignmentReset) {
              const resetKey = keyOf();
              const resetGeneration = generation;
              const running = assignmentRead;
              assignmentReset = running.then(() => {
                assignmentReset = null;
                if (resetGeneration !== generation || keyOf() !== resetKey)
                  return;
                return loadAssignments(0);
              });
            }
            return assignmentReset;
          }
          return startAssignmentRead(0);
        }
        if (assignmentRead || assignmentReset) return Promise.resolve();
        return startAssignmentRead(offset);
      };

      /** The next page, at most one read at a time (U17). */
      const loadMoreAssignments = async (): Promise<void> => {
        if (
          store.assignmentsLoading() ||
          !store.assignmentsLoaded() ||
          store.assignmentRows().length >= store.assignmentTotal()
        )
          return;
        await loadAssignments(store.assignmentRows().length);
      };

      /** A refusal of a write: 403, 404, a parsed reason, or the last row (U11). */
      const refusal = async (
        response: Response,
      ): Promise<AccessWriteFailure> => {
        if (response.status === 403)
          return { ok: false, reason: 'forbidden', assignmentCount: null };
        if (response.status === 404)
          return { ok: false, reason: 'not-found', assignmentCount: null };
        const body = await response.json().catch(() => null);
        const parsed = accessRejectionSchema.safeParse(body);
        if (!parsed.success)
          return { ok: false, reason: 'unavailable', assignmentCount: null };
        return {
          ok: false,
          reason: parsed.data.reason,
          assignmentCount: parsed.data.assignmentCount ?? null,
        };
      };

      const writeRole = async (
        path: string,
        body: unknown,
      ): Promise<AccessWriteResult<AccessRoleSave>> => {
        try {
          const response = await auth.request(path, body);
          if (!response.ok) return refusal(response);
          const answer = accessSaveResultSchema.parse(await response.json());
          if (!('role' in answer))
            return {
              ok: false,
              reason: 'unavailable',
              assignmentCount: null,
            };
          const saved = answer as Extract<AccessSaveResult, { role: unknown }>;
          return {
            ok: true,
            value: { role: saved.role, runningJobs: saved.runningJobs },
          };
        } catch {
          return { ok: false, reason: 'unavailable', assignmentCount: null };
        }
      };

      const createRole = (input: {
        name: string;
        permissions: string[];
      }): Promise<AccessWriteResult<AccessRoleSave>> =>
        writeRole('/api/access/roles', input);

      const saveRole = (
        roleId: string,
        input: {
          expectedRevision: number;
          name: string;
          permissions: string[];
        },
      ): Promise<AccessWriteResult<AccessRoleSave>> =>
        writeRole(`/api/access/roles/${encodeURIComponent(roleId)}`, input);

      const deleteRole = async (
        roleId: string,
        expectedRevision: number,
      ): Promise<AccessWriteResult<AccessDeleteResult>> => {
        try {
          const response = await auth.request(
            `/api/access/roles/${encodeURIComponent(roleId)}/delete`,
            { expectedRevision },
          );
          if (!response.ok) return refusal(response);
          return {
            ok: true,
            value: accessDeleteResultSchema.parse(await response.json()),
          };
        } catch {
          return { ok: false, reason: 'unavailable', assignmentCount: null };
        }
      };

      /**
       * The collection writes of Scope item 2. Each answers the parsed record or a refusal, and
       * null when a session change fenced its answer (R1). An older answer publishes nothing.
       */
      const writeCollection = async (
        path: string,
        body: unknown,
      ): Promise<AccessWriteResult<AccessCollectionDetail> | null> => {
        const token = keyOf();
        const writeGeneration = generation;
        try {
          const response = await auth.request(path, body);
          if (!current(token, writeGeneration)) return null;
          if (!response.ok) {
            // A refusal body settles asynchronously, so fence again after the decode.
            const result = await refusal(response);
            if (!current(token, writeGeneration)) return null;
            return result;
          }
          const answer = accessSaveResultSchema.parse(await response.json());
          // The body settles after the headers, so the fence holds after the decode too.
          if (!current(token, writeGeneration)) return null;
          if (!('collection' in answer))
            return {
              ok: false,
              reason: 'unavailable',
              assignmentCount: null,
            };
          const record = (
            answer as Extract<AccessSaveResult, { collection: unknown }>
          ).collection;
          return {
            ok: true,
            value: {
              collectionId: record.collectionId,
              name: record.name,
              revision: record.revision,
              entries: record.entries.map((entry) => ({
                orgUnitId: entry.orgUnitId,
                orgUnitPath: entry.lastKnownPath,
                lastKnownPath: entry.lastKnownPath,
                includeDescendants: entry.includeDescendants,
                missing: false,
                coveredUnitCount: 0,
              })),
            },
          };
        } catch {
          if (!current(token, writeGeneration)) return null;
          return { ok: false, reason: 'unavailable', assignmentCount: null };
        }
      };

      const createCollection = (input: {
        name: string;
        entries: { orgUnitId: string; includeDescendants: boolean }[];
      }): Promise<AccessWriteResult<AccessCollectionDetail> | null> =>
        writeCollection('/api/access/collections', input);

      const saveCollection = (
        collectionId: string,
        input: {
          expectedRevision: number;
          name: string;
          entries: { orgUnitId: string; includeDescendants: boolean }[];
        },
      ): Promise<AccessWriteResult<AccessCollectionDetail> | null> =>
        writeCollection(
          `/api/access/collections/${encodeURIComponent(collectionId)}`,
          input,
        );

      const deleteCollection = async (
        collectionId: string,
        expectedRevision: number,
      ): Promise<AccessWriteResult<AccessDeleteResult> | null> => {
        const token = keyOf();
        const writeGeneration = generation;
        try {
          const response = await auth.request(
            `/api/access/collections/${encodeURIComponent(collectionId)}/delete`,
            { expectedRevision },
          );
          if (!current(token, writeGeneration)) return null;
          if (!response.ok) {
            // A refusal body settles asynchronously, so fence again after the decode.
            const result = await refusal(response);
            if (!current(token, writeGeneration)) return null;
            return result;
          }
          const answer = accessDeleteResultSchema.parse(await response.json());
          // The body settles after the headers, so the fence holds after the decode too.
          if (!current(token, writeGeneration)) return null;
          return {
            ok: true,
            value: answer,
          };
        } catch {
          if (!current(token, writeGeneration)) return null;
          return { ok: false, reason: 'unavailable', assignmentCount: null };
        }
      };

      /**
       * One manual hierarchy refresh (Scope item 7). A 409, a 403, a 503, and an unreadable
       * answer each answer a failure. A denied or unavailable answer keeps the held hierarchy
       * and the read time, so only `granted` publishes the new tree.
       */
      const refreshOrgUnits =
        async (): Promise<AccessWriteResult<AccessOrgUnitRefresh> | null> => {
          const token = keyOf();
          const readGeneration = generation;
          const editor = editorGeneration;
          try {
            const response = await auth.request(
              '/api/access/org-units/refresh',
              {},
            );
            if (!current(token, readGeneration) || !editorCurrent(editor))
              return null;
            if (!response.ok)
              return {
                ok: false,
                reason: 'unavailable',
                assignmentCount: null,
              };
            const answer = orgUnitRefreshSchema.parse(await response.json());
            // The body settles after the headers, so the fence holds after the decode too.
            if (!current(token, readGeneration) || !editorCurrent(editor))
              return null;
            if (answer.state === 'granted')
              patchState(store, {
                orgUnits: { hierarchy: answer.hierarchy, units: answer.units },
                orgUnitsLoading: false,
                orgUnitsFailed: false,
              });
            return { ok: true, value: answer };
          } catch {
            if (!current(token, readGeneration) || !editorCurrent(editor))
              return null;
            return { ok: false, reason: 'unavailable', assignmentCount: null };
          }
        };

      const createAssignment = async (input: {
        principalId: string;
        roleId: string;
        collectionId: string | null;
      }): Promise<AccessWriteResult<AccessSaveResult>> => {
        try {
          const response = await auth.request('/api/access/assignments', input);
          if (!response.ok) return refusal(response);
          return {
            ok: true,
            value: accessSaveResultSchema.parse(await response.json()),
          };
        } catch {
          return { ok: false, reason: 'unavailable', assignmentCount: null };
        }
      };

      const deleteAssignment = async (
        assignmentId: string,
      ): Promise<AccessWriteResult<AccessDeleteResult>> => {
        try {
          const response = await auth.request(
            `/api/access/assignments/${encodeURIComponent(assignmentId)}/delete`,
            {},
          );
          if (!response.ok) return refusal(response);
          return {
            ok: true,
            value: accessDeleteResultSchema.parse(await response.json()),
          };
        } catch {
          return { ok: false, reason: 'unavailable', assignmentCount: null };
        }
      };

      /** Open one collection editor lifetime and drop the data of the previous one (R2). */
      const openCollectionEditor = (): void => {
        editorGeneration += 1;
        clearEditorState();
      };

      /**
       * Close the editor lifetime. A held hierarchy read, a held refresh, and the replay
       * registrations of the closed editor publish nothing (Scope rule 6, R2).
       */
      const closeCollectionEditor = (): void => {
        editorGeneration += 1;
        replays.delete('collection');
        replays.delete('orgUnits');
        clearEditorState();
      };

      // A change of the identity, the permission version, or the CSRF token drops the
      // held answers and repeats the reads that a page began (U18). A resumed session
      // with the same key also repeats a read that the interruption fenced.
      patchState(store, { sessionKey: keyOf() });
      let interruptedBefore = untracked(() => auth.interrupted());
      effect(
        () => {
          const key = keyOf();
          const interrupted = auth.interrupted();
          const previous = untracked(() => store.sessionKey());
          const resumed = untracked(() => interruptedBefore) && !interrupted;
          interruptedBefore = interrupted;
          if (key === previous && !resumed) return;
          // Every transition fences every read that started before it, including a
          // resume that restores the identical key (R1).
          generation += 1;
          // A read of the old session must not publish, and a new read may start now.
          // A queued reset from before the fence must not run either.
          assignmentReadVersion += 1;
          assignmentRead = null;
          assignmentReset = null;
          if (key !== previous) {
            // Bind the replacement key with the cleared answers. A null session clears
            // too, so a later sign-in clears again and replays its page reads.
            patchState(store, { ...clearedState, sessionKey: key });
          } else {
            // The fenced read left its loading flag behind. Keep the held answers and
            // let the replay replace them.
            patchState(store, {
              permissionsLoading: false,
              rolesLoading: false,
              roleLoading: false,
              collectionsLoading: false,
              collectionLoading: false,
              orgUnitsLoading: false,
              platformUsersLoading: false,
              assignmentsLoading: false,
            });
          }
          if (key === null) return;
          for (const replay of [...replays.values()]) void replay();
        },
        { injector },
      );

      return {
        loadPermissions,
        loadRoles,
        loadRole,
        loadCollections,
        loadCollection,
        loadOrgUnits,
        openCollectionEditor,
        closeCollectionEditor,
        loadPlatformUsers,
        loadAssignments,
        loadMoreAssignments,
        createRole,
        saveRole,
        deleteRole,
        createCollection,
        saveCollection,
        deleteCollection,
        refreshOrgUnits,
        createAssignment,
        deleteAssignment,
      };
    },
  ),
);
