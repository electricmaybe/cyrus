#!/usr/bin/env bash
# Start script for the Cyrus container. See docs/CONTAINER.md.
#
# Works in two ways with the same file:
#   - built into the image from deploy/container/Dockerfile (CMD bash /start.sh)
#   - mounted at /start.sh on the plain node:22-bookworm image
# It therefore installs only what is missing.
#
# All persistent state lives under HOME=/data/home (a volume). Old sessions and
# worktrees store absolute paths, so the paths below must not change.
#
# This script never prints the value of a variable from the environment.
#
# When sourced (for tests), it only defines functions; `main` runs only when
# the file is executed.

set -u

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

log() { echo "[bootstrap] $*"; }

loud() {
	local bar="!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!"
	log "$bar"
	log "WARNING: $*"
	log "$bar"
}

# Sleep that returns at once when a trapped signal arrives.
nap() {
	sleep "$1" &
	wait $! 2>/dev/null || true
}

is_prepare() { [ "${CYRUS_PREPARE_ONLY:-}" = "1" ]; }

# Git without any credential helper: the fork is public, and the helpers that
# select a token per owner must not be used for it.
git_public() { git -c credential.helper= -c credential.https://github.com.helper= "$@"; }

init_env() {
	export HOME=/data/home
	mkdir -p "$HOME/bin" "$HOME/.local/bin" "$HOME/.npm-global" "$HOME/.cyrus" \
		"$HOME/.gemini/config" "$HOME/.gemini/antigravity-cli"
	export PATH="$HOME/wrap:$HOME/bin:$HOME/.local/bin:$HOME/.npm-global/bin:$PATH"
	export NPM_CONFIG_PREFIX="$HOME/.npm-global"
	export PLAYWRIGHT_BROWSERS_PATH="$HOME/ms-playwright"
	CYRUS_NODE_VERSION="${CYRUS_NODE_VERSION:-24.24.0}"
	GH_VERSION="${GH_VERSION:-2.106.0}"
	JQ_VERSION="1.7.1"
	PNPM_VERSION="10.33.1"
	CYRUS_SRC="$HOME/cyrus-src"
	CYRUS_FORK_URL="${CYRUS_FORK_REPO:-https://github.com/electricmaybe/cyrus.git}"
	CYRUS_REF="${CYRUS_REF:-main}"
	CFG="$HOME/.cyrus/config.json"
	PREPARED_MARKER=/tmp/cyrus-prepared
	rm -f "$PREPARED_MARKER"
	case "$(uname -m)" in
	aarch64 | arm64) ARCH_NODE=arm64 ARCH_GO=arm64 ;;
	*) ARCH_NODE=x64 ARCH_GO=amd64 ;;
	esac
}

# Verify that file $1 has the checksum listed for name $2 in checksum list $3.
verify_sha256() {
	local file=$1 name=$2 list=$3 want
	want=$(awk -v n="$name" '$2 == n || $2 == "*" n { print $1; exit }' "$list")
	[ -n "$want" ] || {
		log "no checksum published for $name"
		return 1
	}
	echo "$want  $file" | sha256sum -c - >/dev/null 2>&1 || {
		log "checksum mismatch for $name"
		return 1
	}
}

# ---------------------------------------------------------------------------
# Tools
# ---------------------------------------------------------------------------

install_node() {
	local v=$CYRUS_NODE_VERSION dir="$HOME/.local/node-v$CYRUS_NODE_VERSION" tmp name
	if [ ! -x "$dir/bin/node" ] && [ "$(node -v 2>/dev/null)" = "v$v" ]; then
		log "node v$v already installed"
		return 0
	fi
	if [ ! -x "$dir/bin/node" ]; then
		log "installing node $v"
		name="node-v$v-linux-$ARCH_NODE"
		tmp=$(mktemp -d)
		if curl -fsSL -o "$tmp/$name.tar.gz" "https://nodejs.org/dist/v$v/$name.tar.gz" &&
			curl -fsSL -o "$tmp/SHASUMS256.txt" "https://nodejs.org/dist/v$v/SHASUMS256.txt" &&
			verify_sha256 "$tmp/$name.tar.gz" "$name.tar.gz" "$tmp/SHASUMS256.txt" &&
			tar -xzf "$tmp/$name.tar.gz" -C "$tmp"; then
			rm -rf "$dir" && mv "$tmp/$name" "$dir"
		else
			log "node $v install failed, staying on $(node -v 2>/dev/null)"
		fi
		rm -rf "$tmp"
	fi
	if [ -x "$dir/bin/node" ]; then
		export PATH="$dir/bin:$PATH"
		hash -r
	fi
}

