# Passkey sign-in: design and build phases

## Goal

People can add, name and remove several passkeys on their account page, and sign in with one instead of waiting for an emailed code. Emailed codes and authenticator apps (TOTP) keep working. The feature is off until `PASSKEYS_ENABLED=true`.

## How a passkey counts next to codes and TOTP

TOTP in Tunnus is not a second step. It is another way to answer the code question, and it stops working if the email address has not been confirmed for `TOTP_EMAIL_REVERIFY_DAYS` (7).

- A passkey is a complete sign-in on its own. Tunnus always requires user verification (fingerprint, face or PIN), so it proves both the device and the person. No TOTP code is asked after it, also for people who have TOTP on. Asking for one would add work and no real protection, because the same phone usually holds both.
- The email check exists for another reason: a person whose mailbox has been closed should lose access. A passkey alone would remove that protection. So a passkey sign-in asks for one emailed code when the address was last confirmed more than `PASSKEY_EMAIL_REVERIFY_DAYS` ago. The default is 90. It is longer than for TOTP because a passkey cannot be phished. `0` turns the check off.
- Disabled accounts cannot sign in to any application, whatever the method. As with an emailed code, a disabled person can still open their own account page to see their data and status, but cannot add a passkey there.

## Settings

| Variable                      | Default            | Meaning                                                                   |
| ----------------------------- | ------------------ | ------------------------------------------------------------------------- |
| `PASSKEYS_ENABLED`            | `false`            | Turns the feature on                                                      |
| `PASSKEY_RP_ID`               | host of `ISSUER`   | Domain the passkeys belong to. The issuer's host or a parent domain of it |
| `PASSKEY_ORIGINS`             | origin of `ISSUER` | Exact origins accepted in a passkey answer, comma-separated               |
| `PASSKEY_EMAIL_REVERIFY_DAYS` | `90`               | See above                                                                 |

Start-up fails when, with the feature on, the RP ID is an IP address, has a scheme, port or path, is a single label other than `localhost`, or is not the issuer's host or a parent of it; or when an origin has a path, is not https (http is allowed for `localhost`), or is not at the RP ID or below it. The browser itself refuses public suffixes.

**Choose `PASSKEY_RP_ID` before turning the feature on.** Changing it later makes every existing passkey unusable. A parent domain lets passkeys survive a move to another subdomain.

## Security decisions

1. **Exact origin.** The RP ID says which domain a passkey belongs to; the origin says which page asked. A passkey for a parent domain can be asked for by a page on any subdomain. Tunnus accepts the answer only from the listed origins, compared exactly, so an answer collected by another subdomain is refused. Answers from inside a frame (`crossOrigin: true`) are refused too; the library does not do that when `topOrigin` is missing, so Tunnus checks it itself.
2. **What the origin check cannot do.** An origin has no path. An application on the same host as Tunnus under another path has the same origin. Script running there can already act in the signed-in person's Tunnus pages, and could ask for a passkey as well. Applications on the same host must therefore be as trusted as Tunnus. Its own host name is the real fix.
3. **A hostile subdomain** cannot sign in, but with a parent RP ID it could ask the browser to save a passkey that replaces a person's own one on that device. It needs the person's passkey user id for that. This id is therefore random, never the `sub` that applications see. The harm is a passkey that stops working, not access.
4. **Challenges** are random, stored in the database, tied to one browser (interaction cookie, or a sealed account cookie), used once (`DELETE ... RETURNING`) and live 5 minutes.
5. **User verification** is required both in the options and when checking.
6. **Signature counter:** if a key reports counters and the number does not grow, the answer is refused. Synced passkeys report 0 and are not affected.
7. **Adding, naming and removing** needs a fresh proof in the same browser: an emailed code or a passkey within the last 10 minutes. This is a sealed cookie, not `last_email_verified_at`, which is shared by all of a person's browsers. Adding and removing send a notice to the account's email.
8. **Agents never have passkeys.** The code refuses them and a database trigger enforces it.
9. **The same answer for every failure.** Unknown passkey, wrong origin, disabled account: the page says only that the passkey was not accepted. The reason goes to the audit log, without personal data.
10. **No attestation.** Tunnus does not ask which make of device is used.

## Data model (migration 022)

- `users.passkey_user_handle text UNIQUE`: 32 random bytes, base64url, made when first needed.
- `passkeys`: `id uuid`, `user_id` (cascade), `credential_id text UNIQUE` (base64url), `public_key bytea`, `counter bigint`, `transports text[]`, `device_type`, `backed_up`, `rp_id`, `name`, `created_at`, `last_used_at`. Index on `user_id`. Trigger: only for `account_type = 'person'`. At most 20 per person.
- `passkey_challenges`: `binding text PRIMARY KEY`, `purpose`, `challenge`, `user_id` (cascade, null for sign-in), `expires_at`. Emptied by the cleanup job.

## Pages

- **Sign-in page and account sign-in page:** a "Sign in with a passkey" button under the email form. It is hidden until the script finds that the browser supports passkeys, so the page still works without scripts. No email address is needed.
- **`/account/passkeys`:** list with name, created and last used, rename, remove, add. The account page has one row that links there.
- The sign-in page has had no scripts. When the feature is on, its content security policy allows exactly one script URL and one address to fetch from.
- The script calls the browser's own WebAuthn functions, with no client library. After a removal it tells the password manager which passkeys are still valid (Signal API), where supported.

## Library

`@simplewebauthn/server` 14 (MIT, maintained, Node 22+) checks the answers on the server.

## Build phases

One pull request each. Haiku implements, Opus reviews. Every phase keeps format, lint, typecheck and all tests green and changes nothing visible while the feature is off.

1. **Core:** settings, migration 022, `src/passkeys.js`, cleanup, a software authenticator for tests.
2. **Pages:** sign-in, account sign-in, `/account/passkeys`, script, notices, texts in fi, sv and en, privacy notice line.
3. **Administration and documents:** an admin operation that removes all passkeys of a user (API, CLI, MCP), security notes, deployment notes.

## Later

- Passkeys in the email field's autofill list.
- Accounts without an email address: see the invitation plan.
- Moving TOTP setup to the same fresh-proof cookie.
