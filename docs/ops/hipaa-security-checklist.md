# HIPAA / Security Checklist

What GalvaniGraph does today for the HIPAA Security Rule's technical safeguards
(45 CFR 164.312) and related controls, what an operator must configure, and
the known gaps. Reviewed against the code on 2026-10-09.

> This is an engineering checklist, not legal advice. HIPAA compliance belongs
> to the organisation running GalvaniGraph: its risk analysis, policies, BAAs,
> training and physical safeguards are outside this document.

## Operator checklist (do these before carrying PHI)

| Do this | Why | Where |
|---|---|---|
| Terminate TLS in front of the web UI and API (nginx `:443` or a load balancer) and redirect `:80` | The shipped nginx listens on `:80` only | [tls-and-phi.md](tls-and-phi.md) |
| Set `DATABASE_SSL=true` when Postgres is not on the same host | The example env has it `false` | `.env.production.example` |
| Turn on TLS for every MLLP/HTTP connector that leaves the host | Connector TLS is opt-in per connector | Channel editor, connector settings |
| Set **Encrypt stored data** on every channel that stores message content, and set `CONTENT_ENCRYPTION_KEY` | Encryption at rest is off by default per channel | Channel summary tab; [deployment.md](deployment.md) |
| Set `secure` or `requireTLS` on SMTP destinations and EMAIL sources, and `smtp.secure` or `smtp.require_tls` for alert email | SMTP defaults allow plaintext if the server offers no STARTTLS, the password of an SMTP destination included. An EMAIL source has `secure` on by default; with it off, the same holds for the mailbox password. Alert email that signs in always needs TLS | Connector settings, system SMTP settings |
| Keep **Include the error text** off for alert webhooks to a service you have no business associate agreement with | It is off by default. The error text can quote a message | Alerts page, the webhook action |
| Turn on pruning with a retention period that matches your policy | Pruning is off by default per channel | Channel summary tab |
| Encrypt and access-control backup exports and `pg_dump` files | Backup export is plain JSON; dumps contain PHI | [backup-restore.md](backup-restore.md) |
| Give each person their own account with the least role that works; use **viewer** sparingly (it can read and export messages) | Accounts are the audit identity | Users page |
| Give the roles that can edit channels, code templates or global scripts (admin, deployer, developer) only to trusted administrators | Channel scripts are isolated on a best-effort basis. The sandbox blocks accidental and casual access to the host, but it is not a security boundary. Treat anyone who can create or edit a channel, code template or global script as able to run code on the GalvaniGraph server. That server holds PHI and the database credentials | Users page; [SECURITY.md](../../SECURITY.md) |
| Change the seeded `admin` password at first login (enforced) and keep at least two admins who have a password | Recovery if one admin is locked out | Users page |
| Keep `LOG_HTTP_HEADERS` unset and `LOG_LEVEL` at `info` or quieter | Header logging is for debugging only | Environment |
| Configure an alert on silence and one on queues for critical interfaces | An interface that is silent, or whose messages pile up, is a patient-safety risk | Alerts page |

## Technical safeguards

