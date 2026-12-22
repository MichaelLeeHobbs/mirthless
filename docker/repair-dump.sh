#!/bin/sh
# Usage: sh docker/repair-dump.sh <file>
# For a dump taken with `docker exec -t` (#361): writes <file>.repaired, without the carriage return the TTY put
# before each newline byte. Never changes <file>, refuses a dump that is not damaged this way, and never overwrites.
# If the result could not be checked, it is kept as <file>.repaired.unchecked, and this exits 2.

set -eu
file=${1:?usage: repair-dump.sh <file>}
out="$file.repaired"

if [ ! -f "$file" ] || [ ! -r "$file" ]; then
  echo "$file: cannot be read" >&2
  exit 1
fi
for result in "$out" "$out.unchecked"; do
  if [ -e "$result" ]; then
    echo "$result: already exists" >&2
    exit 1
  fi
done

umask 077
trap 'rm -f "$out.partial"' EXIT
trap 'exit 1' HUP INT TERM

perl -ne 'die "not taken with -t, leave it as it is\n" unless s/\r\n\z/\n/ || !/\n\z/; print' "$file" > "$out.partial"
sh "$(dirname "$0")/check-dump.sh" "$out.partial" "$out"
# A check-dump.sh from before #694 exits 0 without renaming.
[ -f "$out" ] || { echo "$out was not kept: check-dump.sh is of an older version" >&2; exit 1; }
