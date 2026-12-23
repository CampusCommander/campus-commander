import {
  Injectable,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { accessMeSchema } from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import { coverageOf } from './asset-coverage';

/** The answer of `GET /api/access/me` (OU design :255). */
type AccessMe = ReturnType<typeof accessMeSchema.parse>;

/** The read actions whose scoped coverage needs the collection names of the person. */
const CAPTION_ACTIONS = [
  'devices:read',
  'users:read',
  'jobs:read',
  'jobs:manage',
] as const;

/** The names of one answer, and the identity and scope revision they belong to. */
interface Published {
  key: string;
  names: readonly string[];
}

/** One read in flight, the key it belongs to, and the generation that owns it. */
interface Reading {
  key: string;
  generation: number;
  promise: Promise<void>;
}

/** The session that the store has aligned to: its caption key and its session token. */
interface Aligned {
  key: string | null;
  token: string | undefined;
}

/**
 * The collection names of the signed-in person, read once from `GET /api/access/me`.
 *
 * The read runs only while the session holds scoped coverage of a caption action, once per
 * identity and scope revision. A page change sends no second read. A changed identity, scope
 * revision, or session drops the answer and reads again, even while a caption stays mounted.
 * An answer of an older session publishes nothing (S1 design :293).
 */
@Injectable({ providedIn: 'root' })
export class AccessMeStore {
  private readonly auth = inject(AuthStore);
  /** The published names. A failed read publishes none. */
  private readonly answer = signal<Published | null>(null);
  /** The key the store has aligned to. A changed key drops the answer at once. */
  private aligned: Aligned | null = null;
  /** The read in flight and the key it belongs to. */
  private reading: Reading | null = null;
  /**
   * The ownership generation of the reads. A session loss, a replacement session, a new
   * identity, or a new scope revision bumps it, so an obsolete answer publishes nothing and
   * never clears a newer read.
   */
  private generation = 0;

  /** The distinct collection names of the answer, in answer order. */
  readonly names = computed<readonly string[]>(() => {
    const answer = this.answer();
    return answer && answer.key === this.key() ? answer.names : [];
  });

  /** The identity and scope revision of the read, or null when no caption needs it. */
  private readonly key = computed<string | null>(() => {
    if (this.auth.metadata()?.phase !== 3) return null;
    const session = this.auth.session();
    if (!session) return null;
    const scoped = CAPTION_ACTIONS.some(
      (action) => coverageOf(this.auth, action) === 'scoped',
    );
    return scoped
      ? `${session.identity.id}:${session.identity.scopeRevision}`
      : null;
  });

  constructor() {
    // A mounted caption reads the replacement identity, scope revision, or session at once.
    // The read itself runs outside the effect, so a failure waits for the next page open.
    effect(() => {
      this.key();
      this.sessionToken();
      untracked(() => void this.ensure());
    });
  }

  /**
   * Read the names when the session holds scoped coverage. The pages call this on open, so a
   * failed read answers on the next page open. It returns the read that it starts, if any.
   */
  ensure(): Promise<void> | void {
    const key = this.key();
    const token = this.sessionToken();
    if (
      !this.aligned ||
      this.aligned.key !== key ||
      this.aligned.token !== token
    ) {
      this.aligned = { key, token };
      this.generation += 1;
      this.answer.set(null);
      this.reading = null;
    }
    if (key === null || this.answer()?.key === key) return;
    if (this.reading) return this.reading.promise;
    const generation = this.generation;
    const reading: Reading = {
      key,
      generation,
      promise: Promise.resolve(),
    };
    reading.promise = this.read(key, token, generation).finally(() => {
      // Only the read that still owns the slot clears it.
      if (this.reading === reading) this.reading = null;
    });
    this.reading = reading;
    return reading.promise;
  }

  private async read(
    key: string,
    token: string | undefined,
    generation: number,
  ): Promise<void> {
    let answer: AccessMe | null = null;
    try {
      const response = await this.auth.request('/api/access/me');
      if (!response.ok) throw new Error();
      answer = accessMeSchema.parse(await response.json());
    } catch {
      // A failed read shows no names and no error line.
      answer = null;
    }
    // An answer of an older session, identity, or scope revision publishes nothing. The
    // token fence refuses a replacement session before the effect aligns to that session.
    if (generation !== this.generation) return;
    if (
      token !== this.sessionToken() ||
      !this.sessionLive() ||
      key !== this.key()
    )
      return;
    this.answer.set(answer === null ? null : { key, names: namesOf(answer) });
  }

  private sessionToken(): string | undefined {
    const session = this.auth.session();
    return session
      ? `${session.identity.id}:${session.identity.permissionVersion}:${session.csrfToken}`
      : undefined;
  }

  /** An interrupted session publishes nothing until the person signs in again. */
  private sessionLive(): boolean {
    return !this.auth.interrupted();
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
