# Single sign-on (#148)

- **Nothing changes until you set it up**, on the Settings page: [Single sign-on](../../user/access-control.md#single-sign-on). It needs `CONTENT_ENCRYPTION_KEY`, and in production an `https://` address in `FRONTEND_URL`.
- **A backup carries neither its settings nor the links of accounts**, so set both up again after a restore into a new database. A database dump has them.
- **`GET /api/v1/auth/methods`** answers without a sign-in whether single sign-on is on, and the text of its button.
- **`POST /api/v1/users` takes `link` instead of `password`** for someone who signs in with single sign-on only, and each user in an answer has `hasPassword`. An administrator without a password does not count as the last one, who cannot be disabled, deleted or demoted.
- **Migration 0043** adds two tables.
