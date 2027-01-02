# Access control

This page describes who can sign in to GalvaniGraph, how sessions work, how to cut someone off, what each built-in role can do, which roles can run code on the server or take PHI and secrets out of it, what the audit log does not record, and which endpoints need no permission. It describes the code as it is today. For the operator's side (TLS, encryption at rest, backups), see the [HIPAA / security checklist](../ops/hipaa-security-checklist.md).

## What is supported and what is not

| Capability | Supported | Notes |
|---|---|---|
| Local accounts | Yes | An admin creates each account. There is no self-registration. Passwords are stored as bcrypt hashes (cost 12); one of 72 bytes or more is reduced to a digest first, because bcrypt reads only 72. |
| Single sign-on by OpenID Connect | Yes | At one provider, such as Microsoft Entra ID, for accounts that an administrator linked. Passwords keep working, and single sign-on cannot be required. See [Single sign-on](#single-sign-on). |
| Single sign-on by SAML | No | |
| LDAP or Active Directory | No | |
| Multi-factor authentication | No | |
| API keys | Yes | A machine caller sends `Authorization: Bearer gf_<keyId>_<secret>`. Each key holds chosen permissions on every channel or on chosen channel groups, until a required end time, within what its issuer holds; see [API keys](#api-keys). They are issued and managed on the API keys page (Administration), or through `/api/v1/api-keys`. |
| Custom roles | Yes | Roles are stored in the database, and seven are built in: admin (locked), deployer, developer, viewer, channel-viewer, channel-developer and channel-deployer. A user holds a role through an assignment, and the server reads the user's assignments on every request, so a change applies to the next one. Admins create, edit, clone and delete roles on the Roles page (`roles:write`), which shows each role's holders and flags: as strong as admin, runs code, reads PHI, all channels only. The user dialog lists the roles and shows what a role change gives and takes away before it is saved. |
| Per-channel access | Yes | An assignment gives a role on every channel or on chosen channel groups; see [What scope promises](#what-scope-promises). A channel's Access tab shows who can reach it, now or at a past time. |
| Idle session timeout | No | An open browser tab keeps refreshing its session. |
| Maximum session length | No | Each refresh deletes the session and starts a new one lasting `JWT_REFRESH_EXPIRES_IN` (default 7 days), so a session that keeps refreshing never ends. |

## Signing in

**Password rules.** 8 to 128 characters, with at least one letter and at least one digit. The same rule applies when an admin creates a user, when an admin resets a password, and when users change their own. Changing your own password always needs the current one; there is no way to reset it yourself, so an admin who forgot theirs needs another admin to reset it, or [the command on the server](#when-no-administrator-can-sign-in). Every character counts. A password with half of a character in it, such as a part of an emoji that was cut in two, is refused when it is set. A password of 72 bytes or more that was set before the version that brought this does not sign in until [it is set again](../ops/upgrade-notes/d704-long-passwords.md).

**A failed login always gets the same answer**, 401 `INVALID_CREDENTIALS`, which says that the username or password is wrong or that the account is locked or disabled. It does not say which, also when the password is right, and the same password check is done in each case. Whoever cannot sign in asks an admin, who finds the reason of each refusal in the audit log. The Users page shows whether an account is disabled; it does not show a lock, but Unlock can be used at any time. When the server cannot check the login it answers 503.

**Account lockout.** Five wrong passwords for a username, with no successful login in between, lock that account for 15 minutes. A wrong current password when users change their own counts too, as does one when they [confirm who they are](#confirming-who-you-are), and changing the password with the right one starts the count again, as a login does. While the account is locked, even the correct password is refused, at login, for changing the password and for confirming who you are; sessions that are already open go on. When the lock expires the count starts again, so it takes another five failures to lock the account again. Lockout is per username, not per client, so anyone who knows a username can lock that account out. Another admin can unlock it early from the Users page (`POST /api/v1/users/:id/unlock`, permission `users:write`); nobody unlocks their own account.

**Login rate limit.** `POST /api/v1/auth/login` allows 5 failed attempts per client address per 15 minutes, counted from the first failure, and only when `NODE_ENV=production`. Successful logins do not count, however many come at once: at most 5 from one address are checked at a time, fewer when some have failed, and up to 50 more wait up to 15 seconds for their turn. One that cannot wait, or waited that long, is answered 429 and may try again in a few seconds. A login whose client hangs up before the answer counts as failed, and so does one that takes more than 30 seconds, until it succeeds; one whose client hangs up while it waits does not. A login this limit refuses is answered 429 with a `Retry-After` header. In any other `NODE_ENV` the limit is 1000. The client address comes from Express's `trust proxy` setting, which `TRUST_PROXY` sets. Behind a proxy, set it to the number of proxies in front of the server (the production example uses `1` for the bundled nginx). If it is `false` behind a proxy, every client has the proxy's address and shares one limit, so five failures from anyone block every login for 15 minutes. If it trusts more hops than there are proxies, a client can choose its own address with `X-Forwarded-For` and avoid the limit. Token refreshes have their own, looser limit (300 per 15 minutes in production).

**Forced password change.** The first start creates the first admin (`admin`) with a forced password change. It does so only in a database without accounts: a later start creates no account and gives none a role, so what administrators change about `admin` stays as they left it. Until that user changes the password, every API call except changing their own password (`POST /api/v1/users/me/password`) and logging out returns 403, and Socket.IO connections are refused. A user created by an admin, and a user whose password an admin resets, are not forced to change it.

**Every rejected login is audited** as `USER_LOGIN_FAILED`, with the reason (unknown user, wrong password, locked, disabled, an account without a password, or a password changed while it was being checked) and the client address. A refused change of one's own password is audited as `PASSWORD_CHANGE_FAILED`, in the same way.

**A login already under way** when an admin resets the password or disables or deletes the user is refused once that change is saved, or its session is ended with the user's other sessions. The same holds for a token refresh. A change of one's own password that such a change overtakes is answered 409, and the password the admin set stays. A lock refuses a login or a change of one's own password that was still being checked (423 for the change), and leaves open sessions and their refreshes alone.

## When no administrator can sign in

Someone with access to the server's shell can let one administrator back in, by username. The steps are for an install with the production Compose file.

**Write this down beforehand**, where it can be found when nobody can sign in, and change it whenever one of these changes:

- a copy of this section, with its commands;
- the host that the server runs on, and how to reach it;
- the repository's folder on that host;
- who may open a shell there, run Docker and read the file `.env` in that folder;
- the address of the console (`FRONTEND_URL`);
- the username of an administrator, better two. The first start makes one named `admin`; if you removed its roles, name another.

The note needs no password, because the command makes one.

**Then, when nobody can sign in:**

1. Open a shell on the host, and go to the repository's folder.
2. See what is running:

   ```bash
   docker compose --env-file .env -f docker/docker-compose.prod.yml ps -a
   ```

   `db`, `server` and `web` must each have a status that begins with `Up`. If they do, go to step 4.
3. If one has `Exited`, find out whether someone stopped it on purpose, for a restore for example. If not, start it, and do step 2 again. This starts the channels too.

   ```bash
   docker compose --env-file .env -f docker/docker-compose.prod.yml start
   ```

   If `server` has `Restarting`, or does not stay `Up`, this shows why:

   ```bash
   docker compose --env-file .env -f docker/docker-compose.prod.yml logs --tail 50 server
   ```

4. Let the administrator in. Put the username from the note in place of `USERNAME`:

   ```bash
   docker compose --env-file .env -f docker/docker-compose.prod.yml exec server node packages/server/dist/commands/recover-admin.js USERNAME
   ```

   It prints a one-time password. If it prints something else, see [below](#when-the-command-gives-no-password).
5. Open the address of the console in a browser. Enter the username and the new password, and choose **Sign In**. Do not use a single sign-on button under it: the command removed that link from the account.
6. The console asks for a new password at once. Enter the one-time password as the current one, then your own twice: at least 8 characters, with a letter and a digit.
7. The dashboard opens. The messages of all channels are under **Traffic**.

The command enables and unlocks that account, removes its [single sign-on links](#single-sign-on) and ends its sessions. It changes no other account. The audit log gets an `ADMIN_RECOVERED` record without a user, since nobody was signed in. Find out why an account was disabled before you let its owner back in. API keys that the administrator made keep working: if the account was misused, and the password not just forgotten, look at those too. In a development checkout the command is `pnpm --filter @galvanigraph/server admin:recover USERNAME`.

If the sign-in page says that there were too many attempts, the new password is still good: the wrong ones typed before count against the network address for up to 15 minutes, and the command cannot clear that count. Wait, or sign in from another address.

### When the command gives no password

- **There is no such user, or the user does not hold the admin role.** The command lists the usernames that hold it, and marks the disabled ones. Run it again with one of those.
- **"This failed, and may have taken effect all the same."** Run it again: that is safe, and prints a new password. If it fails again, the code at the end of the line says why, as below.
- **"Nobody holds the admin role."** There is no safe step to offer here. No command gives the role to anyone, and neither does a restart. The console refuses to take the role from the last administrator, so the database was most likely changed by hand. Do not put the role back that way: the access history would not show who gave it. What is left is to [restore a backup of the database](../ops/backup-restore.md#restore-with-pg_restore) from before, which loses every message received since. That is for whoever answers for the data to decide, not for whoever is on call. Until then, the channels keep running, and anyone who can still sign in and holds a role that reads messages can read them.
- **"The audit log could not record this."** Nothing was changed, and it fails again until the audit log can be written. Until then the console refuses to show messages too, because a read has to be recorded first. The code at the end of the line says why:
  - `(42501)`, no permission: restart the server, which gives its database role its rights again. The channels stop while it restarts. Then run the command again.

    ```bash
    docker compose --env-file .env -f docker/docker-compose.prod.yml restart server
    ```

  - `(53100)`, the disk is full: free space on the disk that holds the database, then run the command again. Do not delete anything from the database's own folder.
  - Anything else: give the line to whoever runs the database, with the page about the [audit log](../ops/audit-log.md).

## Single sign-on

People can sign in with their account at an OpenID Connect provider, such as Microsoft Entra ID, Okta or Keycloak. A button for it is then on the sign-in page, under the password. Roles and assignments stay here: nothing is read from the provider's groups.

**Setting it up**

1. On the Settings page, under **Single sign-on**, copy the redirect URI. It is made of `FRONTEND_URL`, so set that first to the address people open.
2. Register an application at the provider: a web application with a client secret and that redirect URI. At Microsoft Entra ID that is **App registrations**, **New registration**, accounts in this organizational directory only, platform **Web**; then **Certificates & secrets**, **New client secret**.
3. Back on the Settings page, enter the issuer, the client ID and the client secret, and turn it on. For Entra the issuer is `https://login.microsoftonline.com/<tenant ID>/v2.0`, the client ID is the application's, and the secret is its value, not its ID. The server asks the provider before it saves, and refuses an issuer that lets people of any organization in (`common`, `organizations`, `consumers`).
4. Link the people: edit a user, and enter their ID at the provider under **Single sign-on**. A new user can have an ID instead of a password. Someone who tries before they are linked is refused, and the sign-in page shows them the ID to give to you. For Entra it is the **Object ID** of the user. For other providers it is the `sub`.
5. Have the provider say when it asked the person: the `auth_time` claim. Without it, someone who has no password here cannot [confirm who they are](#confirming-who-you-are), and so cannot give anyone access. Most providers send it by themselves. At Entra it is an optional claim: **Token configuration**, **Add optional claim**, token type **ID**, `auth_time`.

**Who gets in.** Only the enabled account that is linked to the person's ID at that issuer. An email address or a username at the provider never decides it, because some providers let people change those themselves. An ID belongs to one account, and an account has one ID for each issuer. A link is made with `users:write` by someone who may give the account all of its access, never for one's own account, and both making and removing one are in the audit log (`IDENTITY_LINKED`, `IDENTITY_UNLINKED`). So are each sign-in (`USER_LOGIN`, with `method` `oidc`) and each refused one, with the reason, also one that came to a browser which did not start it.

**Check the provider when you link someone.** The user's page names the issuer that a new link is for. Whoever runs that server decides who the ID belongs to, so be sure that it is yours. If someone sets another one while you type, the link is refused.

**Email domains** narrow it further: with some entered, a person is refused whose email address at the provider is of another domain, is missing, or is one that the provider says it has not verified.

**Asking every time.** The provider is told to ask for the sign-in each time, so that on a shared workstation nobody is signed in as the person before them with one click. You can turn that off. It is a convenience and no protection: the person at the browser can leave it out.

**Accounts without a password.** On the Users page, choose **Single sign-on only** for a new user and enter their ID, or send `link` instead of `password` to `POST /api/v1/users`. No password signs in to such an account, and wrong ones do not lock it. An administrator can give it a password at any time; one that has a password cannot be made to have none. While the provider does not work, these people cannot sign in, so an administrator without a password does not count as [the last one](#cutting-someone-off).

**What to know before you rely on it**

- **Someone disabled at the provider keeps the session that is open here**, until it ends or you end it. Disable them here too: that works at once.
- **A new password does not remove a link.** When someone else may have used an account, look at its links as well. Removing one ends the account's sessions.
- **Whatever ends all sessions of a user ends their single sign-on under way too.** One that began before is refused when it comes back from the provider, and the sign-in page asks the person to sign in again. An own password change does this as well, and keeps only the session it was made in. An ordinary sign-out does not.
- **The lock after wrong passwords does not stop a single sign-on**, and a single sign-on does not end it.
- **A client secret expires.** At Entra after 24 months at most. From that day nobody can sign in this way until a new one is entered, so write the date down. Those who have a password here can still use it; [those who have none](#single-sign-on) cannot sign in at all.
- **When the issuer changes, everyone needs a new link**, because the old ones are for the old issuer. The client secret has to be entered again too. Whoever has no password here cannot sign in until then, and not at all while single sign-on is off.
- **The provider must be reachable** from the server and from the browsers. In production it must have an `https://` address with a certificate that Node trusts, and cannot be on the server itself.

## Confirming who you are

A session can be stolen, or left open on a shared computer. So a change that gives someone access needs the session's person to have shown who they are in the last 5 minutes, at sign-in or since. Otherwise the server refuses it with 401 `REAUTH_REQUIRED`; the console then asks for the password, or for a sign-in at the provider of [single sign-on](#single-sign-on) from someone whose account is linked there, and makes the change. These need it:

- creating a user, giving a user a role, enabling a user, and any change of a user's assignments;
- resetting another user's password;
- disabling a user while taking over their API keys;
- creating, editing and deleting a role;
- issuing, replacing and enabling an API key;
- linking an account for single sign-on, and changing the settings of single sign-on;
- putting an existing channel in a group through which someone gets permissions on it;
- restoring a backup.

Disabling a user or an API key, revoking a key, removing a single sign-on link and unlocking an account never ask, so cutting someone off is never held up. An API key is refused the changes above with 403. A new channel (created, cloned or imported) joins its group without a confirmation, also when an API key makes it.

The password goes to `POST /api/v1/auth/reauthenticate`. A wrong one answers 400 and counts towards the [account lockout](#signing-in); while the account is locked the right one is refused too, with 423. A right one does not start the count again. Each is in the audit log, as `REAUTHENTICATED` or `REAUTHENTICATION_FAILED` with the reason. A token refresh is no confirmation: the renewed session keeps the time of the last one.

At the provider it goes through a window of its own, which `POST /api/v1/auth/oidc/check` gives the address for. The provider is told to ask for the sign-in again, and must say in its answer that it did (the `auth_time` claim), for an ID that is linked to the account. Without that the answer does not count, nor when the clock of the provider is more than a minute ahead, or when the person needed more than 5 minutes there. The lock after wrong passwords does not stop this way. A single sign-on is a confirmation too when the provider says that it asked the person in the last 5 minutes. `GET /api/v1/auth/reauthenticate` says which of the two ways someone has.

## Sessions and tokens

**Access token.** A JWT signed with `JWT_SECRET` (HS256) that lasts `JWT_ACCESS_EXPIRES_IN` (default 15 minutes). The login and refresh responses return it in the JSON body, and the client sends it in the `Authorization: Bearer` header. The web UI keeps it in the browser's `localStorage`. Socket.IO connections pass it in the handshake.

**Every request is checked against the database.** The server looks up the user and the session on each API call. A request fails if the user no longer exists, is disabled, still has to change their password, or if the token's session has been deleted or has expired. Deleting the session therefore stops an access token at once, without waiting for it to expire.

**Refresh token.** A separate JWT in a cookie named `refreshToken` that is `httpOnly`, `SameSite=strict`, limited to the path `/api/v1/auth`, and `Secure` when `NODE_ENV=production`. The browser cannot read it from script, and other sites cannot send it.

**Session record.** Each login and each refresh creates a row in the `sessions` table holding a SHA-256 hash of the refresh token, the user agent and client address of that request, and an expiry `JWT_REFRESH_EXPIRES_IN` later (default 7 days).

**Signing out.** `POST /api/v1/auth/logout` deletes the session of the access token and, when the browser sends a refresh cookie, the session that cookie belongs to, so neither credential works again. It answers success only once they are gone. When the database cannot delete them it answers 503 and the session may still be open; when the session was already gone, for example because a refresh had just replaced it, it answers 401, and the caller signs out with the new token. The console waits for the answer: it says so and stays signed in when the sign-out failed. After a sign-out it drops everything it had loaded and ends the requests still under way, which the server may have carried out all the same, and the browser's other open tabs go to the sign-in page too, each ending the session it held or was just renewing. The same user's sessions in other browsers go on.

**Rotation.** `POST /api/v1/auth/refresh` checks the refresh token's signature, then replaces its session in one transaction, so of two refreshes sent with one token only one gets the session. It checks that the session has not expired and that the user still exists and is enabled, then creates a new session with a new refresh token and a new expiry. When the database fails part way, the old session and its token stay as they were. A refresh token works once. The response carries the user with their current role and permissions, and the web UI replaces the list it was given at sign-in, so a role change reaches an open browser at its next refresh.

**Lifetimes.** `JWT_ACCESS_EXPIRES_IN` (default `15m`) and `JWT_REFRESH_EXPIRES_IN` (default `7d`) set the token lifetimes, and the session row and the refresh cookie follow the refresh token's expiry. Both need a unit (`15m`, `12h`, `7d`), and the server refuses to start when the refresh lifetime is shorter than the access lifetime.

## API keys

A key is its own principal: it holds one set of permissions on every channel or on chosen channel groups, until an end time it must have, and the guards, the audit log and a channel's Access tab treat it like a person. Keys are issued, replaced, enabled, disabled and revoked on the API keys page or through `/api/v1/api-keys` (`api_keys:manage`), and listed with `api_keys:read`. The page shows each key's status, what it holds and where, who issued it, and when it ends and was last used. Disabling a user on the Users page first lists the keys that user issued, which stop with them.

- **The token is shown once.** The answer to `POST /api/v1/api-keys` carries `gf_<keyId>_<secret>`, a 256-bit secret. The server keeps only the secret's SHA-256 and compares it in constant time.
- **Bearer only.** Send it in the `Authorization` header. A request with a key in its query string is refused. Every refusal (unknown key, wrong secret, revoked, ended, disabled, an issuer who no longer covers it, in the URL) is the same 401.
- **Within its issuer.** The issuer must hold every permission the key gets on the key's scope, now and still just before the key ends. Every request with the key checks this again: a key stops working as soon as its issuer is disabled or no longer holds what the key holds. A key never holds a permission over users, roles, keys, the audit log, backups or restores.
- **Daily row ceiling.** A key may read at most `API_KEY_DAILY_ROWS` rows (5000 by default) in a UTC day through message searches, message details, attachments, message exports, comparisons of stored messages, sends and collection record lists. A send to a channel that is not deployed or not started is refused before it is counted. The read that would pass the ceiling is refused with 429 before anything is sent, and the first refusal each day is recorded as `API_KEY_ROW_CEILING_REACHED`. When a key's day first reaches 80% of the ceiling, the Events page gets one `API_KEY_ROW_CEILING_WARNING` at WARN level, naming the key (`apiKeyId`), its count (`used`) and the ceiling (`limit`). That happens once per key per UTC day, and a restart does not repeat it. If the event cannot be written, the key's next read tries again, refused or not. The read never waits for the event or is refused over it. Every read a key makes is recorded with its row count, never deduped, so a restart rebuilds the day's count from the audit log. A key's collection record reads are recorded fail-closed, where a person's are best effort. Event exports, map entries and server log lines are not counted. The count is kept by the server process, so it assumes one server. A key that reads every channel's messages needs a reason, recorded with it.
- **Rate limit.** Each key has its own rate limit, `API_KEY_RATE_LIMIT_MAX` requests a minute (300 in production by default), on top of the per-address limit.
- **Last use.** The key's last-used time and client address are written at most once a minute.
- **Replace.** `POST /api/v1/api-keys/:id/replace` with `mode` gives the key a new secret and makes the caller its issuer, so the caller must hold what the key holds for the rest of its life. `leak` ends the old secret at once; `planned` keeps it working for 7 days (or until the key ends) while the caller switches.
- **When the issuer's access narrows.** A change to the issuer's assignments, or to a role they have or had, that leaves them without what a key holds, now or until the key ends, disables that key in the same change, recorded with the reason. Access that ends by itself, at its end time, stops the key without disabling it: the key works again once that access is given back until the key ends or longer, and is disabled when it is given back for less.
- **When the issuer leaves.** Disabling or deleting a user disables every working key they issued, in the same change, because they know those keys' secrets. Each feed stops until it has a new token. The Users page lists the keys first. A holder of `api_keys:manage` whose access covers a key may take it over instead (`DELETE /api/v1/users/:id?takeOwnership=<key id>,...`): in the same change the key gets a new secret and the taker becomes its issuer, the old secret stops at once, and the new token is shown once. `PUT /api/v1/users/:id` with `enabled: false` takes nothing over: every key is disabled. Enabling the user again does not enable the keys.
- **Bringing a disabled key back.** It stays disabled whatever its issuer gets back. Someone who manages keys and holds what the key holds until it ends can enable it only while its issuer is enabled and holds that again, until the key ends; otherwise enabling is refused (409) with the reason, and they replace it, which makes them its issuer, and then enable it.
- **Not a person.** A key does not sign in with a password, is not listed on the Users page, and its private role is not a role anyone can pick or edit.

Issuing, disabling, enabling and revoking a key are recorded in the audit log, in the same rows a person's access changes use, so a channel's Access tab can rebuild a key's access at a past time.

## Cutting someone off

| Action | How | REST API | Open Socket.IO connections |
|---|---|---|---|
| Disable another user | Users page, or `PUT /api/v1/users/:id` with `enabled: false` (`users:write`) | All of the user's sessions are deleted. The next request fails, and refresh fails. The account's email address cannot be changed until it is enabled again. | Disconnected at the next re-check |
| Reset another user's password | Users page, editing the user, or `POST /api/v1/users/:id/password` (`users:write`) | All of the user's sessions are deleted. The account stays enabled, and the user can sign in with the new password without being made to change it. A [single sign-on](#single-sign-on) link stays too: whoever has the linked ID can still sign in. Disable the account, or remove the link, to stop that. | Disconnected at the next re-check |
| Remove another user's single sign-on link | Users page, editing the user, or `DELETE /api/v1/users/:id/identities/:identityId` (`users:write`) | All of the user's sessions are deleted. The account stays enabled, and its password still works. If it has none, nobody can sign in to it until it gets a password or another link. | Disconnected at the next re-check |
| Delete another user | `DELETE /api/v1/users/:id` (`users:delete`) | Same as disabling: the account is disabled and its sessions deleted. The row stays: nobody can change its id or username or give them to another account, so the audit log still names it. Its email address stays its own: it cannot be changed until the account is enabled again (409), nor given to another account. Its name can be edited. Each change of a name or an email address is recorded with what it was and became. | Disconnected at the next re-check |
| Disable or revoke an API key | `PATCH /api/v1/api-keys/:id/enabled` with `enabled: false`, or `POST /api/v1/api-keys/:id/revoke` with a reason (`api_keys:manage`) | The key's next request fails. A revoked or ended key can never be enabled again. Disabling or deleting a user disables the keys they issued, except any an admin takes over with a new token; taking away what their keys hold disables those keys. | Keys do not use Socket.IO |
| Change the access | Users page, editing the user, or `PUT /api/v1/users/:id/assignments` (`users:write`) | Sessions are kept. The new access applies from the next request. An open web UI shows the new role's pages and buttons at the first request after its access token expires, which refreshes the session (at most `JWT_ACCESS_EXPIRES_IN`, default 15 minutes). Reloading the page does not refresh it sooner. | Leaves any room the new role may not join, at the next re-check |

The server re-checks every open Socket.IO connection against the database every 60 seconds, and again whenever the connection asks to join a room. So a cut-off user can keep receiving live updates for up to a minute.

You cannot disable, demote or delete the last enabled admin who has a password and whose access does not end, and you cannot disable or delete your own account, reset your own password, make or remove a single sign-on link of your own account, or change your own role or access.

None of these actions changes a secret the person knew. Rotate them yourself: database and API passwords in connector settings, data source passwords, values in the configuration map and global map, the SMTP password, and, if the person had access to the server, `JWT_SECRET` and `CONTENT_ENCRYPTION_KEY`. Changing `JWT_SECRET` signs everyone out. Message exports and backups the person downloaded stay with them, and channel scripts and code templates they wrote keep running until someone changes them.

## Roles at a glance

**admin** holds every permission. Only admins manage users, settings, certificates, global scripts, the global and configuration maps, backups and restores, and delete messages, channels or audit events.

**deployer** builds and runs channels: it edits, deploys, starts and stops them, sends test messages, runs Test Connection, reprocesses messages, and manages code templates, alerts, resources, collections and data sources. It reads the server log, metrics and the global and configuration maps. It cannot manage users or settings.

**developer** edits channels, code templates, resources and collections, and reads messages. It cannot deploy, start, stop, enable or disable a channel. Its changes run once someone holding `channels:deploy` deploys the channel; a server restart brings back what was last deployed, not what was saved since (see [Who can run code on the server](#who-can-run-code-on-the-server)).

**viewer** reads channels, messages, code templates, alerts, events, resources, collections and data source settings. Reading messages includes exporting them in bulk and downloading attachments, on every channel.

**channel-viewer**, **channel-developer** and **channel-deployer** are viewer, developer and deployer without the permissions that only an all-channel assignment may hold: the reads that reach every channel's data (collections, both maps, system information) and the system-wide writes (resources, collections, data sources, alerts). They are for assignments scoped to channel groups ([#266](https://github.com/MichaelLeeHobbs/mirthless/issues/266)). Nobody holds them after an upgrade.

Every user had one of the first four roles before roles were stored in the database. The upgrade gave each user an all-channel assignment of that role, so nobody's access changed. A user whose role named none of them held no permissions before, and holds no assignment after.

## Role and permission matrix

| Permission | admin | deployer | developer | viewer | channel-viewer | channel-developer | channel-deployer | Also allows |
|---|---|---|---|---|---|---|---|---|
| `channels:read` | Yes | Yes | Yes | Yes | Yes | Yes | Yes | Reads every channel's scripts and connector settings (secret fields masked) and its saved test cases, and exports channels. Also reads the name and colour of every tag; someone holding it on some groups sees which of their own channels have it, and a count of those only. Validates scripts, previews Mirth imports, generates sample messages, and joins the dashboard and channel live feeds. |
| `channels:write` | Yes | Yes | Yes | No | No | Yes | Yes | Writes code that runs on the server once someone deploys it: the channel's scripts, filters and transformers run at its next deploy. A server restart redeploys what each channel last deployed, never edits saved since. Also runs a script against a sample message on demand from the editor (a test run: in a worker with memory and time limits, one at a time, audited, with no sends, writes or routing), and a message through a whole channel ([channel tests](channel-tests.md): in a process of its own, with the same promises, and with nothing read live), and saves test cases with a channel. With `messages:read` too, runs the channel's stored messages through it the same way ([comparison](channel-tests.md#compare-stored-messages)). Also imports channels (including Mirth XML) and clones them. Importing over an existing channel keeps its enabled flag; a backup restore sets it, and so does an import that brings a deleted channel back. Both keep a stored credential the file masks only while the connector is the same one and still goes to the same place as the same user, and clear it otherwise ([credentials](../ops/api-automation.md#credentials)). That compares settings as saved: a URL, query parameter, `Host` header, Kafka topic, or AMQP exchange, routing key or header holding a `${name}` that a script fills can be sent elsewhere by a file that changes the script, as it can by a save. Creating, editing or deleting a channel group needs it on every channel, and a group an assignment uses cannot be deleted. Adding a channel to a group gives that group's assignments access to it, so it also needs, on that channel and with no end time, every permission those assignments grant (assignments that have ended count too, since renewing one gives that channel; an API key always has an end time, so it can add a channel only to a group whose assignments grant nothing, not counting keys that have ended or are revoked). Remove assignments that have ended and will not be renewed, since they keep people who do not hold their permissions from adding channels; taking a channel out of a group needs only this permission. A new channel (created, cloned or imported, including from Mirth XML) joins a group where its creator holds this permission: the one the request names in `groupId`, else Default for someone who holds it on every channel, else their only such group (someone who holds it in several groups must name one). Importing over an existing channel, or one that was deleted, needs this permission on that channel, and leaves it in the groups it is in. Someone holding it on some groups can save or import a channel that uses a client or server certificate from the store only if a channel in their access already uses that certificate that way; a CA certificate can be any. A backup restore keeps the memberships the backup holds; one that gives access needs `system:restore` with no end time. On the channels it is held on, reads connector settings and revisions with secret fields unmasked (passwords, keys, tokens, credentials in URLs); those reads are recorded in the audit log, best effort (`CHANNEL_SECRETS_READ`). |
| `channels:deploy` | Yes | Yes | No | No | No | No | Yes | Deploying runs the channel's code, and records what was deployed (the channel, its code templates and the global scripts) as what a restart brings back. Undeploying marks it so a restart leaves it undeployed. Also enables and disables channels (`PATCH /api/v1/channels/:id/enabled`, or a channel save that changes `enabled`), since that decides whether a channel comes back at a restart. Also sends test messages into a channel, runs a channel's saved [test cases](channel-tests.md#run-the-saved-cases), runs Test Connection (the server connects to the host in the form; references to the configuration map are filled only for someone who also holds `config_map:read`, or `channels:write` on the channel the test is for), resets statistics and edits channel dependencies. Someone holding it on some groups names the channel a Test Connection is for, and can test with a client or server certificate only if a channel in their access already uses it that way. |
| `channels:delete` | Yes | No | No | No | No | No | No | Deleting hides the channel; its messages are kept, and pruned by its settings if pruning is on (D-389). An import of the channel from an export or a backup brings it back ([how](../ops/api-automation.md#a-channel-that-was-deleted)). |
| `messages:read` | Yes | Yes | Yes | Yes | Yes | Yes | Yes | Bulk message export and attachment download, on every channel. Lists message IDs, status and times across channels (cross-channel search, the Traffic page). |
| `messages:reprocess` | Yes | Yes | No | No | No | No | Yes | Reprocessing and resending send stored message content to destinations again. |
| `messages:delete` | Yes | No | No | No | No | No | No | Bulk delete as well as single messages. A message that is still being processed or sent is refused (409), unless its channel is stopped or undeployed and nothing works on it any more. Recorded as `MESSAGE_DELETED` or `MESSAGES_DELETED`, with the id of each deleted message and which of them were not finished, such as a message that waited on a queue. A deletion that cannot be recorded is not made (D-466). [Which messages](connector-reference.md#every-destination). |
| `code_templates:read` | Yes | Yes | Yes | Yes | Yes | Yes | Yes | Someone holding it on some groups sees only the library links to those groups' channels and to channels where they hold `code_templates:write`, and a count of the rest. The export as files is refused for them while a library has a link that they do not see. |
| `code_templates:write` | Yes | Yes | Yes | No | No | Yes | Yes | Runs code on the server: a template reaches every channel that includes it at that channel's next deploy. A library, and each template in it, can be changed only by someone holding this permission on every channel the library links to, before and after the change; a library linked to every channel, or to none, needs it on all channels. Taking any channel out while leaving some (replacing one counts), or coming from every channel or none to chosen ones, needs it with no end time on every channel the library linked to (an API key always has an end time, so it cannot). Without links, a new library links to the channels in its writer's groups at that moment (channels added to those groups later are not added), or to every channel for someone who holds it on all of them. A link to a channel that does not exist counts as outside every group. Importing code templates, from Mirth or [from files](../ops/channels-in-git.md#code-template-libraries), checks every library in the file before writing any. |
| `code_templates:delete` | Yes | Yes | No | No | No | No | Yes | Deleting a library or a template needs it on every channel the library links to; a library linked to every channel, or to none, needs it on all channels. An import of files needs it too for each library here that a template leaves, whether the template is gone from the files or has moved to another library. |
| `alerts:read` | Yes | Yes | Yes | Yes | Yes | Yes | Yes | Someone holding it on some groups sees an alert's channels in their access, and a count of the rest. |
| `alerts:write` | Yes | Yes | No | No | No | No | No | Alert emails carry the error text of the failure that triggered them to any address the alert names. A webhook goes to any address but a loopback or reserved one, private networks included, and carries the error text only when that is turned on. |
| `alerts:delete` | Yes | Yes | No | No | No | No | No | |
| `users:read` | Yes | No | No | No | No | No | No | Lists every user's email address, role and lock state. Also shows who can access a channel (the channel's Access tab, `GET /api/v1/channels/:id/access`): each person whose assignments cover it, their permissions there and the role and scope that give them, and who reaches every channel through code or shared data. The As of field rebuilds the same answer for a past time from the audit log, back to when the history starts (the upgrade that added it, or the install). |
| `users:write` | Yes | No | No | No | No | No | No | Creates users, changes other users' roles, and makes and removes [single sign-on](#single-sign-on) links, so it is as strong as admin, up to the permissions its holder has: a role can be given only by someone holding every permission in it, and a user can be changed, disabled, deleted, unlocked or given a new password only by someone holding every permission that user holds. Nobody can change their own role. Also sets a user's assignments (`PUT /api/v1/users/:id/assignments`): each gives a role on every channel or on chosen channel groups, optionally until a time and with a reason. Giving a role on groups needs every permission in it on each of those groups; a role holding a permission marked all channels only can be given only on every channel; the Default group cannot be a scope. Giving a single role through the Users page (or `role` on `POST`/`PUT /api/v1/users`) gives it on every channel, so it needs every permission in it on every channel, and it is refused for a user whose access is set per group or until a time. Changing another user needs each of their permissions over the channels they hold it on. Resetting someone's password, or enabling a user, also needs those permissions and this one for as long as that user's own access lasts, because whoever sets a password can sign in with it (an API key always has an end time, so it can do neither for a user with access that does not end before it). Nobody can give access that outlasts their own: an assignment needs the giver's access until it ends, and a single role, which has no end, needs access with no end. An assignment the user already has may be sent again, shortened or narrowed to fewer groups by someone who holds its permissions there now, for however long. |
| `users:delete` | Yes | No | No | No | No | No | No | Deleting disables the account and ends its sessions; the row is kept. |
| `settings:read` | Yes | No | No | No | No | No | No | Also reads certificates (not private keys), extensions, the pruner schedule and statistics, and which deleted channels still have messages and how many. Secret settings are masked. Someone holding it on some groups sees pruner statistics for the channels in their access only. |
| `settings:write` | Yes | No | No | No | No | No | No | Purges audit events older than a chosen number of days (minimum 1). Runs the message pruner now, for all channels or for one channel with any age of 1 day or more, which deletes messages, and changes its schedule. Removes all messages of a deleted channel, undelivered ones too (below). For all channels it also deletes rows that deleted messages left behind ([upgrade](../ops/upgrade.md#deleting-a-message-that-is-still-being-processed-403)). Also uploads certificates and private keys, and manages tags. Sets the [single sign-on](#single-sign-on) provider, which is the server that says who people are: give it only to someone you trust with that. Changing the alert email server, or the CA it is trusted by, clears the password saved for the old one, so it is not sent to the new one. The certificate of that CA cannot be replaced while a password is saved. When somebody else changed a setting since the page read it, the save is refused and your edits stay on screen, with the value stored now beside them; an API client gets the same 409 if it sends the setting's `revision`. |
| `events:read` | Yes | Yes | Yes | Yes | Yes | Yes | Yes | Reads and exports the whole audit log, including every user's sign-ins and client addresses. Searches are recorded in the audit log, best effort; exports fail-closed, with a reason. |
| `resources:read` | Yes | Yes | Yes | Yes | Yes | Yes | Yes | |
| `resources:write` | Yes | Yes | Yes | No | No | No | No | Channel scripts read resources with `getResource`, so an edit changes what they receive. |
| `resources:delete` | Yes | Yes | No | No | No | No | No | |
| `collections:read` | Yes | Yes | Yes | Yes | No | No | No | Reads collection records, which channel scripts write and which can hold PHI. Viewers have it, and reads are recorded in the audit log, best effort. |
| `collections:write` | Yes | Yes | Yes | No | No | No | No | Adds and edits records that running channels read. The answer to an edit holds the record's id and revision, not the record: reading it takes `collections:read`. |
| `collections:delete` | Yes | Yes | No | No | No | No | No | |
| `datasources:read` | Yes | Yes | Yes | Yes | Yes | Yes | Yes | Shows each data source's host, port, database and user name. The password is never returned. |
| `datasources:write` | Yes | Yes | No | No | No | No | No | Channel scripts query data sources with `dbQuery`, using the stored credentials. Changing a data source's database type, host, port, database, user, TLS setting or server public key needs its password typed again. Also runs a data source connection test from the server, which refuses a loopback or reserved address. |
| `datasources:delete` | Yes | Yes | No | No | No | No | No | |
| `global_scripts:read` | Yes | Yes | Yes | No | No | Yes | Yes | |
| `global_scripts:write` | Yes | No | No | No | No | No | No | Runs code on the server: global deploy and undeploy scripts run with every channel, and the global preprocessor and postprocessor run on every message. |
| `global_map:read` | Yes | Yes | Yes | No | No | No | No | Values are returned in full. Scripts can store PHI or credentials there. Reads are recorded in the audit log, best effort. |
| `global_map:write` | Yes | No | No | No | No | No | No | Can clear the whole map, which running scripts read. |
| `config_map:read` | Yes | Yes | Yes | No | No | No | No | Values are returned in full, and the configuration map often holds credentials. Reads are recorded in the audit log, best effort. |
| `config_map:write` | Yes | No | No | No | No | No | No | Channel scripts read these values. |
| `system:info` | Yes | Yes | No | No | No | No | No | Also reads the server log and the live log stream, `/metrics` and `/health/full`. Error text in the log, from scripts and connectors, can hold PHI, and so can what scripts log while an administrator has that written there ([Logging](scripting-api.md#logging)). |
| `system:backup` | Yes | No | No | No | No | No | No | The backup holds every channel's scripts and saved test cases, the global and configuration map values, resources, and every user's name and email address. Secret settings and secret connector fields are masked. |
| `system:restore` | Yes | No | No | No | No | No | No | Overwrites channels, code templates and global scripts from a file, so it runs code at the next deploy. Also restores settings and both maps; the data pruner's schedule is among the settings and is in force at once (D-456). Held only until a time, it restores the channels but not a group membership that gives access, nor a library with a channel taken out of its links, each reported as an error (a refused library keeps its links, and its templates are still restored). |
| `roles:read` | Yes | No | No | No | No | No | No | Lists every role with its permissions and how many users hold it (`GET /api/v1/roles`). |
| `roles:write` | Yes | No | No | No | No | No | No | Creates, edits, clones and deletes roles. A change to a role changes what every holder may do, so it is as strong as admin, up to the permissions the editor holds: a role can only gain a permission its editor holds, with no end time if the role is assigned to anyone. The admin role cannot be changed or deleted, and a role still assigned cannot be deleted. When somebody else changed the role since the page read it, the save is refused and your edits stay on screen; an API client gets the same 409 if it sends the role's `revision`. |
| `api_keys:read` | Yes | No | No | No | No | No | No | Lists API keys (`GET /api/v1/api-keys`): name, issuer, permissions, scope, end time, status and last use. Never a key's secret. |
| `api_keys:manage` | Yes | No | No | No | No | No | No | Issues, enables, disables and revokes API keys. A key holds at most what its issuer holds, on the issuer's scope, checked at issue for the key's whole life and again on every request; enabling a key needs the same of the person enabling it. A key can never hold a permission from this group (users, roles, keys, the audit log, backup and restore). |
| `audit:read` | Yes | No | No | No | No | No | No | Reads the protected audit log (`GET /api/v1/audit`): sign-ins and failed sign-ins with client addresses, refused requests and purges, and what users' names and email addresses were. |

## Who can run code on the server

Code reaches the server through channel scripts (deploy, undeploy, preprocessor, postprocessor), filters, transformers, JavaScript connectors, code templates, which are compiled into every channel that includes them, and global scripts, which are compiled into every channel.

- **admin** can write all of it, deploy it, and restore it from a backup.
- **deployer** can write channel scripts and code templates (`channels:write`, `code_templates:write`) and deploy them (`channels:deploy`). It cannot write global scripts.
- **developer** can write channel scripts and code templates but cannot deploy, enable or disable a channel. Its code runs the next time someone holding `channels:deploy` deploys an affected channel. A server restart does not run it: each channel comes back as it was last deployed, with the code templates and global scripts it was deployed with (D-328).
- A code template or global script change reaches a running channel only when that channel is deployed again.
- **viewer** cannot write code.

Scripts run in a `node:vm` sandbox. [SECURITY.md](../../SECURITY.md) says this sandbox is not a hard security boundary against hostile script authors. Treat admin, deployer and developer as able to read everything the engine handles: every message, the maps, collections, and the credentials channels and data sources use.

## Where PHI and secrets can leave

| Path | Permission | Roles | Audited? |
|---|---|---|---|
| Message search and message detail | `messages:read` | All four | Yes, fail-closed in the audit log: `MESSAGE_SEARCHED`, `MESSAGE_CONTENT_VIEWED` |
| Message export (`GET /api/v1/channels/:id/messages/export`) | `messages:read` | All four | Yes, fail-closed in the audit log, with every exported id: `MESSAGES_EXPORTED` |
| Comparison of stored messages (`POST /api/v1/channels/:id/replay`), which shows what the channel makes of them | `channels:write` with `messages:read` on that channel | admin, deployer, developer | Yes, fail-closed in the audit log, with every id: `MESSAGES_REPLAYED` |
| Attachment download | `messages:read` | All four | Yes, fail-closed in the audit log: `ATTACHMENT_DOWNLOADED`. Listing a message's attachments is not. |
| Cross-channel message search (Traffic, `GET /api/v1/messages`) | `messages:read` | All four | Yes, fail-closed in the audit log: `MESSAGES_SEARCHED_ALL_CHANNELS` |
| Reprocess and resend to destinations | `messages:reprocess` | admin, deployer | Yes: `MESSAGE_REPROCESSED`, `MESSAGE_RESEND_QUEUED`. A resend that cannot be recorded is not made (D-466) |
| Reprocess many messages as a job: look at what it would do, start it, follow it, cancel it ([Reprocessing](reprocessing.md)) | `messages:reprocess` and `messages:read` | admin, deployer | Yes: the look, and a start that is refused, as `MESSAGE_SEARCHED` with the purpose `REPROCESS`, the start as `MESSAGES_REPROCESS_STARTED` with the filter. The events have the start, each message and the end. A job that cannot be recorded is not started (D-680) |
| Collection records | `collections:read` | All four | Best effort: `COLLECTION_RECORDS_READ` |
| Global map and configuration map values | `global_map:read`, `config_map:read` | admin, deployer, developer | Best effort: `GLOBAL_MAP_READ`, `CONFIG_MAP_READ`, also for a comparison of stored messages, whose scripts get them |
| Configuration map values in a Test Connection, to the server the settings name and in its answer | `channels:deploy`, with `config_map:read` or `channels:write` on the channel | admin, deployer, channel-deployer | Best effort, with the entries' names: `CONFIG_MAP_READ` |
| Audit event export (`GET /api/v1/events/export`) | `events:read` | All four | Yes, fail-closed in the audit log with its reason: `EVENTS_EXPORTED` |
| Channel export, as JSON or as files (scripts, connector settings with secret fields masked, and test cases as they are) | `channels:read` | All four | Yes: `CHANNEL_EXPORTED` |
| Connector credentials (channel and revision reads with secrets unmasked) | `channels:write` on that channel | admin, deployer, developer | Best effort: `CHANNEL_SECRETS_READ` |
| Server log and live log stream | `system:info` | admin, deployer | The log page, best effort: `SERVER_LOG_READ`. The live stream is not |
| Server backup | `system:backup` | admin | Yes, fail-closed in the audit log, with its reason and the SHA-256 of the file as the Backup page saves it, less its `exportInfo` header: `SERVER_BACKUP_EXPORTED` |
| Alert emails and webhooks | `alerts:write` to set where they go | admin, deployer | The alert change is (`ALERT_UPDATED`); each email is recorded best effort with its recipients and each webhook with its host, never the text, once it was sent or given up (`ALERT_SENT`) |
| Channel destinations, and scripts using `httpFetch`, `dbQuery`, `routeMessage` or collections | `channels:write` to write, `channels:deploy` to run | admin, deployer; developer writes | Channel changes and deploys are (`CHANNEL_UPDATED`, `CHANNEL_DEPLOYED`); what a running channel sends is not |

`httpFetch` refuses private and reserved addresses unless the host is listed in `SCRIPT_HTTP_ALLOWED_HOSTS`. Public addresses are always allowed.

File sources and File destinations reach only directories under `FILE_CONNECTOR_ROOTS`, never the server's install, working directory, `/proc`, `/sys` or `/dev`, so a deployer cannot read the server's `.env` or overwrite its code through a channel ([FILE security](connector-reference.md#file-security)). DICOM Listeners store and move files, and DICOM Senders send them, under the same roots ([DICOM security](connector-reference.md#dicom-security)).

## What scope promises

An assignment gives a role on every channel or on chosen channel groups ([#266](https://github.com/MichaelLeeHobbs/mirthless/issues/266)). On the Users page, editing a user lists their access: each row is a role, its scope (All channels, or Chosen groups), an optional end time and a reason, and Save sends the whole list. A new user gets one role on every channel; edit them afterwards to give access on groups. Roles holding a permission marked all channels only cannot be given on groups, and the Default group is never offered as a scope. On the dashboard, a group that someone's access is scoped to carries a Gives access chip: adding a channel to it gives those people access to the channel. Someone who can change channels in several groups, but not on every channel, chooses the group a new, cloned or imported channel joins. A code template library's Channels field links it to every channel or to chosen ones; links to channels outside your access show as a count. The account menu's My access lists what you may do and where. When your access changes while you work, a page that finds a channel missing asks the server again, and if your access changed every page says so. An hour before temporary access ends, a banner says when. This is what a scope means; the role editor, the assignment picker and the API key form say the same:

> Scope limits what a person or key can see and change through GalvaniGraph's screens and API. Message reads, searches and exports, and the reads listed under "What is recorded", are recorded in an audit log that the product can't change or delete; each entry there says whether the read is refused when it can't be recorded or recorded on a best-effort basis. Reads under "What is not audited" aren't. Scope is not a boundary for code: anyone who can change or deploy channel code, code templates or global scripts, or restore a backup, can reach every channel's messages and credentials through that code, and that reach is not recorded. A database owner can still alter the audit log.

The audit log is the `audit_log` table. The server's database role may only add rows to it and read them, and triggers refuse changes and deletions even from the table's owner. Only the owner can drop a month of it. The owner function for that, `drop_expired_audit_partitions`, drops no month younger than the retention setting (at least six years), but an owner can still drop a partition by hand. The [audit log runbook](../ops/audit-log.md) covers retention and the partitions. Only `audit:read`, held by admin, reads it; the Events page shows it under Access records. It holds sign-ins, sign-outs, failed sign-ins and refused changes of one's own password, refused requests, event purges, message searches, detail views, exports, comparisons of stored messages and attachment downloads, messages sent from the UI, test runs of scripts and channels, backup downloads, the best-effort reads in the table above, changes to who has access, and changes to a user's name or email address (`USER_DETAILS_CHANGED`, with what it was and became; recorded with the change, or neither happens), and who accepted a script that was [converted from Mirth](mirth-scripts.md) (`MIRTH_DRAFT_ACCEPTED`, in the same way).

**What is recorded.** A message search (in one channel or across channels), a message's detail, a message export, a comparison of stored messages and an attachment download are recorded before anything is sent. When the record cannot be written within 2 seconds the request is refused with 503 `AUDIT_UNAVAILABLE` and nothing is sent. A search records the search term as typed, the filters, the total and every message id it returned; an export records every exported id, and a comparison every id it read. The same caller repeating the same search page or detail view within 15 minutes is not recorded again, except that a repeated page that lists a message not recorded yet is recorded again at once, naming only the new ids, so every message a caller was shown is in the log. Exports, comparisons and attachment downloads are recorded every time. A message sent from the UI, a test run of a script or a channel that returns a result and a backup download are recorded the same way, fail-closed.

**Exports and backups need a reason.** A message export, an event export and a backup download each ask why they are being taken; the reason is required (3 to 500 characters, one line), is recorded with the export, and is written into the file. Every exported file starts with a header naming the server, who exported it, when, the audit record and the reason: `# ` comment lines at the top of a CSV, an `export` object beside the rows in JSON, and an `exportInfo` object at the top of a backup. A file of messages or events also says how many matched and how many of them it holds. When the audit log cannot record an export, the server answers 503 `AUDIT_UNAVAILABLE`, nothing is downloaded, and the page says to ask an administrator; there is no way around it. Other changes to channels, users, settings and the like are still events in the `events` table.

## What is not audited

These write no audit event:

- The live log stream.
- Viewing one event, and the audit log itself (`GET /api/v1/audit`).
- Socket.IO live feeds: the dashboard and channel feeds carry IDs, states and counts; the log feed carries log entries.
- Reading channels, code templates, resources, data sources and settings. Channel export is audited.
- Listing a message's attachments. Downloads are audited.
- Test Connection, apart from the configuration map entries it fills, and the data source connection test. Sending a test message into a channel is recorded fail-closed before it is sent (`MESSAGE_SENT`), so a refusal means nothing was sent (a send to a channel that is not deployed or not started is refused first and not recorded, whoever sends it), as is a test run that returns a result, of a script (`SCRIPT_TEST_RUN`) or a channel (`CHANNEL_TEST_RUN`). Saving or deleting a test case is recorded with the change.
- Resetting channel statistics and unlocking an account.
- Token refreshes.

**Refused requests.** A request the API refuses for its credential or its permission writes an `ACCESS_DENIED` row to the audit log (outcome FAILURE). It records the method, the route template (`/api/v1/channels/:id`, never the URL or query string), the reason, the status, the user when known, the client address and the request id; never the body or the token. The reasons are `no_credentials`, `bad_token`, `user_not_found`, `session_revoked` and `recent_check_required` (401), and `account_disabled`, `password_change_required` and `no_permission` (403). A refusal of the credential happens before the request is routed, so it carries no route. The first refusal for a user (or an anonymous caller), method, route and reason writes an event, and further ones in the next minute are counted rather than written: when the minute ends, one more event carries their number in `repeatsSinceLast`. The route's mount path is recorded in lower case, so changing the case of a URL does not open a new minute.

**When the credential cannot be read.** When the server cannot read the user, session or API key behind a request (the database is down or too slow), the request is not let through and is answered 503 `UNAVAILABLE`, not 401. The same holds when it cannot read whether the person confirmed who they are. It is not a refusal, so it writes no `ACCESS_DENIED` row; the server log has an error line with the cause. A token refresh that cannot read the session answers 503 too and keeps the refresh cookie, and a socket that cannot sign in is refused as unavailable. The web keeps the person signed in through these and tries again; only a refused refresh signs them out, and a 5xx, a 429 or no answer is not a refusal.

Sign-ins, sign-outs, failed sign-ins, refused changes of one's own password, confirmations of who someone is, refused requests and the best-effort reads above are written to the audit log in the background, as are the events in the `events` table. If a write fails, the server logs a warning, counts it (System Info shows the count since the server started) and the record is lost; the action itself still succeeds. The events of a deleted and of a resent message are the exception: each is written with its change, and neither is made without the other (D-466).

An admin (`settings:write`) can purge events from the `events` table older than any number of days down to 1 (`DELETE /api/v1/events?olderThanDays=N`). The purge is first recorded in the audit log as `EVENTS_PURGED`, and refused with 503 `AUDIT_UNAVAILABLE` when that record cannot be written. A purge never touches the audit log, and the message pruner does not delete events.

An admin (`settings:write`) can remove all messages of a deleted channel at once, for a reason and after typing its name: **Deleted channels** on the Data pruner page, or `POST /api/v1/admin/prune/deleted-channels/:channelId` with a `reason`. Their connectors, content, attachments and custom metadata go with them, and so do rows that earlier deletes left behind; undelivered messages too, whose number the page and the record name. It is refused for a channel that is not deleted or still works on a message, and when a backup, a long read or a manual vacuum holds its tables for more than 5 seconds (an autovacuum gives way to it). The removal and its record (`MESSAGES_PURGED`, with the numbers and the reason) are one transaction, so neither is there without the other; when the record cannot be written the answer is 503 `AUDIT_UNAVAILABLE`. Not removed: the channel's settings and revisions (a template can hold a sample message), its statistics, audit records (the text someone searched for), what its scripts put into collections and maps, messages passed on to other channels, files on disk other than DICOM images, the server log and log files, rows of the `events` table (a connector's error text among them), alert emails already sent, and backups.

**DICOM images.** When messages of a channel with a DICOM source are deleted, pruned or purged, the images that it stored for them go some minutes later, or stay with `postAction` `NONE`: see [When the messages of an image are deleted](connector-reference.md#when-the-messages-of-an-image-are-deleted). The `events` table gets a `DICOM_IMAGES_REMOVED` row with the number of images and the ids of the messages, never the name of an image or a UID; one about a failure can name the storage folder. The deletion itself is recorded as for any message.

Every role, viewer included, holds `events:read` and can read and export the `events` table. Only `audit:read` reads the audit log.

## Endpoints any signed-in user, or anyone, can call

These have no permission check.

Anyone, without signing in:

| Endpoint | Purpose |
|---|---|
| `GET /health` | Overall status only (`ok` or `degraded`), for load balancers; 503 only while the database is unreachable |
| `GET /health/live` | Liveness: the process answers |
| `GET /health/ready` | Readiness: whether the database is reachable, and the names of any startup steps that failed (no error text) |
| `GET /api/v1/health` | Returns `ok` |
| `GET /metrics` | Prometheus metrics, only when `METRICS_PUBLIC=true`. Otherwise it needs `system:info`. |
| `GET /api-docs`, `GET /api-docs/spec.json` | Swagger UI and the OpenAPI description, served when `API_DOCS_ENABLED=true`, or by default when `NODE_ENV` is not `production` |
| `POST /api/v1/auth/login` | Sign in (rate limited, see [Signing in](#signing-in)) |
| `POST /api/v1/auth/refresh` | Exchange the refresh cookie for new tokens |
| `GET /api/v1/auth/methods` | Whether [single sign-on](#single-sign-on) is on, and the text of its button |
| `POST /api/v1/auth/oidc/start` | Start a single sign-on (rate limited) |
| `GET /api/v1/auth/oidc/callback` | Where the provider sends the browser back (rate limited) |
| `GET /api/v1/auth/oidc/identity` | The person's own ID at the provider, after a single sign-on that no account is linked to: only for the browser it happened in, for 10 minutes |

Any signed-in user:

| Endpoint | Purpose |
|---|---|
| `POST /api/v1/auth/logout` | End the current session (an API key has none and gets 403) |
| `POST /api/v1/auth/reauthenticate` | Give your password again, see [Confirming who you are](#confirming-who-you-are) (an API key gets 403) |
| `GET /api/v1/auth/reauthenticate` | Which ways you have to do that |
| `POST /api/v1/auth/oidc/check` | Do it at the provider of [single sign-on](#single-sign-on) (rate limited; an API key gets 403) |
| `POST /api/v1/users/me/password` | Change your own password (needs the current one) |
| `GET`, `PUT`, `DELETE` under `/api/v1/users/me/preferences` | Read and change your own UI preferences |
| Socket.IO connection | Receives channel state changes (channel ID and state). Joining the dashboard, channel or log feed needs a permission. |

## Per-endpoint permissions

The Swagger UI at `/api-docs` describes part of the API and does not name the permission each endpoint needs, so the `requirePermission` call on each route in `packages/server/src/routes/` is the authority.