install_apt_tools() {
	if command -v bwrap >/dev/null 2>&1 && command -v socat >/dev/null 2>&1 && command -v tini >/dev/null 2>&1; then
		return 0
	fi
	log "installing socat, bubblewrap and tini"
	(apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends socat bubblewrap tini) >/tmp/apt.log 2>&1 || {
		log "apt install failed"
		tail -5 /tmp/apt.log
	}
}

install_jq() {
	command -v jq >/dev/null 2>&1 && return 0
	log "installing jq $JQ_VERSION"
	local tmp name="jq-linux-$ARCH_GO" base="https://github.com/jqlang/jq/releases/download/jq-$JQ_VERSION"
	tmp=$(mktemp -d)
	if curl -fsSL -o "$tmp/$name" "$base/$name" &&
		curl -fsSL -o "$tmp/sha256sum.txt" "$base/sha256sum.txt" &&
		verify_sha256 "$tmp/$name" "$name" "$tmp/sha256sum.txt"; then
		install -m 755 "$tmp/$name" "$HOME/bin/jq"
	else
		log "jq install failed"
	fi
	rm -rf "$tmp"
}

# $HOME/wrap/gh calls $HOME/bin/gh, so that path must hold the wanted version.
install_gh() {
	local v=$GH_VERSION c tmp name
	"$HOME/bin/gh" --version 2>/dev/null | grep -q "gh version $v " && return 0
	for c in /usr/local/bin/gh /usr/bin/gh; do
		if "$c" --version 2>/dev/null | grep -q "gh version $v "; then
			ln -sf "$c" "$HOME/bin/gh"
			return 0
		fi
	done
	log "installing gh $v"
	name="gh_${v}_linux_$ARCH_GO"
	tmp=$(mktemp -d)
	if curl -fsSL -o "$tmp/$name.tar.gz" "https://github.com/cli/cli/releases/download/v$v/$name.tar.gz" &&
		curl -fsSL -o "$tmp/checksums.txt" "https://github.com/cli/cli/releases/download/v$v/gh_${v}_checksums.txt" &&
		verify_sha256 "$tmp/$name.tar.gz" "$name.tar.gz" "$tmp/checksums.txt" &&
		tar -xzf "$tmp/$name.tar.gz" -C "$tmp"; then
		rm -f "$HOME/bin/gh"
		install -m 755 "$tmp/$name/bin/gh" "$HOME/bin/gh"
	else
		log "gh $v install failed"
	fi
	rm -rf "$tmp"
}

# No checksum is published for the agy installer.
install_agy() {
	[ -x "$HOME/.local/bin/agy" ] && return 0
	log "installing agy CLI"
	curl -fsSL https://antigravity.google/cli/install.sh | bash -s -- -d "$HOME/.local/bin" || log "agy install failed"
}

log_versions() {
	log "versions: node $(node -v) ($(command -v node)) tini $(command -v tini || echo missing) jq $(jq --version 2>&1) gh $(gh --version 2>&1 | head -1) agy $(agy --version 2>/dev/null || echo pending) git $(git --version) socat $(command -v socat >/dev/null 2>&1 && echo yes || echo no) bwrap $(bwrap --version 2>&1 | head -1)"
}

# ---------------------------------------------------------------------------
# Settings
# ---------------------------------------------------------------------------

REQUIRED_VARS="LINEAR_CLIENT_ID LINEAR_CLIENT_SECRET LINEAR_WEBHOOK_SECRET CLAUDE_CODE_OAUTH_TOKEN GH_TOKEN"

missing_vars() {
	local v missing=""
	for v in $REQUIRED_VARS; do
		[ -n "${!v:-}" ] || missing="$missing $v"
	done
	echo "${missing# }"
}

check_required_vars() {
	local missing
	missing=$(missing_vars)
	[ -z "$missing" ] && return 0
	while true; do
		log "WAITING: missing variables: $missing; set them in the environment"
		nap 300
	done
}

check_api_key() {
	if [ -n "${ANTHROPIC_API_KEY:-}" ]; then
		log "ERROR: ANTHROPIC_API_KEY is set; remove it so the Claude subscription token is used"
		nap 300
		exit 1
	fi
}

