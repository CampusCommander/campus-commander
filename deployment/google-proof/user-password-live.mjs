/**
 * Live check of the password reset of one test user.
 * Run: node --import ./libs/application-contracts/test-register.mjs deployment/google-proof/user-password-live.mjs <key-file> <subject> <client-id> <test-user>
 *
 * The functions of the app send each reset. The guard and the steps come from user-signout-live.mjs.
 * The stops, the sanitizer, and the restore are those of user-account-live.mjs. Each password is
 * random and stays in memory. Nobody knows the old one, so it does not come back. A killed process
 * restores nothing, so start the script without a time limit.
 */
import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  GoogleCustomerVerifier,
  passwordResetClient,
  readPasswordResetUser,
  sendPasswordReset,
} from '@campus/google-connection';
import {
  SCOPES,
  accountRefusal,
  halt,
  runCheck,
  runScript,
} from './user-account-live.mjs';
import { answerShape, isOk, userUrl } from './user-clear-live.mjs';
import {
  UNKNOWN_USER,
  allowsOpened,
  appSteps,
  differing,
} from './user-signout-live.mjs';

export const usage =
  'Usage: node --import ./libs/application-contracts/test-register.mjs deployment/google-proof/user-password-live.mjs <key-file> <subject> <client-id> <test-user>';

const CAPABILITY = 'user-changes';
/** The query of `readPasswordResetUser`. Each test run pins it. */
const LIVE_READ = new URLSearchParams({
  fields:
    'id,primaryEmail,aliases,nonEditableAliases,orgUnitPath,isAdmin,isDelegatedAdmin',
});
/** No text of the evidence holds three of these signs in a row, so the sanitizer changes no constant. */
export const SIGNS = '!#$%&*+;=?^`|~';

/** The two kinds of password. Google documents 8 characters as the shortest one. */
const random = {
  short: () =>
    Array.from(randomBytes(3), (byte) => SIGNS[byte % SIGNS.length]).join(''),
  strong: () => randomBytes(24).toString('base64url'),
};

const limitations = [
  'The answers settle one test user of one domain on the day of the run.',
  'No read of the API shows a password or a session. The run proves the answer of Google to a reset. It does not prove that a sign-in with the old password fails, and it does not prove that a browser session ended.',
  'The reset functions of the app sent each reset. The route, its database, and the screen did not run.',
  'The check reads the two administrator flags of the test user. It reads no role, so a role through a group stays open.',
  'Each password was random and stayed in memory. Nobody knows the last one, so the test user needs a new reset before the next sign-in.',
  'Each time starts at the answer of a reset and ends at the first read of a state that then shows for 10 seconds. The check waits one second between two reads.',
  'changedFields compares two reads of the account around the refused reset. changedAccountFields compares the first read with the last one after the restore.',
  'The unknown ID is one made-up ID in the form of Google. An ID of another domain can get another answer.',
  'No Directory request names the delegated subject. Each token acts in the name of that subject.',
];

/** The body of a reset, with exactly the two fields that the app sends. */
const resetBody = (password, changePasswordAtNextLogin) => ({
  password,
  changePasswordAtNextLogin,
});

/** Google finds a user by the ID and by an address, so an ID can also name the delegated subject. */
const isSubject = (id, { subject }) =>
  id.toLowerCase() === subject.toLowerCase();

/**
 * The requests of this check. A reset names the test user by the ID of the first read, or the
 * made-up ID after a read of this run answered 404. It carries a password that this run made.
 */
export function allowsPasswordRequest(request, target) {
  return allowsOpened(request, target, ({ baseUrl, state }) => {
    const { first, secrets, unknownIsFree } = state;
    if (isSubject(first.id, target)) return [];
    const own = userUrl(baseUrl, first.id);
    const unknown = userUrl(baseUrl, UNKNOWN_USER);
    const users = unknownIsFree === true ? [own, unknown] : [own];
    const bodies = secrets.flatMap((secret) => [
      resetBody(secret, true),
      resetBody(secret, false),
    ]);
    return [
      ['GET', `${own}?${LIVE_READ}`],
      ['GET', `${unknown}?${LIVE_READ}`],
      ...users.flatMap((url) => bodies.map((body) => ['PATCH', url, body])),
    ];
  });
}

/** Make one password. The guard then opens it, and the sanitizer removes it. */
function newSecret(state, make) {
  const secret = make();
  state.secrets.push(secret);
  return secret;
}

