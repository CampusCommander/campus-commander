import { Injectable, computed, inject, signal } from '@angular/core';
import { accessMeSchema } from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import { coverageOf } from './asset-coverage';

/** The answer of `GET /api/access/me` (OU design :255). */
type AccessMe = ReturnType<typeof accessMeSchema.parse>;

/** The read actions whose scoped coverage needs the collection names of the person. */
const CAPTION_ACTIONS = ['devices:read', 'users:read'] as const;

/** The names of one answer, and the identity and scope revision they belong to. */
interface Published {
  key: string;
  names: readonly string[];
}

/**
 * The collection names of the signed-in person, read once from `GET /api/access/me`.
 *
 * The read runs only while the session holds scoped coverage of a caption action, once per
 * identity and scope revision. A page change sends no second read, and a changed identity or
 * scope revision drops the answer and reads again. An answer of an older session publishes
 * nothing (S1 design :293).
 */
@Injectable({ providedIn: 'root' })
export class AccessMeStore {
  private readonly auth = inject(AuthStore);
  /** The published names. A failed read publishes none. */
  private readonly answer = signal<Published | null>(null);
  /** The key the store has aligned to. A changed key drops the answer at once. */
  private aligned: string | null = null;
  /** The read in flight and the key it belongs to. */
  private reading: { key: string; promise: Promise<void> } | null = null;

  /** The distinct collection names of the answer, in answer order. */
  readonly names = computed<readonly string[]>(() => {
    const answer = this.answer();
    return answer && answer.key === this.key() ? answer.names : [];
  });

  /**
   * Read the names when the session holds scoped coverage. The pages call this on open, so a
   * failed read answers on the next page open.
   */
  ensure(): void {
    const key = this.key();
    if (key !== this.aligned) {
      this.aligned = key;
      this.answer.set(null);
    }
    if (key === null || this.answer()?.key === key) return;
    if (this.reading?.key === key) return;
    const promise = this.read(key).finally(() => {
      if (this.reading?.key === key) this.reading = null;
    });
    this.reading = { key, promise };
  }

  /** The identity and scope revision of the read, or null when no caption needs it. */
  private key(): string | null {
    if (this.auth.metadata()?.phase !== 3) return null;
    const session = this.auth.session();
    if (!session) return null;
    const scoped = CAPTION_ACTIONS.some(
      (action) => coverageOf(this.auth, action) === 'scoped',
    );
    return scoped
      ? `${session.identity.id}:${session.identity.scopeRevision}`
      : null;
  }

  private async read(key: string): Promise<void> {
    const token = this.sessionToken();
    let answer: AccessMe | null = null;
    try {
      const response = await this.auth.request('/api/access/me');
      if (!response.ok) throw new Error();
      answer = accessMeSchema.parse(await response.json());
    } catch {
      // A failed read shows no names and no error line.
      answer = null;
    }
    // An answer of an older session, or of another identity or scope revision, publishes nothing.
    if (!this.currentSession(token) || key !== this.key()) return;
    this.answer.set(answer === null ? null : { key, names: namesOf(answer) });
  }

  private sessionToken(): string | undefined {
    const session = this.auth.session();
    return session
      ? `${session.identity.id}:${session.identity.permissionVersion}:${session.csrfToken}`
      : undefined;
  }

  private currentSession(token: string | undefined): boolean {
    return token === this.sessionToken() && !this.auth.interrupted();
  }
}

/** The distinct collection names of one answer, in answer order. */
function namesOf(answer: AccessMe): readonly string[] {
  const names: string[] = [];
  for (const assignment of answer.assignments) {
    const name = assignment.collectionName;
    if (name === null || names.includes(name)) continue;
    names.push(name);
  }
  return names;
}
