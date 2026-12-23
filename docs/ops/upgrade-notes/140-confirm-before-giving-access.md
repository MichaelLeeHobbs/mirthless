# Changes of access ask who you are (#140)

- **API clients:** a change that gives someone access answers 401 `REAUTH_REQUIRED` when the session's person last gave their password more than 5 minutes ago (D-631). Send `POST /api/v1/auth/reauthenticate` with the password, then the request again. Do not renew the token for this 401. [The access page](../../user/access-control.md#confirming-who-you-are) lists the changes.
- **API keys** can no longer put a channel in a group through which someone gets permissions on it (403). A signed-in person can.
- **Migration 0038** adds a column to `sessions`. People stay signed in.
