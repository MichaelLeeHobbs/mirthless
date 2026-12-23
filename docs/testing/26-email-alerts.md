# 26 — Email Alerts

## Prerequisites
- Logged in as admin
- At least one channel deployed with an alert configured (EMAIL action)
- SMTP settings configured via Settings page (Email section)

## SMTP Settings Configuration

| # | Scenario | Steps | Expected | Pass? |
|---|---|---|---|---|
| 1 | Email section visible in Settings | Navigate to Settings page | An Email section after General, with SMTP server, Port, Use TLS, Require STARTTLS, Trust CA, From address, Username and Password | |
| 2 | SMTP host setting editable | Enter a host name as the SMTP server | Field accepts text input, and a bar with Save changes appears | |
| 3 | SMTP port setting editable | Enter port number (e.g. 587) | Field accepts numeric input | |
| 4 | SMTP secure toggle works | Toggle Use TLS | Switch goes on and off | |
| 5 | SMTP from address editable | Enter sender email address | Field accepts text input | |
| 6 | SMTP auth_user editable | Enter authentication username | Field accepts text input | |
| 7 | SMTP auth_pass masked | Type into Password | Dots, not plain text, until the eye button is used. A stored password is never shown: the field is empty and says "Saved. Type to replace." | |
| 7a | A mail server with a private CA | Store its CA under Certificates, pick it as Trust CA, type the password again, save, trigger an alert | The Password field says that it is cleared as soon as Trust CA changes. The email arrives | |
| 7b | The CA is deleted | Delete that certificate, trigger an alert | No email sent. The warnings name "The CA certificate in the email settings (smtp.ca_cert_id)" | |
| 8 | Save SMTP settings | Configure all fields, click Save changes | Success message, settings persisted | |

## Email Service

| # | Scenario | Steps | Expected | Pass? |
|---|---|---|---|---|
| 9 | Email sent on alert trigger | Configure SMTP + alert with EMAIL action, trigger channel error | Email received at configured recipient(s) | |
| 10 | Multiple recipients | Set alert EMAIL action with multiple recipients | All recipients receive the email | |
| 11 | Email not sent when SMTP host empty | Leave smtp.host blank, trigger alert | No email sent. A warning that names "SMTP host is not configured" for each of the first three tries, and after the fourth (about 6 minutes) an error and the mark **Not delivered** on the alert | |
| 11a | Email not sent without a From address | Leave smtp.from blank, trigger alert | No email sent. The warnings name "The From address in the email settings (smtp.from) must be one email address" | |
| 12 | Alert template substitution | Configure alert body with ${channelId}, ${errorMessage} | Email body contains actual channel ID and error message | |
