#!/usr/bin/env bash
# CI check for prepare mode (CYRUS_PREPARE_ONLY=1).
# Usage: prepare-check.sh <container> <expected-commit> [timeout-seconds]
#
# Waits until the container prints "PREPARED <commit>", then checks that no
# cyrus process runs, that config.json was not created, and that the container
# stops at once on SIGTERM.

set -euo pipefail

c=$1
want=$2
limit=${3:-2700}

fail() {
	echo "FAIL: $*"
	docker logs --tail 80 "$c" 2>&1 || true
	exit 1
}

echo "waiting for PREPARED in $c (up to ${limit}s)"
start=$SECONDS
line=""
while [ $((SECONDS - start)) -lt "$limit" ]; do
	line=$(docker logs "$c" 2>&1 | grep -E '^PREPARED ' | tail -1 || true)
	[ -n "$line" ] && break
	[ "$(docker inspect -f '{{.State.Running}}' "$c")" = true ] || fail "container stopped before PREPARED"
	sleep 10
done
[ -n "$line" ] || fail "no PREPARED line after ${limit}s"
echo "$line after $((SECONDS - start))s"
[ "$line" = "PREPARED $want" ] || fail "expected 'PREPARED $want'"

echo "--- processes in the container"
# shellcheck disable=SC2016 # expanded inside the container
procs=$(docker exec "$c" sh -c 'for p in /proc/[0-9]*; do [ -r "$p/cmdline" ] && tr "\0" " " <"$p/cmdline" && echo; done')
echo "$procs"
if grep -E 'apps/cli/dist/src/app\.js|/bin/cyrus( |$)|(^|/| )cyrus( |$)|(^|/)tini ' <<<"$procs"; then
	fail "a cyrus process runs in prepare mode"
fi
echo "ok: no cyrus process"

docker exec "$c" test ! -e /data/home/.cyrus/config.json || fail "config.json was created in prepare mode"
echo "ok: no config.json"

docker exec "$c" test -x /data/home/bin/cyrus || fail "bin/cyrus is missing"
built=$(docker exec "$c" cat /data/home/cyrus-src/.built_sha)
[ "${built%% *}" = "$want" ] || fail "cyrus-src is not built at $want"
echo "ok: cyrus-src built at $want"

echo "--- health"
for _ in $(seq 1 15); do
	h=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$c")
	[ "$h" = healthy ] || [ "$h" = none ] && break
	sleep 10
done
echo "health: $h"
[ "$h" = healthy ] || [ "$h" = none ] || fail "container is not healthy"

echo "--- stop"
t0=$SECONDS
docker stop -t 30 "$c" >/dev/null
took=$((SECONDS - t0))
code=$(docker inspect -f '{{.State.ExitCode}}' "$c")
echo "stopped in ${took}s, exit code $code"
[ "$took" -lt 10 ] || fail "SIGTERM was not handled at once"
echo "PASS"
