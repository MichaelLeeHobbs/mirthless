# A message that the partner refuses is not queued

A TCP/MLLP destination with a queue sent a message again after a negative acknowledgement (AE, AR, CE or CR) or one that named another control ID. Such a message is now an ERROR at once, and the next one goes out (D-706). A missing, late or unreadable answer is queued as before.

- Have an alert on the errors of such a destination: nothing sends a refused message again by itself.
- If the partner refuses messages when it is only busy, turn on **Retry Refusals** on the destination, and set a retry count.
- A refused message that waits on a queue during the upgrade is sent once more, and ends in ERROR if it is refused again.

See [Refusals and other acknowledgements](../../user/connector-reference.md#refusals-and-other-acknowledgements).
