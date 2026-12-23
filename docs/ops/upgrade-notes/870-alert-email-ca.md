# Alert email can trust a private CA

**Trust CA** in the Email section of the Settings page picks a CA from the certificate store for the mail server of alert email (D-598). A CA you gave to the whole server with `NODE_EXTRA_CA_CERTS` still works while the setting is empty.

- The setting appears once the seed has run. With `SEED_ON_START=false`, add it with `PUT /api/v1/settings/smtp.ca_cert_id`.
- Changing it clears the saved password, so type it again in the same save. A script that sets the settings one at a time must set `smtp.host` and `smtp.ca_cert_id` before `smtp.auth_pass`.
- To renew that CA, store the new one as a certificate of its own and pick it. Replacing the text of the one in use is refused while a password is saved.
