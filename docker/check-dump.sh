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
  echo "The check could not be run$1. This says nothing about $name" >&2
  if [ "$name" != "$file" ]; then
    mv "$file" "$name.unchecked" || exit 2
    echo "It is kept, unchecked. To check it: sh $0 \"$name.unchecked\"" >&2
    echo 'If that exits 0, take ".unchecked" off its name.' >&2
  fi
  exit 2
}

# Docker's client can wait for an answer that never comes (#914). In the background with a wait, because sh runs a trap only
# after a command in the foreground has ended, and Ctrl-C does not reach what timeout starts.
run_docker() {
  timeout -k 10 "$limit" docker run --name "$container" --rm -i --init --network none "$image" sh -c "$in_container" sh "$@" < "$file" > "$out" &
  client=$!
  said=0
  wait "$client" || said=$?
  client=
  return "$said"
}

# --rm does not remove a container that never started, nor end one whose client was killed.
remove_container() {
  timeout -k 10 60 docker rm -f "$container" > /dev/null 2>&1 || true
  container=
}

clean_up() {
  [ -z "$client" ] || kill "$client" || true
  [ -z "$container" ] || remove_container
  rm -f "$out"
}

# Sets $answer. Fails only if pg_restore itself refused the dump.
ask_pg_restore() {
  for pause in 10 10 0; do
    tries=$((tries + 1))
    container="galvanigraph-check-dump-$$-$tries"
    if run_docker "$@"; then
      answer=$(cat "$out")
      case "$answer" in
        *"${newline}pg_restore exited 0") container=; return 0 ;;
        *"${newline}pg_restore exited 1") container=; return 1 ;;
      esac
    fi
    remove_container
    sleep "$pause"
  done
  could_not_check ", each time it was tried: Docker failed, or had not ended after $limit seconds"
}

not_ok() {
  echo "$name: NOT OK, $1" >&2
  exit 1
}

if [ ! -f "$file" ] || [ ! -r "$file" ]; then
  echo "$file: cannot be read" >&2
  exit 1
fi
[ -s "$file" ] || not_ok 'pg_restore could not read it'
command -v timeout > /dev/null || could_not_check ': there is no timeout command (GNU coreutils) on the PATH'

# In seconds: 10 minutes, in which Docker may have to fetch the image, and a second more for each megabyte of the dump.
limit=$((600 + $(wc -c < "$file") / 1000000))
tries=0
client=
container=
out=$(mktemp) || could_not_check ': no temporary file could be made'
trap clean_up EXIT
trap 'exit 1' HUP INT TERM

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
