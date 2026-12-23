# Changes of access ask who you are (#140)

- **API clients:** a change that gives someone access answers 401 `REAUTH_REQUIRED` when the session's person last gave their password, or confirmed at the single sign-on provider, more than 5 minutes ago (D-631, D-634). Send `POST /api/v1/auth/reauthenticate` with the password, then the request again. Do not renew the token for this 401. [The access page](../../user/access-control.md#confirming-who-you-are) lists the changes.
- **Unlocking your own account** is refused with 400 `SELF_ACTION`. Another administrator can do it, or the lock ends after 15 minutes.
- **Migration 0040** adds a column to `sessions`. People stay signed in.