/** Run the steps in order. A thrown code ends them, and `runCheck` then restores the user. */
async function runPasswordSteps(tools, make) {
  const { credential, evidence, state, target } = tools;
  const { callApp, fieldsAfter, readAccount, record, show } = appSteps(tools);

  /**
   * One reset as the route sends it: one token, the live read, and the one send. Each flag turns
   * true right before the request leaves. Another outcome than the expected one ends the steps.
   */
  const reset = async (step, userId, kind, changeAtNextSignIn, expected) => {
    const result = await callApp(async (signal) => {
      const client = await passwordResetClient(credential, signal);
      const live = await readPasswordResetUser(client, userId, signal);
      if (userId === UNKNOWN_USER) {
        // Only the answer 404 gives null.
        if (live !== null) throw halt('unknown-id-exists');
        state.unknownIsFree = true;
      } else {
        const body = live && { ...state.first, ...live };
        const refusal = accountRefusal({ httpStatus: 200, body }, target);
        if (refusal !== null) throw halt(refusal);
      }
      // A stop during the read ends here, so nothing leaves and no flag turns true.
      tools.stopIfAsked();
      const mayLeave = () => {
        state.userWritten = true;
        state.passwordChangeWritten = true;
        state.shortCanStay = kind === 'short';
        return true;
      };
      const send = (password) => {
        const change = { userId, password, changeAtNextSignIn };
        return sendPasswordReset(client, change, signal, mayLeave);
      };
      return await send(newSecret(state, make[kind]));
    });
    const { outcome = null, reason = null } = result.value ?? {};
    // Google clearly refused the password, so it holds nowhere.
    if (outcome === 'failed') state.shortCanStay = false;
    const [{ httpStatus = null, errorReason = null } = {}] = result.answers;
    const entry = record(step, result, {
      // A name of a header is in lower case, so the sanitizer cannot know a password in it.
      partHeaders: undefined,
      read: { httpStatus, errorReason },
      app: { outcome, reason },
      // The names alone. They show whether an answer of Google holds a password field.
      answerKeys: answerShape(result.answers.at(-1)?.body).keys ?? [],
    });
    if (result.error) throw result.error;
    if (outcome !== expected) throw halt(`${step}-${outcome}`);
    return entry;
  };

  await tools.openUnits();
  await tools.openAccount();
  const { first } = state;
  if (isSubject(first.id, target)) throw halt('user-is-delegated-subject');
  // Both times need a change that starts at false. A missing field proves nothing.
  if (first.changePasswordAtNextLogin !== false)
    throw halt('forced-password-change-not-off');

  const health = await callApp((signal) =>
    new GoogleCustomerVerifier().checkCapabilities(
      credential,
      first.customerId,
      [CAPABILITY],
      signal,
    ),
  );
  const results = health.value?.results ?? null;
  evidence.steps.push({ step: 'health-check', results });
  const verified = { capability: CAPABILITY, scopeVerified: true };
  if (!isDeepStrictEqual(results, [{ ...verified, failure: null }]))
    throw halt('health-check-failed');

  // The forced password change shows when Google keeps a part of the refused reset.
  const before = await readAccount('read-before-reset');
  await reset('reset-three-characters', first.id, 'short', true, 'failed');
  const { changedFields } = await fieldsAfter('refused-reset', before);
  if (changedFields.length > 0) throw halt('refused-reset-changed-fields');

  for (const [step, forced] of [
    ['reset-with-forced-change', true],
    ['reset-without-forced-change', false],
  ])
    await show(await reset(step, first.id, 'strong', forced, 'done'), {
      changePasswordAtNextLogin: forced,
    });

  // Google can answer 403 to an unknown ID, and a 403 ends the run. So this one comes last.
  const step = 'reset-unknown-id';
  const { app } = await reset(step, UNKNOWN_USER, 'strong', true, 'failed');
  if (app.reason !== 'not-found') throw halt(`${step}-${app.reason}`);
}

/** The check. The unit test brings its own passwords, and the command line never does. */
export const passwordCheck = (make = random) => ({
  name: 'user-password',
  usage,
  scopes: {
    units: SCOPES.units,
    schemas: SCOPES.schemas,
    user: SCOPES.user,
  },
  allows: allowsPasswordRequest,
  limitations,
  sections: () => ({ orgUnits: null, steps: [] }),
  steps: (tools) => runPasswordSteps(tools, make),
  /**
   * A password of three characters never stays. When Google did not clearly refuse it, each round
   * of the restore sends a strong one. No read shows a password. A lost reset that lands late also
   * forces a password change, so the final read shows it, and the next round follows.
   */
  repairs: ({ baseUrl, state }) =>
    state.shortCanStay
      ? [
          [
            'strong password',
            {
              method: 'PATCH',
              url: userUrl(baseUrl, state.first.id),
              data: resetBody(newSecret(state, make.strong), false),
            },
            // The app also calls an answer without this ID unknown.
            (result) => isOk(result) && result.body?.id === state.first.id,
          ],
        ]
      : [],
  summarize: ({ accountComparison: { afterRestore } }) => ({
    changedAccountFields: afterRestore && differing(afterRestore),
  }),
});

/** Run the steps, restore the user, and write the sanitized evidence. */
export function runPassword(credential, { make, ...options }) {
  return runCheck(credential, options, passwordCheck(make));
}

await runScript(import.meta.url, passwordCheck());
