# Channel scripts run in processes of their own (#348)

- **Memory:** scripts run in child processes of the server, each about 50 MB and up to the memory limit for scripts more. A container of 512 MB is too small now: give it 1 GB or more ([sizing](../resource-and-observability.md#resource-sizing-starting-points)).
- **A limit on memory:** a script that uses more than a quarter of the server's memory, at least 256 and at most 1,024 MB, is ended and its message is an ERROR. Set `SCRIPT_MEMORY_LIMIT_MB` before you upgrade if a channel needs more.
- **Limits on size:** a script may leave 134 million characters in its message, its maps and what it returns together, and wait for 10,000 calls at once.
- **Process limits:** a container or service with a limit on processes needs room for up to 18 more, each with its threads.