# Print the entries of CYRUS_REPOS, one per line, as url|baseBranch|teamKeys.
# CYRUS_REPOS="url|base|TEAM1,TEAM2;url2||TEAM3". Falls back to the older
# CYRUS_REPO_URL / CYRUS_REPO_BASE_BRANCH / CYRUS_REPO_TEAM_KEYS.
repo_entries() {
	local repos=${CYRUS_REPOS:-} entry
	local -a entries
	if [ -z "$repos" ] && [ -n "${CYRUS_REPO_URL:-}" ]; then
		repos="${CYRUS_REPO_URL}|${CYRUS_REPO_BASE_BRANCH:-}|${CYRUS_REPO_TEAM_KEYS:-}"
	fi
	IFS=';' read -r -a entries <<<"${repos//$'\n'/;}"
	for entry in "${entries[@]}"; do
		entry=${entry//[[:space:]]/}
		[ -n "${entry%%|*}" ] && echo "$entry"
	done
	return 0
}

# owner/name for a GitHub URL, empty for other hosts.
github_slug() {
	local u=${1%.git}
	case "$u" in
	*github.com[:/]*) echo "${u#*github.com[:/]}" ;;
	esac
}

# ---------------------------------------------------------------------------
# GitHub sign-in for two owners
# ---------------------------------------------------------------------------
# GH_TOKEN is used for everything, except repositories of the owner named in
# GH_SECOND_OWNER, which use GH_SECOND_OWNER_TOKEN. The helper and the gh
# wrapper read both at run time, so no token is written to disk.

