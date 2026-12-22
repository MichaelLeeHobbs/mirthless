#!/bin/sh
# Usage: sh docker/check-dump.sh <file> [<name>]
# Reads a GalvaniGraph database dump (pg_dump -F c) back without restoring it. Exits 0 with "dump OK" if it can be read,
# 1 if it cannot, and 2 if the check could not be run.
# With <name>, <file> becomes <name> if it can be read, and <name>.unchecked if the check could not be run.

set -eu
file=${1:?usage: check-dump.sh <file> [<name>]}
name=${2:-$file}
# The production database's image (docker-compose.prod.yml), in a container of its own, not the database's.
image=postgres:17-alpine
newline='
'

# Prints what pg_restore prints, and then what it exited with. Docker's client exits 1 for errors of its own too (#694),
# so only that last line is pg_restore's word on the dump. The rest of the dump is read as well: a container that ends
# before the client has sent all of it can reset the client's connection.
in_container='pg_restore "$@"; said=$?; cat > /dev/null; printf "\npg_restore exited %s\n" "$said"'

could_not_check() {
  echo "The check could not be run, after 3 tries. This says nothing about $name" >&2
  if [ "$name" != "$file" ]; then
    mv "$file" "$name.unchecked" || exit 1
    echo "The dump is kept as $name.unchecked. Check it with: sh $0 $name.unchecked" >&2
    echo 'If that says "dump OK", take ".unchecked" off its name.' >&2
  fi
  exit 2
}

# Sets $answer. Fails only if pg_restore itself refused the dump.
ask_pg_restore() {
  for pause in 10 10 0; do
    if answer=$(docker run --rm -i --init --network none "$image" sh -c "$in_container" sh "$@" < "$file"); then
      case "$answer" in
        *"${newline}pg_restore exited 0") return 0 ;;
        *"${newline}pg_restore exited 1") return 1 ;;
      esac
    fi
    sleep "$pause"
  done
  could_not_check
}

not_ok() {
  echo "$name: NOT OK, $1" >&2
  exit 1
}

if [ ! -f "$file" ] || [ ! -r "$file" ]; then
  echo "$file: cannot be read" >&2
  exit 1
fi

# Reads all the data.
ask_pg_restore -f /dev/null || not_ok 'pg_restore could not read it'

# pg_restore takes a damaged header for an empty archive and exits 0 (#361), so the tables must be there too.
ask_pg_restore --list || not_ok 'pg_restore could not list it'
case "$answer" in
  *' TABLE DATA public channels '*) ;;
  *) not_ok 'it does not hold the channels table' ;;
esac
[ "$name" = "$file" ] || mv "$file" "$name"
echo "dump OK: $name"
