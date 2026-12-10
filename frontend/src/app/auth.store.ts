import { inject } from '@angular/core';
import { patchState, signalStore, withMethods, withState } from '@ngrx/signals';
import { Router } from '@angular/router';
import {
  sessionResponseSchema,
  applicationMetadataSchema,
  type ApplicationMetadata,
  type SessionResponse,
  type Preferences,
  isAuthorized,
  type Action,
  type ResourceScope,
} from '@campus/application-contracts';

interface AuthState {
  session: SessionResponse | null;
  metadata: ApplicationMetadata | null;
  error: string | null;
  loading: boolean;
  interrupted: boolean;
  interruptedPrincipalId: string | null;
}

/**
 * True when one answer is a 409 whose reason is `access-reloaded`. The caller reloads the identity
 * and repeats the request once (S1 design 3.5, EC7).
 */
async function accessReloaded(response: Response): Promise<boolean> {
  if (response.status !== 409) return false;
  const answer: unknown = await response
    .clone()
    .json()
    .catch(() => null);
  return (answer as { reason?: unknown } | null)?.reason === 'access-reloaded';
}

export const AuthStore = signalStore(
  { providedIn: 'root' },
  withState<AuthState>({
    session: null,
    metadata: null,
    error: null,
    loading: false,
    interrupted: false,
    interruptedPrincipalId: null,
  }),
  withMethods((store, router = inject(Router)) => ({
    can(action: Action, resource: ResourceScope) {
      return (
        store.metadata()?.phase === 3 &&
        isAuthorized(store.session()?.identity.grants ?? [], action, resource)
      );
    },
    async metadataReady(refresh = false) {
      if (store.metadata() && !refresh) return store.metadata();
      try {
        const response = await fetch('/api/application', {
          signal: AbortSignal.timeout(5000),
          credentials: 'same-origin',
        });
        if (!response.ok) throw new Error();
        const metadata = applicationMetadataSchema.parse(await response.json());
        patchState(store, { metadata, error: null });
        return metadata;
      } catch {
        patchState(store, {
          error:
            'The application is unavailable. Retry or contact the installation operator.',
        });
        return null;
      }
    },
    async restore() {
      patchState(store, { loading: true });
      try {
        const response = await fetch('/api/auth/session', {
          signal: AbortSignal.timeout(5000),
          credentials: 'same-origin',
        });
        if (response.status === 401) {
          patchState(store, { session: null, error: null });
          return false;
        }
        if (!response.ok) throw new Error();
        const session = sessionResponseSchema.parse(await response.json());
        patchState(store, { session, error: null });
        return true;
      } catch {
        patchState(store, {
          session: null,
          error:
            'Your session is unavailable. Retry or contact the installation operator.',
        });
        return false;
      } finally {
        patchState(store, { loading: false });
      }
    },
    async resume() {
      const expected = store.interruptedPrincipalId();
      if (!expected || store.loading()) return;
      patchState(store, { loading: true });
      try {
        const response = await fetch('/api/auth/session', {
          credentials: 'same-origin',
          signal: AbortSignal.timeout(5000),
        });
        if (response.status === 401) {
          patchState(store, {
            error:
              'Sign in in another tab, then recheck access here. Your form values remain in this tab.',
          });
          return;
        }
        if (!response.ok) throw new Error();
        const session = sessionResponseSchema.parse(await response.json());
        if (session.identity.id !== expected) {
          patchState(store, {
            session: null,
            interrupted: false,
            interruptedPrincipalId: null,
            error:
              'You signed in with a different account. The previous form has been closed.',
          });
          await router.navigateByUrl('/login');
          return;
        }
        patchState(store, {
          session,
          interrupted: false,
          interruptedPrincipalId: null,
          error: null,
        });
        if (
          (router.url.startsWith('/platform-users') ||
            router.url.startsWith('/invitations')) &&
          !isAuthorized(session.identity.grants, 'platform-users:read', {
            kind: 'platform',
          })
        ) {
          await router.navigateByUrl('/account');
          patchState(store, {
            error: 'Your current access does not permit the previous page.',
          });
        }
      } catch {
        patchState(store, {
          error:
            'Access verification is unavailable. Retry when your connection returns. Your form values remain in this tab.',
        });
      } finally {
        patchState(store, { loading: false });
      }
    },
    /**
     * One request to Campus Commander. A JSON body posts as `application/json`; a `raw` body
     * posts as its own content type, for the raw CSV upload of design section 4.
     *
     * A 409 answer whose reason is `access-reloaded` reloads the identity and repeats the request
     * once (S1 design 3.5, EC7). This one entry point covers every caller, and the repeat relies on
     * the replay eligibility of S1 design 3.9. The repeat sends the bytes and the headers of the
     * first send. It runs only when the identity read answers the same person in the same session
     * lifetime, so a new sign-in or another person never receives the repeated write. No other
     * answer repeats, and a restore that answers false sends nothing more.
     */
    async request(
      path: string,
      body?: unknown,
      options: {
        raw?: Blob;
        contentType?: string;
        timeoutMs?: number;
      } = {},
    ) {
      if (store.interrupted())
        return Response.json({ code: 'access-changed' }, { status: 401 });
      const requestedSession = store.session();
      const hasBody = body !== undefined || options.raw !== undefined;
      // The caller may change its object while the identity read runs, so the first send keeps
      // its own bytes. A `raw` body is immutable.
      const sentBody = hasBody
        ? (options.raw ?? JSON.stringify(body))
        : undefined;
      const timeoutMs = options.timeoutMs ?? 45000;
      // The caller may change its own object and options while the identity read runs, so the
      // first send keeps its bytes, content type, and timeout.
      const contentType = options.contentType ?? 'application/json';
      const send = (session: typeof requestedSession) =>
        fetch(path, {
          method: hasBody ? 'POST' : 'GET',
          credentials: 'same-origin',
          signal: AbortSignal.timeout(timeoutMs),
          headers: hasBody
            ? {
                'content-type': contentType,
                'x-csrf-token': session?.csrfToken ?? '',
              }
            : {},
          ...(hasBody ? { body: sentBody } : {}),
        });
      // The session whose CSRF token the last send carried. The 401 branch answers for it.
      let sendingSession = requestedSession;
      let response = await send(sendingSession);
      if (await accessReloaded(response)) {
        const restored = await this.restore();
        const current = store.session();
        if (
          restored &&
          current &&
          requestedSession &&
          current.identity.id === requestedSession.identity.id &&
          current.csrfToken === requestedSession.csrfToken
        ) {
          // The same person in the same session lifetime continues on the new access.
          sendingSession = current;
          response = await send(current);
        } else if (
          restored &&
          current &&
          requestedSession &&
          current.identity.id !== requestedSession.identity.id
        ) {
          // Another person now holds this tab's session. The request is not repeated under that
          // person, and the tab closes the work of the person who started it.
          patchState(store, {
            session: null,
            interrupted: false,
            interruptedPrincipalId: null,
            error:
              'You signed in with a different account. The previous form has been closed.',
          });
          await router.navigateByUrl('/login');
        }
        // A same-person entry with another CSRF token is another sign-in, not a continuation.
        // The request is not repeated under the new session lifetime.
      }
      if (
        response.status === 401 &&
        !store.interrupted() &&
        (!store.session() ||
          store.session()?.csrfToken === sendingSession?.csrfToken)
      ) {
        if (store.metadata()?.phase === 3 && sendingSession) {
          const result = await response
            .clone()
            .json()
            .catch(() => null);
          const session = sendingSession;
          if (
            store.interrupted() ||
            store.session()?.csrfToken !== session.csrfToken
          )
            return response;
          patchState(store, {
            session: null,
            interrupted: true,
            interruptedPrincipalId: session.identity.id,
            error:
              result?.code === 'access-changed'
                ? 'Your application access changed. Your form values remain in this tab.'
                : 'Your session ended. Your form values remain in this tab.',
          });
        } else {
          patchState(store, {
            session: null,
            error: 'Your session expired. Sign in again.',
          });
          await router.navigateByUrl('/login');
        }
      }
      return response;
    },
    async savePreferences(preferences: Preferences) {
      const response = await this.request('/api/auth/preferences', preferences);
      if (!response.ok)
        throw new Error('Your preference was not saved. Retry.');
      patchState(store, (state) => ({
        session: state.session
          ? {
              ...state.session,
              identity: { ...state.session.identity, preferences },
            }
          : null,
      }));
    },
    async logout() {
      try {
        let response: Response;
        if (store.interrupted()) {
          const current = await fetch('/api/auth/session', {
            credentials: 'same-origin',
            signal: AbortSignal.timeout(5000),
          });
          if (current.status === 401) response = current;
          else {
            if (!current.ok) throw new Error();
            const session = sessionResponseSchema.parse(await current.json());
            response = await fetch('/api/auth/logout', {
              method: 'POST',
              credentials: 'same-origin',
              signal: AbortSignal.timeout(5000),
              headers: {
                'content-type': 'application/json',
                'x-csrf-token': session.csrfToken,
              },
              body: '{}',
            });
          }
        } else response = await this.request('/api/auth/logout', {});
        if (!response.ok && response.status !== 401) throw new Error();
        patchState(store, {
          session: null,
          error: null,
          interrupted: false,
          interruptedPrincipalId: null,
        });
        await router.navigateByUrl('/login');
      } catch {
        patchState(store, {
          error: 'Sign-out failed. Retry when the service returns.',
        });
      }
    },
  })),
);
