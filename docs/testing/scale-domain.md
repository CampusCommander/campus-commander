# Scale domain

The scale domain is a real Google domain with one org unit for made-up data, the test root.
[AGENTS.md](../../AGENTS.md) names the domain, the test root, and the permission of the owner.
The script `deployment/google-proof/scale-domain.mjs` creates, counts, and removes a made-up district below the test root.
Campus Commander then meets Google with a group the size of a school.

## What exists

12 real accounts and 209 org units stand outside the test root (2026-12-24).
The Google permissions cover the whole domain, so the script alone protects them.

After a full seed, the domain also holds this data:

| Data               | Content                                                                                    |
| ------------------ | ------------------------------------------------------------------------------------------ |
| 40 org units       | 4 schools below the test root, each with a unit for staff and 8 units for the grades       |
| 2,000 users        | 1,850 students and 150 staff with made-up names, 50 of them suspended                      |
| Category `CcScale` | A text, a number, a date, a yes or no, and a text with several values, for test users only |

The address of a test user is `cc-test-<number>@<domain>`.
A number always gives the same person.
The users 1 to 5 hold the special names: accents, an apostrophe, a hyphen, and 40 characters.
The users 1 and 2 have the same name.
Each user has a random password. The script never prints, returns, or stores it.

## Before a run

- The delegation of the domain needs the scopes `admin.directory.user`, `admin.directory.orgunit`, and `admin.directory.userschema`.
- Commit the script first. The evidence names the commit.
- Start each command in the root folder of the same checkout.
- Run one command at a time.
- Run `verify` once before the first seed. It only reads, and it tests the key, the scopes, and the test root.
  It ends with `no-baseline`, because no fingerprint exists yet. Compare its counts of the outside with the counts above.

The first seed writes the fingerprint of all outside the test root to `dist/google-proof/scale-domain-outside.json`.
Each later command compares the domain with this file. Keep it until the last command ends.

## Commands

```bash
node --import ./libs/application-contracts/test-register.mjs deployment/google-proof/scale-domain.mjs seed <key-file> <subject> <client-id> <domain> <root> <users>
node --import ./libs/application-contracts/test-register.mjs deployment/google-proof/scale-domain.mjs verify <key-file> <subject> <client-id> <domain> <root>
node --import ./libs/application-contracts/test-register.mjs deployment/google-proof/scale-domain.mjs remove <key-file> <subject> <client-id> <domain> <root> <users>
```

| Command  | Result                                                                                                                                |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `seed`   | Creates what is missing from the first `<users>` people, their units, and the category. It writes the evidence file.                  |
| `verify` | Counts the test users by unit, by state, and by category. It changes nothing.                                                         |
| `remove` | Deletes no more than `<users>` test users. When no test user remains, it also deletes the units below the test root and the category. |

Each command compares all outside the test root with the fingerprint, before its first write and after its last write.
It prints counts and no names. The exit code is 0 only when the command passed.
The evidence file is `deployment/evidence/scale-domain-seed-<date>.json`.

A stop signal ends a command after its open request.
The command then waits 65 seconds, compares the outside, and prints its result.
Start a stopped command again to continue it.

## Order of the live run

1. Run `seed` with 5 users. It creates one unit.
2. Run `remove` with 5 users.
3. Run `verify`. It proves that nothing outside the test root differs.
4. Run `seed` with 2000 users.
5. Run `verify` again.

Continue only after a command that passed.

## Rules

The function `requireRequest` decides each request before it leaves:

- A create of a user names a test address and a unit inside the test root.
- A delete names an ID. A read right before it shows a test address and a unit inside the test root.
- A create or a delete of a unit concerns a unit below the test root. It never concerns the test root itself.
- A path counts in lower case and by whole segments. An encoded path, an empty path, and a path with dots count as outside.
- The ID of a user or a unit outside the test root is refused always.
- The only category is `CcScale`.
- No other request leaves. The script changes no present user or unit, and it knows no administrator, alias, group, role, or domain request.

The script sends one request at a time.
It creates up to 8 users for each second and deletes up to 4. It creates less than 1 unit for each second.
It waits 65 seconds before it creates the category, because an old list can hide a category that exists.
A quota answer waits and repeats, as in the app, for no more than 15 minutes.
A 412, a 401, and a 403 that names no quota stop the command.

## Outcomes that stop a command

After each stop, read `outside.differences` in the output.
A number above 0 there has the meaning of `outside-differs`, also with another outcome.
The value `null` means that the command compared nothing. Run `verify` to compare again.

| Outcome                                                                                                              | Cause                                                      | Next step                                             |
| -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | ----------------------------------------------------- |
| `outside-differs`                                                                                                    | An account, a unit, or a category outside the root differs | Report the counts to the owner. Run no other command. |
| `root-holds-another-user`, `root-holds-another-unit`, or `test-address-outside-root`                                 | Somebody moved or renamed an account or a unit             | Report it. A person corrects it in the Admin console. |
| `client-users-refused`, `client-units-refused`, or `client-schemas-refused`                                          | Google gave no token for the scope of this collection      | Start the command again. Report a second refusal.     |
| `address-in-use`                                                                                                     | Google keeps the address of a deleted user                 | Start the seed again later.                           |
| `http-412` for `delete unit`                                                                                         | Google keeps a deleted user in the unit for up to 30 days  | Start the remove again after this time.               |
| An outcome that starts with `refused-`                                                                               | Somebody changed a test user or a unit during a `remove`   | Report it.                                            |
| `http-412` for `create category`                                                                                     | Google holds the category, but no list showed it yet       | Start the seed again.                                 |
| `user-list-not-complete`, or an outcome that ends with `-not-shown`                                                  | A list of Google showed an old state for 30 minutes        | Start the command again.                              |
| `quota-time-limit`, or an outcome that ends with `-failed`                                                           | Google refused a request for 15 minutes, or 8 times        | Start the command again later.                        |
| `wrong-root`, `wrong-domain`, `root-not-found`, `subject-not-outside`, `user-list-incomplete`, or `category-differs` | A check before the first write failed                      | Compare the arguments with the card. Report it.       |
| `no-baseline`                                                                                                        | The fingerprint file is missing                            | Report it. A new seed writes a new fingerprint.       |

After `outside-differs`, only the owner decides whether the difference is correct.
After his yes, delete the fingerprint file. The next seed writes a new one.
