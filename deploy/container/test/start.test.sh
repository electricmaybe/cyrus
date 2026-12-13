#!/usr/bin/env bash
# Offline tests for deploy/container/start.sh. Needs bash, git and jq.
# Run: bash deploy/container/test/start.test.sh

set -u

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=deploy/container/start.sh
. "$HERE/../start.sh"

FAILS=0
TESTS=0
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

ok() { TESTS=$((TESTS + 1)); echo "ok - $1"; }
fail() { TESTS=$((TESTS + 1)); FAILS=$((FAILS + 1)); echo "FAIL - $1"; }
check() { # description, command...
	local d=$1
	shift
	if "$@"; then ok "$d"; else fail "$d"; fi
}

# Stub cyrus: record calls, add the repository like `cyrus self-add-repo` does.
cyrus() {
	echo "$*" >>"$WORK/cyrus.calls"
	if [ "$1" = self-add-repo ]; then
		local name
		name=$(basename "$2" .git)
		# shellcheck disable=SC2016 # jq variables, not shell
		jq_update_file "$CFG" --arg n "$name" --arg u "$2" \
			'.repositories += [{name: $n, repositoryUrl: $u, baseBranch: "main"}]'
	fi
}

# ---------------------------------------------------------------------------
echo "# repo_entries"
# ---------------------------------------------------------------------------
CYRUS_REPOS="https://github.com/o/a.git|staging|AA,BB; https://github.com/o/b.git||CC;;
https://github.com/o/c.git"
check "parses entries separated by ; and newlines" \
	test "$(repo_entries)" = "https://github.com/o/a.git|staging|AA,BB
https://github.com/o/b.git||CC
https://github.com/o/c.git"
CYRUS_REPOS="" CYRUS_REPO_URL="https://github.com/o/x.git" CYRUS_REPO_BASE_BRANCH="dev" CYRUS_REPO_TEAM_KEYS="X"
check "falls back to CYRUS_REPO_URL" test "$(repo_entries)" = "https://github.com/o/x.git|dev|X"
unset CYRUS_REPO_URL CYRUS_REPO_BASE_BRANCH CYRUS_REPO_TEAM_KEYS
check "github_slug https" test "$(github_slug https://github.com/o/a.git)" = "o/a"
check "github_slug ssh" test "$(github_slug git@github.com:o/a.git)" = "o/a"
check "github_slug other host is empty" test -z "$(github_slug https://gitlab.com/o/a.git)"

# ---------------------------------------------------------------------------
echo "# apply_repos keeps existing repository fields"
# ---------------------------------------------------------------------------
mkdir -p "$WORK/cfg"
CFG="$WORK/cfg/config.json"
cat >"$CFG" <<'JSON'
{
  "linearWorkspaces": {"w1": {"linearToken": "x"}},
  "someTopLevel": true,
  "repositories": [
    {
      "id": "r1",
      "name": "a",
      "repositoryPath": "/data/home/repos/a",
      "baseBranch": "main",
      "teamKeys": ["OLD"],
      "routingLabels": ["frontend"],
      "mcpConfigPath": "/data/home/.cyrus/mcp-a.json",
      "allowedTools": ["Read(**)", "Edit(**)"],
      "labelPrompts": {"debugger": ["Bug"]},
      "isActive": true
    },
    {"id": "r2", "name": "untouched", "baseBranch": "main", "routingLabels": ["x"]}
  ]
}
JSON
chmod 644 "$CFG"
BEFORE=$(jq -S . "$CFG")
CYRUS_REPOS="https://github.com/o/a.git|staging|AA,BB;https://github.com/o/new.git|dev|CC"
apply_repos "$CFG" >/dev/null

check "existing repo keeps all its other fields" test \
	"$(jq -S '.repositories[0] | del(.baseBranch, .teamKeys)' "$CFG")" = \
	"$(jq -S '.repositories[0] | del(.baseBranch, .teamKeys)' <<<"$BEFORE")"
check "baseBranch set from CYRUS_REPOS" test "$(jq -r '.repositories[0].baseBranch' "$CFG")" = staging
check "teamKeys set from CYRUS_REPOS" test "$(jq -c '.repositories[0].teamKeys' "$CFG")" = '["AA","BB"]'
check "repo not in CYRUS_REPOS is unchanged" test \
	"$(jq -S '.repositories[1]' "$CFG")" = "$(jq -S '.repositories[1]' <<<"$BEFORE")"
check "top-level fields are kept" test \
	"$(jq -S 'del(.repositories)' "$CFG")" = "$(jq -S 'del(.repositories)' <<<"$BEFORE")"
check "missing repo is added with self-add-repo" grep -qx "self-add-repo https://github.com/o/new.git" "$WORK/cyrus.calls"
check "added repo gets baseBranch and teamKeys" test \
	"$(jq -c '.repositories[2] | [.baseBranch, .teamKeys]' "$CFG")" = '["dev",["CC"]]'
check "config.json has mode 600" test "$(stat -c %a "$CFG")" = 600
check "no temporary file left behind" test "$(find "$WORK/cfg" -type f | wc -l)" = 1

: >"$WORK/cyrus.calls"
CYRUS_REPOS="https://github.com/o/a.git||"
SNAP=$(jq -S . "$CFG")
apply_repos "$CFG" >/dev/null
check "empty base and teams change nothing" test "$(jq -S . "$CFG")" = "$SNAP"
check "existing repo is not added again" test ! -s "$WORK/cyrus.calls"

