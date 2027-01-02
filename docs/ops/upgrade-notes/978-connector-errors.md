# Errors of File, SFTP, SMTP and JavaScript connectors (D-707, #978)

- **File and SFTP destinations with `appendMode`:** a message whose append is cut off ends in ERROR and is no longer retried by its queue, because each retry added the whole message behind the part. The error names the file. Take the part out and reprocess the message.
- **JavaScript sources:** a poll that returns an item without a message (`null`, `true`, `false`, or an object without data, in an array), or a message that cannot be recorded, now raises the `SOURCE_CONNECTOR` alert, as do messages lost at a stop or an undeploy. A script that leaves such items in its array on purpose, as `[condition && text]` does, should return empty text there or filter them out.
- **SMTP destinations:** when the server refuses some recipients and then the email, the error says how many it refused and the response names them. It has the server's code, and the server's text is in the response.
