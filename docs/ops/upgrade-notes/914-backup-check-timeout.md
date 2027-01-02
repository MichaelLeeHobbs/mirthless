# The check of a backup needs the `timeout` command (D-703, #914)

`docker/check-dump.sh`, which `backup.sh` and `repair-dump.sh` run, now gives Docker a time limit: 10 minutes and a second more for each megabyte of the dump, for each of its two readings. It uses the `timeout` command for that.

- **Linux:** nothing to do. Every distribution has it.
- **macOS:** install GNU coreutils (`brew install coreutils`). Cron looks for commands only in `/usr/bin` and `/bin`, so give the cron job a `PATH` that names Homebrew's folder too: a line `PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin` above it.

Without it each backup is kept as `.unchecked`, and the script says why and exits 2. Run `backup.sh` once after the upgrade, as the cron job does.

If Docker does not answer within the limit, three times in a row, the backup ends in the same way. Until now it waited without an end.