| Safeguard | Status | What the code does |
|---|---|---|
| **Unique user identification** (a)(2)(i) | Met | One account per person, created by an admin (no self-registration). The seeded admin must change its password before any other API call works. Deleting a user disables it and keeps its row: nobody can change the id the audit record names or the username, and no other account can have them. Its email address cannot be changed until the account is enabled again, so no other account can have that either. Usernames and email addresses that differ only in letter case count as different. On an enabled account the email address can be changed, after which another account can use it; every change of a name or an email address is recorded in `audit_log` with what it was and became. Never hand an account to another person. |
| **Emergency access** (a)(2)(ii) | Partial | [A command on the server](../user/access-control.md#when-no-administrator-can-sign-in) lets a named administrator back in, and is recorded in the audit log. The last enabled admin who has a password cannot be disabled or deleted. **Gaps:** no break-glass role for someone who normally has no access; the site has to name who may open the server's shell. |
| **Automatic logoff** (a)(2)(iii) | Partial | Access tokens last 15 minutes. Logout, password change, admin reset and disabling a user revoke sessions immediately, and the console says so when a logout could not. **Gap:** no idle timeout in the web UI, and each refresh starts a new session lasting `JWT_REFRESH_EXPIRES_IN` (default 7d), so an open tab stays signed in indefinitely. Open Socket.IO connections are re-checked every 60 seconds. See [Access control](../user/access-control.md#sessions-and-tokens). |
| **Encryption at rest** (a)(2)(iv) | Partial | AES-256-GCM per channel when **Encrypt stored data** is on; deploy refuses an encrypted channel with no key, and a failed encryption never falls back to plaintext. Data source passwords, the URL and secrets of alert webhooks and the client secret of single sign-on are always encrypted. A cloned channel keeps its encryption setting. Attachments are encrypted with the content (D-648). **Gaps:** off by default; the values of custom metadata columns, such as an MRN, are not encrypted, as nobody could search by them; connector credentials, the SMTP password and certificate private keys are stored in plaintext (masked in API responses only); one key, no rotation. |
| **Audit controls** (b) | Partial | The protected `audit_log` table records logins, every rejected login (with reason, including unknown usernames and lockouts), logout, refused changes of one's own password, refused (401/403) requests, event purges, the removal of a deleted channel's messages, and message content views, searches (one channel and all channels, and those of a reprocess job), exports, comparisons of stored messages and attachment downloads; those reads are refused with 503 when their record cannot be written. The server's database role can only add and read its rows, triggers refuse changes even from the owner, and months are kept at least six years ([audit log](audit-log.md)). Backup downloads (with the SHA-256 of the saved file), messages sent from the UI and test runs of scripts and channels are recorded in `audit_log` fail-closed, and so is the start of a reprocess job, with its filter. Changes to who has access, and to a user's name or email address, are recorded there in the same transaction as the change. The `events` table records reprocessing, deletes, channel/user/settings changes, and backup restore. In the Docker stack the server's database role owns no application tables: it can add and read events, and delete them only through `purge_events`, which keeps anything less than a day old; it cannot update, delete, truncate or drop them or disable the table's triggers ([Database roles](upgrade.md#database-roles)). **Gaps:** sign-in and refusal records and events are written fire-and-forget (a DB failure logs a warning and drops the record), but for those of a deleted and of a resent message, which are written in the same transaction as the change (D-466); `settings:write` can purge events older than 1 day, recorded in `audit_log` first; map, collection, log, secret and event reads are recorded best effort, and a lost one is counted in System Info ([full list](../user/access-control.md#what-is-not-audited)). |
| **Integrity** (c)(1) | Partial | Encrypted content is authenticated (GCM), so tampering fails decryption. Channel configuration keeps revision snapshots. **Gap:** plaintext content and audit rows have no hash or immutability. |
| **Person or entity authentication** (d) | Partial | bcrypt (cost 12); passwords 8 to 128 characters with a letter and a digit; 5 wrong passwords, at login, when changing one's own or when confirming who one is, lock the account for 15 minutes; every failed login gets the same answer; 5 failed logins per client address per 15 minutes are rate-limited, but only when `NODE_ENV=production`, and behind a proxy only when `TRUST_PROXY` matches the number of proxies ([details](../user/access-control.md#signing-in)). [Single sign-on](../user/access-control.md#single-sign-on) by OpenID Connect for accounts that an administrator linked, with the provider's own second factor if it asks for one. **Gaps:** no MFA of our own, and no way to require single sign-on; someone disabled at the provider keeps an open session here; admin-created users and admin resets do not force a password change; anyone can lock out a known username. |
| **Transmission security** (e)(1) | Partial | MLLP and HTTP connectors support TLS with certificate verification on by default, and the HTTP receiver supports mutual TLS. The DB pool and migrator verify certificates when `DATABASE_SSL=true`. **Gaps:** TLS is opt-in everywhere (see the operator checklist); DICOM has no TLS. |

## Related controls

| Control | Status | Notes |
|---|---|---|
| Access control (RBAC) | Partial | Four fixed roles (admin, deployer, developer, viewer), checked on every API route except login, refresh, logout, changing your own password, your own UI preferences, the health checks, `/api-docs` when enabled, and `/metrics` when `METRICS_PUBLIC=true` ([list](../user/access-control.md#endpoints-any-signed-in-user-or-anyone-can-call)). **Gap:** `messages:read`, held by every role including viewer, also allows bulk message export and attachment download; there is no per-channel scoping. Developers write server-side scripts (`channels:write`) that run at the next deploy or server start. See the [role matrix](../user/access-control.md#role-and-permission-matrix). |
| Logging hygiene | Partial | HTTP logs carry only method, URL and status by default; auth headers, cookies, passwords and tokens are redacted. **Gap:** redaction matches fixed paths, not nested keys; the server log, readable by deployer and admin (`system:info`), carries error text from scripts and connectors, which may contain PHI. Script `logger` output is written to the server log only while an administrator has that on (Settings, **Server log**; off by default), and can hold PHI then. |
| Retention and disposal | Partial | Per-channel pruning (audited) and remove-content-on-completion, which takes attachments too. A deleted channel keeps its messages, which are pruned by its settings; an admin can remove them all, with a record in the audit log. A message can be deleted only once nothing works on it, so no content of it is stored afterwards. A collection record whose life is over is deleted within about a day, counted in the audit log. Backup export excludes messages, events and password hashes, and redacts secrets it knows about, but global/config maps and code templates may hold secrets. |
| Browser security | Partial | `helmet()` on API responses, single-origin CORS, Bearer auth (no CSRF exposure), refresh token in an httpOnly SameSite=strict cookie. **Gap:** the access token is kept in `localStorage`, and nginx sets no CSP or HSTS for the web app, so an XSS bug would expose a token that can read PHI. |

## Known gaps, highest risk first

1. **TLS is opt-in everywhere.** Mitigated by the operator checklist. A code fix would ship nginx with TLS on and refuse to start in production without `DATABASE_SSL`.
2. **Encryption at rest is opt-in and incomplete** (metadata column values, connector credentials, SMTP password, certificate keys).
3. **No MFA, and no CSP/HSTS** to contain an XSS that could read the `localStorage` token.
4. **No idle timeout or absolute session lifetime.**
5. **Audit events can be dropped** on a DB write failure, but for a message's deletion and resend, and events (not `audit_log` rows) can be purged down to 1 day by `settings:write`.
6. **Viewer can bulk-export PHI**; no per-channel access.
7. **Password policy and resets:** 8-character minimum; admin resets do not force a change.
8. **Emergency access needs the server's shell:** there is no break-glass role in the console.
9. **Backup exports are unencrypted** and may contain secrets held in maps or templates.
10. **Log redaction** misses nested keys; the server log, which can carry PHI in error text, is visible to deployers.

Fixed during the 2026-10 release-readiness pass: token refreshes no longer
share the login rate limit (which logged users out behind a proxy), every
rejected login, logout and backup export is now audited, and a cloned
encrypted channel stays encrypted.