echo '{"repositories": [' >"$WORK/cfg/broken.json"
CYRUS_REPOS="https://github.com/o/a.git|x|Y"
CFG="$WORK/cfg/broken.json"
apply_repos "$CFG" >/dev/null 2>&1
check "unreadable config is left as it was" test "$(cat "$WORK/cfg/broken.json")" = '{"repositories": ['
unset CYRUS_REPOS

# ---------------------------------------------------------------------------
echo "# update_and_build"
# ---------------------------------------------------------------------------
export GIT_CONFIG_GLOBAL="$WORK/gitconfig"
git config --global user.email t@example.com
git config --global user.name t
git config --global init.defaultBranch main
git config --global protocol.file.allow always

ORIGIN="$WORK/origin"
git init -q "$ORIGIN"
echo one >"$ORIGIN/f"
git -C "$ORIGIN" add f
git -C "$ORIGIN" commit -qm one
OLD_SHA=$(git -C "$ORIGIN" rev-parse HEAD)
echo two >"$ORIGIN/f"
git -C "$ORIGIN" commit -qam two
NEW_SHA=$(git -C "$ORIGIN" rev-parse HEAD)
git -C "$ORIGIN" tag v2

CYRUS_FORK_URL="file://$ORIGIN"
PNPM_VERSION="test"

# A finished build of the older commit.
make_old_build() {
	CYRUS_SRC="$WORK/home/cyrus-src"
	rm -rf "${WORK:?}/home"
	mkdir -p "$CYRUS_SRC/apps/cli/dist/src"
	echo "old build" >"$CYRUS_SRC/apps/cli/dist/src/app.js"
	echo "$OLD_SHA node$(node -v)" >"$CYRUS_SRC/.built_sha"
}

build_ok() { mkdir -p "$1/apps/cli/dist/src" && echo "new build" >"$1/apps/cli/dist/src/app.js"; }
build_fail() { return 1; }

make_old_build
run_build() { build_fail "$@"; }
CYRUS_REF=main CYRUS_COMMIT=""
OUT=$(update_and_build 2>&1; echo "rc=$? commit=$CYRUS_COMMIT")
check "failed build with an older build: succeeds and starts the older one" \
	grep -q "rc=0 commit=$OLD_SHA" <<<"$OUT"
check "failed build: warning is loud" grep -q "STARTING THE PREVIOUS BUILD $OLD_SHA" <<<"$OUT"
check "failed build: older build is untouched" test "$(cat "$CYRUS_SRC/apps/cli/dist/src/app.js")" = "old build"
check "failed build: staging folder removed" test ! -e "$CYRUS_SRC.next"
HOME="$WORK/home"
mkdir -p "$HOME/bin"
link_cyrus
check "failed build: bin/cyrus points at the older build" test "$(cat "$HOME/bin/cyrus")" = "old build"

make_old_build
run_build() { build_ok "$@"; }
CYRUS_REF=does-not-exist
OUT=$(update_and_build 2>&1; echo "rc=$? commit=$CYRUS_COMMIT")
check "failed update with an older build: starts the older one" grep -q "rc=0 commit=$OLD_SHA" <<<"$OUT"
check "failed update: warning is loud" grep -q "update to does-not-exist failed. STARTING THE PREVIOUS BUILD" <<<"$OUT"

rm -rf "${WORK:?}/home"
CYRUS_SRC="$WORK/home/cyrus-src"
mkdir -p "$WORK/home"
run_build() { build_fail "$@"; }
CYRUS_REF=main
OUT=$(update_and_build 2>&1; echo "rc=$?")
check "failed build without any older build fails" grep -q "rc=1" <<<"$OUT"

make_old_build
run_build() { build_ok "$@"; }
CYRUS_REF=main CYRUS_COMMIT=""
update_and_build >/dev/null 2>&1
check "successful build replaces the older one" test "$(cat "$CYRUS_SRC/apps/cli/dist/src/app.js")" = "new build"
check "successful build records the commit" test "$(cat "$CYRUS_SRC/.built_sha")" = "$NEW_SHA node$(node -v)"
check "successful build sets CYRUS_COMMIT" test "$CYRUS_COMMIT" = "$NEW_SHA"
check "successful build leaves no .next or .prev" test ! -e "$CYRUS_SRC.next" -a ! -e "$CYRUS_SRC.prev"

run_build() { echo called >"$WORK/build.called"; build_ok "$@"; }
rm -f "$WORK/build.called"
update_and_build >/dev/null 2>&1
check "same commit is not built again" test ! -e "$WORK/build.called"

CYRUS_REF=$OLD_SHA
update_and_build >/dev/null 2>&1
check "CYRUS_REF with a commit goes back to that commit" test "$(git -C "$CYRUS_SRC" rev-parse HEAD)" = "$OLD_SHA"
CYRUS_REF=v2
update_and_build >/dev/null 2>&1
check "CYRUS_REF with a tag builds the tagged commit" test "$(git -C "$CYRUS_SRC" rev-parse HEAD)" = "$NEW_SHA"

echo "# $TESTS tests, $FAILS failed"
[ "$FAILS" = 0 ]
