# Sign-in in steps: second factors and single sign-on

The plan for #140 (sign-in in steps), #148 (Entra ID, built as generic OpenID Connect), #142 (authenticator app) and the parts of #141 (policy, break-glass) they need. The requirements are AUTH-MFA, AUTH-SSO, AUTH-BRK, AUTH-CUT and AUTH-LOG in [the SRS](../srs/). It keeps D-310 (access is assignments), D-324 (at most two password checks at once), D-333 (the access lock) and D-415 (a sign-in acts on the account as it is when it writes). An agent with a fresh context attacked the first version; what that changed is at the end.

Not here, and no code for it: passkeys (#143), LDAP, SAML, SCIM, roles from Entra groups, ending a session when the provider disables the person (AUTH-SSO-09), making accounts for unknown people, and people linking their own account.

## Terms

- **Method:** says who someone is. The password, or the OIDC provider.
- **Factor:** a second proof by the same person. The authenticator app, or one of its recovery codes.
- **Pending sign-in:** a method succeeded and a factor is still due. It is not a session.
- **Recent check:** the session's person proved themselves in the last 5 minutes.
- **Link:** the identity at the provider that may sign in as an account.

## Order of the slices

Each merges by itself and leaves nothing unused.

1. **Recent check (#140).** Today a stolen or unattended session can make a new administrator. This closes that for passwords, before any factor exists.
2. **OIDC sign-in (#148).** The second caller of the code that opens a session, so that code is split from the password check here. Settings, sign-in, links, and the server command that lets a locked-out administrator back in: an expired client secret can lock people out from this slice on. It lands in parts: the server command (D-632); settings, links and sign-in for accounts that all have a password (D-633); then the recent check at the provider, and accounts without a password (D-634).
3. **Authenticator app (#142), with pending sign-ins (#140).** A pending sign-in without a factor to ask for would be dead code, so it lands with the first factor. The server command clears factors too.
4. **Policy (#141).** Who must have a factor, who must use single sign-on, and when the provider's own second factor counts.

## 1. Recent check

- `sessions.checked_at`: when this session's person last proved themselves, or null for never. A password sign-in sets it. A refresh deletes the session row and makes a new one, and copies it: a refresh is no check. Sessions from before the migration have null.
- `requireRecentCheck` runs after `requirePermission`. It answers 401 `REAUTH_REQUIRED` when `checked_at` is null or older than 5 minutes, and refuses an API key with 403: a key cannot prove that a person is there.
- **What needs it:** whatever gives someone access, or lets the caller act as someone else. Creating a user; a change of a user with a role or that enables them; the reset of another user's password; deleting a user while taking over their keys, which answers with new secrets; create, edit and delete of a role; every write of assignments; adding an existing channel to a group that gives access; issue, replace and enable of an API key; a restore of a backup. Later links, factors, sign-in settings and the policy.
- **What does not:** cutting someone off (disable, revoke a key, delete a user, end sessions) and unlocking, so that an emergency is never held up. Taking an assignment away shares its route with giving one and needs the check; disabling the person does not.
- A test walks every route guarded by a permission over users, roles, keys or backups. Each has the check or is on a list with the reason.
- `POST /auth/reauthenticate` takes the password. A wrong one answers 400, as the own password change does: the web takes a 401 for an ended session, refreshes, and would send, and count, it twice. It counts towards the account's lock (AUTH-LOG-03) and never clears the count. It is refused while the account is locked, though the session goes on (AUTH-LOG-12). It has no rate limit of its own, like the own password change: the lock is the limit, and one by address would let a colleague's typing errors stop an administrator behind the same address. Nobody unlocks their own account.
- It sets `checked_at` on this session under the user's row, so a reset that came first wins. When a refresh replaced the session meanwhile it answers so, and the web sends it again. It is in the audit log, passed or failed.
- The web shows one dialog and then sends the refused request again, once. A 401 with this code never starts a token refresh or a sign-out.

## 2. OIDC sign-in

**Library:** `openid-client` 6 (OpenID certified, MIT; its only dependencies, `jose` and `oauth4webapi`, are by the same maintainer). Discovery, PKCE, the token request and the ID token checks are its job, not ours. Its requests go through a lookup that refuses loopback and link-local addresses. What it discovers is cached, because anyone can start a sign-in.

**Settings** are a table of their own, not rows of `system_settings`: any key of those can be written through the generic settings routes, a restore, or an API key with `settings:write`. Their route needs `settings:write`, a person and a recent check. On or off, button label, issuer, client id, client secret, allowed email domains, and whether the provider may sign someone in without asking.

- The secret is encrypted with `content-crypto.ts` and never returned. Without `CONTENT_ENCRYPTION_KEY` single sign-on cannot be turned on. A change of issuer without a new secret clears it: otherwise the change would send the stored secret to whatever server the new issuer names.
- The issuer must be `https`. Entra's `common`, `organizations` and `consumers` are refused, the last under its tenant id too: they let any tenant in. In production `FRONTEND_URL` must be `https`.
- A backup carries neither these settings nor links.

**The flow**

1. `POST /auth/oidc/start` makes `state`, `nonce` and a PKCE verifier, puts them in a cookie of 10 minutes with the purpose, the issuer, a number that says when it began (D-704) and, for a recent check, the session, and answers with the provider's address. It is a `POST` with JSON, so another site cannot start one, and a check can carry the access token. The cookie is `HttpOnly`, `SameSite=Lax` (the provider's redirect comes from another site), signed with a key derived from `JWT_SECRET` for this alone, and in production `Secure` and named `__Host-…`, so another site under the same domain cannot plant one.
2. `GET /auth/oidc/callback` needs that cookie, clears it, and compares its `state` and its issuer with the settings of now. So an answer works only in the browser that asked (AUTH-SSO-08), and a code of the old issuer never goes to a new one. The address it was reached by is built from `FRONTEND_URL`, never from the request's `Host`. It has a rate limit of its own, since a refusal is a redirect, which the sign-in limiter counts as a success.
3. The library exchanges the code with the verifier and checks signature, `iss`, `aud`, `exp` and `nonce`. A code used twice fails at the provider.
4. The account is the one linked to the identity. The session is opened under the user's row, for an enabled account, with the link **read again there**: a link removed meanwhile gives no session, nor does a sign-in that began before the user's sessions were last ended (D-704).
5. The answer sets the refresh cookie and redirects to a fixed page of the web, which calls `/auth/refresh`. No token is ever in a URL, and there is no "return to" parameter.

Every refusal redirects to the sign-in page with one of a few fixed codes, and that of a check of an open session to a page that tells the window waiting for it (D-634). The reason is in the audit log. An error text of the provider is never shown.

**The provider asks each time** (`prompt=login`) unless a setting allows it not to. On a shared workstation the next person could otherwise be signed in as the last one with one click. It is a default, not a protection: the person at the browser can take it out of the address.

**The identity** is the issuer with the subject. For Entra it is the issuer, which names the tenant, with `oid`: Entra's `sub` is another one for each application and is shown nowhere, while `oid` never changes, is never reused, and is the "Object ID" an administrator sees in the directory. An email address or a username is never used (AUTH-SSO-06). Microsoft says of Entra's `email`: "Never use it for authorization". #148 asked for a link by verified email; this replaces it (D-A6 in the [SRS review](../srs/REVIEW.md), option a).

**Links** are made and removed by an administrator, and by nobody else.

- It takes `users:write`, a recent check, the access lock, and the right to manage the account for as long as it lasts (`assertCanManageToTheEnd`), as the reset of a password does. Never one's own account.
- They give the subject. A new user can be created with a link instead of a password.
- A person whose identity is unknown is refused. The page shows them their own id at the provider, to give to an administrator. It comes from a signed cookie, never from the address: a link that shows someone else's id would get the wrong person linked. There is no list of refused people to pick from, because its names would be whatever each of them typed at the provider.
- An account has at most one link per issuer, and an identity at most one account.
- The link, who made it and when is shown with the user and where access is given to them, so that a link made before the access is seen.
- Removing one ends the user's sessions. The dialog in which a password is reset shows the links with a button to remove each, and says that a new password does not remove them.

**Domains.** If set, the `email` claim must be in one of them, compared whole after the last `@`. This only narrows who gets in; it is never who someone is. When the provider sends `email_verified: false`, it does not count.

**Lock.** The lock stops the guessing of passwords and codes. A single sign-on that needs no code here is not refused by it and does not clear it: otherwise anyone could keep someone out by typing their username five times. An account without a password counts no wrong ones.

**Recent check.** A single sign-on sets `checked_at` to the provider's `auth_time`, or to null without one: the provider may have answered from an old session without asking. Someone who has a link can pass a check at the provider, with `prompt=login` and `max_age=0`, whose answer must be for the linked identity with an `auth_time` after the start, less a minute for clocks that differ. Someone who has a password too may use either. Without `auth_time` it is refused, and the docs say how to turn that claim on in Entra.

**Never locked out**

- The check for the last administrator counts only those with a password. So single sign-on can fail in any way and one can still sign in.
- A command in the server image, run by whoever has the server's shell and database (AUTH-BRK-05): for one named administrator it enables, unlocks, removes the links and, from slice 3, the factors, ends the sessions and sets a one-time password that must be changed, which it prints. The change and its audit record are one transaction.

## 3. Authenticator app and pending sign-ins

- **Pending sign-in:** a row (hash of a random token, user, method, expiry in 5 minutes) and a `HttpOnly`, `SameSite=Strict` cookie. It is another kind of thing than a session: no guard knows it, so nothing but the factor routes can take it. A JWT with a `type` would rely on every reader checking the type. A new sign-in replaces it. The page names the account and offers "not you".
- Everything that ends a user's sessions ends their pending sign-ins, in the same transaction and by one helper, `revokeSessions` (AUTH-CUT-12). It ends a single sign-on under way already (D-704), and deletes the pending rows from this slice on. A pending sign-in is made under the user's row with the password or link that was checked, and both are looked at again when it is finished.
- **The count of failures is cleared only when the last step is done** (AUTH-LOG-06). With a factor active, an own password change needs the factor and does not clear the count. Otherwise someone with the password could try codes for ever, clearing the count each time.
- **Verify:** one transaction takes the user's row, then the pending row, then the code. A wrong code is counted on that transaction, which **commits**, and the refusal is its result, not a throw that would take the count back. A right one deletes the pending row and opens the session. A secret that cannot be decrypted answers 503 and counts nothing.
- **Code:** `otpauth`, SHA-1, 6 digits, 30 seconds, one step either way. The step is taken with `UPDATE … WHERE last_step < step`, also at enrolment, so two requests with one code give one session.
- **Secret:** encrypted with `content-crypto.ts`. Enrolment is refused without `CONTENT_ENCRYPTION_KEY`. Shown once with a QR code drawn in the browser, active after a first valid code. Until then it is no factor.
- **Recovery codes:** 10, each 80 random bits, stored as SHA-256 (`hashToken`), shown once. They need no slow hash at that length. Deleted when used. A wrong one counts towards the lock.
- Enrolling takes the current password in the same request, or a check at the provider made for it, whatever `checked_at` says: with a factor of their own, someone with a stolen session would keep the person out for good. Removing and new codes need a recent check. With a factor active, the recent check asks for the factor (AUTH-MFA-10).
- An administrator can clear a user's factors with a recent check, under the access lock and the same rule as a link. It ends their sessions.
- A user with a factor is asked for it after single sign-on too, until slice 4 lets an administrator trust the provider's. That step counts and obeys the lock.

## 4. Policy

One pure function in core-models: from the roles someone holds, their method, their factors, the provider's `amr` and the settings to what is due: nothing, a factor, enrolment, or "use single sign-on". Its settings are in the table of slice 2.

- **Second factor for** nobody, administrators, chosen roles or everyone. Someone it covers who has none enrols during the pending sign-in and reaches nothing else.
- **Trust the provider's second factor**, off by default: the answer's `amr` must have `mfa` (AUTH-SSO-03). In Entra v2 tokens it is an optional claim.
- **Single sign-on for chosen roles**, never the administrator's: their password is refused with the usual answer. An administrator's password always works, with their factor (AUTH-SSO-02).
- A policy that covers more people does not end sessions. It applies at the next sign-in.

## Locks

The access lock comes first where one is taken, and a user's row before that user's own rows.

| Write | Order |
|---|---|
| Recent check | user, session |
| Single sign-on | user, link again, session or pending sign-in |
| Link made | access lock, user, link |
| Link removed, factors cleared, server command | access lock, user, links or factors, pending sign-ins, sessions |
| Pending sign-in finished | user, pending sign-in, factor, session |
| Own factor removed | user, factor |
| Settings and policy | access lock, settings |

## Known limits, to be said in the docs

- Someone disabled at the provider keeps an open session here until it ends or is ended. Disabling them here is at once.
- Whoever has a new account's first password can enrol their own app first.
- Someone without a password can do nothing that needs a recent check while the provider is away or sends no `auth_time`.
- Wrong passwords for a username still lock its password sign-in for 15 minutes.

## What the attack changed

It was made on paper, against the code of the day, and found nothing that can be used today.

- A single sign-on counted as a recent check, though the provider may not have asked anyone. It counts from `auth_time` now.
- The settings were writable through three other ways, one of which would have sent the client secret to another server. They have their own table, and a new issuer clears the secret.
- A link outlived every way to cut someone off, and someone with a stolen session could make one. People no longer link their own account, and making accounts for unknown identities is left out: it gave an account that can do nothing, which a refusal is too, and brought look-alike and squatted names.
- A link removed during a sign-in gave a session all the same. It is read again.
- The administrator would have picked from a list of names that strangers wrote. The person brings their id.
- A helper with rights for a week could have linked themselves to a lasting account. It takes the rule of the password reset now.
- Everyone could have been locked out before there was a way back. The command moved to slice 2, and the last administrator needs a password.
- The list of guarded routes missed the creation of a user, and three others. A test walks them all.
- The count of wrong codes would have waited on itself or been taken back. It is counted on the transaction, which commits.
- A wrong password at the check would have counted twice.
- Anyone could have switched single sign-on off for a person by failing their password.
- The start could not know the session, and its cookie could be planted.

Not taken: a notice at the next sign-in that a link was made. Only an administrator makes one now, it is in the audit log, and it is shown with the user.
