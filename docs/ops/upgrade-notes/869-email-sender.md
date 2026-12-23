# An email needs a sender that can be read

An email whose sender holds no address went out as `MAIL FROM:<>`, which mail servers take for a bounce, and counted as sent. It is no longer sent (D-597):

- **Alert email:** set the From address under Settings, Email. Alert emails fail while it is empty or is not one address, and the log names the setting.
- **SMTP destinations:** a send whose `from` is not exactly one address, after its `${...}` values are filled, is an ERROR that is not retried. So is one with nothing before or after the `@`, as an empty value leaves it, and such a recipient counts as refused.
