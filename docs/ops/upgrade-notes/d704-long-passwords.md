# Passwords of 72 bytes or more from before D-417 have to be set again

A password of 72 bytes or more (72 characters, fewer with accents or symbols outside ASCII) that was set before [every character of a password counted](../upgrade.md#every-failed-sign-in-gets-the-same-answer-and-long-passwords-count-in-full-d-417) no longer signs in. The person gets the usual answer, that the username or password is wrong or the account is locked or disabled. Shorter passwords are not affected, nor are long ones set since.

- **Someone this happens to** asks an administrator, who resets the password on the Users page. The new one can be the same as the old one.
- **If it is the only administrator**, use [the command on the server](../../user/access-control.md#when-no-administrator-can-sign-in).
- **Before the upgrade**, make sure that one administrator has a shorter password. The server cannot tell who has a long one.

Migration 0049 adds a sequence and a column of `users`, for [single sign-on](../../user/access-control.md#single-sign-on): whatever ends all sessions of a user now ends a single sign-on of theirs that is under way. One that is under way during the upgrade itself is refused, and the person starts it again.