setup_github() {
	gh auth setup-git --hostname github.com --force || log "gh setup-git failed"
	if [ -n "${GH_SECOND_OWNER:-}" ] && [ -n "${GH_SECOND_OWNER_TOKEN:-}" ]; then
		mkdir -p "$HOME/wrap"
		cat >"$HOME/bin/git-cred-multi" <<'CRED'
#!/bin/sh
[ "$1" = get ] || exit 0
p=""
while IFS='=' read -r k v; do [ "$k" = path ] && p="$v"; done
t="${GH_TOKEN:-}"
if [ -n "${GH_SECOND_OWNER:-}" ]; then
  case "$p" in "$GH_SECOND_OWNER"/*) t="${GH_SECOND_OWNER_TOKEN:-}";; esac
fi
[ -n "$t" ] || exit 0
echo "username=x-access-token"
echo "password=$t"
CRED
		chmod +x "$HOME/bin/git-cred-multi"
		{
			echo '#!/bin/sh'
			printf 'real=%s\n' "$HOME/bin/gh"
			cat <<'WRAP'
o="${GH_SECOND_OWNER:-}"
if [ -n "$o" ] && [ -n "${GH_SECOND_OWNER_TOKEN:-}" ]; then
  use=0
  case " $* ${GH_REPO:-} " in *[[:space:]/:=]"$o"/*) use=1;; esac
  if [ "$use" = 0 ]; then
    u=$(git remote get-url origin 2>/dev/null || true)
    case "$u" in *github.com[:/]"$o"/*) use=1;; esac
  fi
  if [ "$use" = 1 ]; then GH_TOKEN="$GH_SECOND_OWNER_TOKEN" exec "$real" "$@"; fi
fi
exec "$real" "$@"
WRAP
		} >"$HOME/wrap/gh"
		chmod +x "$HOME/wrap/gh"
		git config --global credential.https://github.com.useHttpPath true
		git config --global --unset-all credential.https://github.com.helper || true
		git config --global --add credential.https://github.com.helper ""
		git config --global --add credential.https://github.com.helper "$HOME/bin/git-cred-multi"
		hash -r
	else
		rm -f "$HOME/wrap/gh"
	fi
	if [ -z "$(git config --global user.email || true)" ]; then
		local login id
		login=$(gh api user --jq .login 2>/dev/null || true)
		id=$(gh api user --jq .id 2>/dev/null || true)
		if [ -n "$login" ]; then
			git config --global user.name "$login"
			git config --global user.email "$id+$login@users.noreply.github.com"
			log "git identity: $login"
		else
			log "could not read GitHub user; check GH_TOKEN"
		fi
	fi
}

check_repo_access() {
	local url base teams slug
	while IFS='|' read -r -u 3 url base teams; do
		slug=$(github_slug "$url")
		if git ls-remote "$url" HEAD >/dev/null 2>&1 </dev/null; then
			log "git access ok: ${slug:-$url}"
		else
			log "git access FAILED: ${slug:-$url}"
		fi
		[ -n "$slug" ] && log "gh $slug: $(cd /tmp && gh api "repos/$slug" --jq .full_name 2>&1 </dev/null | head -1)"
	done 3< <(repo_entries)
}

# ---------------------------------------------------------------------------
# Fetch and build the fork
# ---------------------------------------------------------------------------
# A new version is fetched and built in "$CYRUS_SRC.next". Only a finished
# build replaces "$CYRUS_SRC", so a failed update or build leaves the last good
# build in place, and that one is started.

built_key() { cat "$CYRUS_SRC/.built_sha" 2>/dev/null || true; }

have_build() { [ -s "$CYRUS_SRC/.built_sha" ] && [ -f "$CYRUS_SRC/apps/cli/dist/src/app.js" ]; }

# Fetch ref $3 (branch, tag or commit) of $2 into a fresh repository $1.
fetch_ref() {
	local dir=$1 url=$2 ref=$3
	rm -rf "$dir" &&
		git init -q "$dir" &&
		git -C "$dir" remote add origin "$url" &&
		git_public -C "$dir" fetch -q --depth 1 origin "$ref" </dev/null &&
		git -C "$dir" -c advice.detachedHead=false checkout -q --detach FETCH_HEAD
}

run_build() {
	(cd "$1" && npx --yes "pnpm@$PNPM_VERSION" install --frozen-lockfile && npx --yes "pnpm@$PNPM_VERSION" build) </dev/null
}

use_previous_build() {
	if have_build; then
		CYRUS_COMMIT=$(built_key)
		CYRUS_COMMIT=${CYRUS_COMMIT%% *}
		loud "$1. STARTING THE PREVIOUS BUILD $CYRUS_COMMIT INSTEAD OF $CYRUS_REF."
		return 0
	fi
	log "$1, and no finished build exists"
	return 1
}

# Sets CYRUS_COMMIT to the commit that will run. Fails only when no build at
# all is usable.
update_and_build() {
	local next="$CYRUS_SRC.next" sha key
	log "fetching cyrus $CYRUS_REF"
	if ! fetch_ref "$next" "$CYRUS_FORK_URL" "$CYRUS_REF"; then
		rm -rf "$next"
		use_previous_build "update to $CYRUS_REF failed"
		return
	fi
	sha=$(git -C "$next" rev-parse HEAD)
	key="$sha node$(node -v)"
	if [ "$key" = "$(built_key)" ] && have_build; then
		rm -rf "$next"
		log "cyrus $sha is already built"
		CYRUS_COMMIT=$sha
		return 0
	fi
	log "building cyrus ($key)"
	if ! run_build "$next"; then
		rm -rf "$next"
		use_previous_build "build of $sha failed"
		return
	fi
	echo "$key" >"$next/.built_sha"
	rm -rf "$CYRUS_SRC.prev"
	if [ -e "$CYRUS_SRC" ] && ! mv "$CYRUS_SRC" "$CYRUS_SRC.prev"; then
		rm -rf "$next"
		use_previous_build "could not replace $CYRUS_SRC"
		return
	fi
	if ! mv "$next" "$CYRUS_SRC"; then
		[ -e "$CYRUS_SRC.prev" ] && mv "$CYRUS_SRC.prev" "$CYRUS_SRC"
		use_previous_build "could not move the new build into place"
		return
	fi
	rm -rf "$CYRUS_SRC.prev"
	CYRUS_COMMIT=$sha
	log "built cyrus $sha"
}

link_cyrus() {
	chmod +x "$CYRUS_SRC/apps/cli/dist/src/app.js"
	ln -sf "$CYRUS_SRC/apps/cli/dist/src/app.js" "$HOME/bin/cyrus"
	hash -r
}

# ---------------------------------------------------------------------------
# config.json
# ---------------------------------------------------------------------------

# Apply jq filter arguments "$@" to file $1. Writes a temporary file in the
# same folder and renames it, mode 600. The file is unchanged on failure.
jq_update_file() {
	local file=$1 tmp
	shift
	tmp=$(mktemp "$(dirname "$file")/.$(basename "$file").XXXXXX") || return 1
	if jq "$@" "$file" >"$tmp" && [ -s "$tmp" ]; then
		chmod 600 "$tmp" && mv -f "$tmp" "$file" && return 0
	fi
	rm -f "$tmp"
	return 1
}

write_file_atomic() {
	local file=$1 tmp
	tmp=$(mktemp "$(dirname "$file")/.$(basename "$file").XXXXXX") || return 1
	if cat >"$tmp" && chmod 600 "$tmp" && mv -f "$tmp" "$file"; then
		return 0
	fi
	rm -f "$tmp"
	return 1
}

ensure_config() {
	if [ ! -f "$CFG" ]; then
		log "creating initial config"
		(timeout 25 cyrus >/tmp/first.log 2>&1 </dev/null || true)
		tail -5 /tmp/first.log
		[ -f "$CFG" ] || echo '{"repositories":[]}' | write_file_atomic "$CFG"
	fi
	chmod 600 "$CFG"
}

ensure_linear_auth() {
	if ! jq -e '(.linearWorkspaces // {}) | length > 0' "$CFG" >/dev/null 2>&1; then
		log "LINEAR AUTH NEEDED: open the linear.app/oauth/authorize URL printed below and click Authorize"
		cyrus self-auth-linear || {
			log "self-auth-linear ended without success"
			nap 60
			exit 1
		}
	fi
}

# Make sure every repository from CYRUS_REPOS is in config $1. An existing
# entry keeps all its fields; only baseBranch and teamKeys are set, and only
# when given.
apply_repos() {
	local cfg=$1 url base teams name out
	while IFS='|' read -r -u 3 url base teams; do
		name=$(basename "$url" .git)
		if ! jq -e --arg n "$name" '(.repositories // []) | map(.name) | index($n)' "$cfg" >/dev/null 2>&1; then
			log "adding repo $name"
			out=$(cyrus self-add-repo "$url" 2>&1 </dev/null) || log "self-add-repo failed for $name"
			printf '%s\n' "$out" | tail -12
		fi
		# shellcheck disable=SC2016 # jq variables, not shell
		jq_update_file "$cfg" --arg n "$name" --arg b "$base" --arg t "$teams" \
			'.repositories |= map(if .name == $n then (if $b != "" then .baseBranch = $b else . end) | (if $t != "" then .teamKeys = ($t | split(",")) else . end) else . end)' ||
			log "could not update repo $name in config"
	done 3< <(repo_entries)
	return 0
}

log_repos() {
	log "repos: $(jq -c '[(.repositories // [])[] | {name, baseBranch, teamKeys, routingLabels, isActive}]' "$CFG")"
}

# ---------------------------------------------------------------------------
# Browsers, CLAUDE.md, start
# ---------------------------------------------------------------------------

install_browsers() {
	mkdir -p "$PLAYWRIGHT_BROWSERS_PATH" "$HOME/.claude"
	if ! command -v agent-browser >/dev/null 2>&1; then
		log "installing agent-browser"
		npm i -g agent-browser@latest </dev/null || log "agent-browser install failed"
	fi
	if ! find "$PLAYWRIGHT_BROWSERS_PATH" -type f -name chrome -print -quit | grep -q .; then
		log "installing chromium"
		(agent-browser install || npx --yes playwright install --with-deps chromium) </dev/null || log "chromium install failed"
	fi
}

DEFAULT_CLAUDE_MD='# Theme preview QA
After a theme PR has a preview link, open the changed pages at desktop width 1440 and mobile width 390. Check for "Liquid error" or "Liquid syntax error" and layout breaks. Upload screenshots to the Linear issue with linear_upload_file and comment the same images on the PR. Do not sign in to Shopify admin.'

write_claude_md() {
	mkdir -p "$HOME/.claude"
	printf '%s\n' "${CYRUS_CLAUDE_MD:-$DEFAULT_CLAUDE_MD}" >"$HOME/.claude/CLAUDE.md"
}

wait_prepared() {
	: >"$PREPARED_MARKER"
	echo "PREPARED $CYRUS_COMMIT"
	trap 'exit 0' TERM INT
	while true; do nap 3600; done
}

start_cyrus() {
	trap - TERM INT
	if command -v tini >/dev/null 2>&1; then
		log "starting cyrus under tini"
		exec tini -g -- cyrus
	fi
	log "starting cyrus (no tini)"
	exec cyrus
}

main() {
	trap 'log "stopping"; exit 143' TERM INT
	init_env
	log "boot $(date -u +%FT%TZ)$(is_prepare && echo ' (prepare only)')"

	install_node
	install_apt_tools
	install_jq
	install_gh
	install_agy
	log_versions

	check_required_vars
	check_api_key
	setup_github
	check_repo_access

	CYRUS_COMMIT=""
	if ! update_and_build; then
		log "cyrus build failed"
		nap 60
		exit 1
	fi
	link_cyrus

	# Prepare mode must not talk to Linear, start cyrus or write config.json.
	if ! is_prepare; then
		ensure_config
		ensure_linear_auth
		apply_repos "$CFG"
		log_repos
	fi

	install_browsers
	write_claude_md

	if is_prepare; then
		wait_prepared
	fi
	start_cyrus
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
	main "$@"
fi
