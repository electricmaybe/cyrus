# Running Cyrus in a container

`deploy/container/` holds everything to run Cyrus in one container:

| File | Purpose |
| --- | --- |
| `start.sh` | Start script: installs missing tools, signs in to git and `gh`, fetches and builds the fork, updates `config.json`, installs browsers, starts `cyrus` under `tini`. |
| `Dockerfile` | Image with tools only (Node 24, `gh`, `tini`, `jq`, `socat`, `bubblewrap`, PostgreSQL, Python, `zip`, Chromium libraries). |
| `compose.yaml` | One service for a local run and for CI. |
| `env.example` | Every setting, with one line of explanation. |

All state lives on the volume mounted at `/data` (`HOME=/data/home`): the built fork in `cyrus-src`, `bin/cyrus`, `.cyrus/config.json`, worktrees and browsers in `ms-playwright`. Sessions store absolute paths, so these paths never change.

## Build

```bash
docker build -t cyrus:local deploy/container
# or
podman build -t cyrus:local deploy/container
```

The base image is pinned by digest. Change the `gh` version with `--build-arg GH_VERSION=...`. Every download is checked against a checksum.

## Start

```bash
cp deploy/container/env.example deploy/container/.env   # fill in the values
docker compose -f deploy/container/compose.yaml up -d --build
docker compose -f deploy/container/compose.yaml logs -f
```

- The port is published on `127.0.0.1` only. Put a tunnel or reverse proxy in front and set `CYRUS_BASE_URL` to its public URL. Keep `CYRUS_HOST_EXTERNAL=true` so cyrus listens inside the container.
- Memory and process limits: `CYRUS_MEMORY_LIMIT` (default `12g`) and `CYRUS_PIDS_LIMIT` (default `4096`).
- `CYRUS_DATA` selects the volume: a named volume (default `cyrus-data`) or a host folder.
- If a required setting is missing, the log says `WAITING: missing variables: ...; set them in the environment` and the script waits.
- On the first start without a Linear workspace in `config.json`, the log prints a Linear authorize URL (`cyrus self-auth-linear`). Open it and click Authorize.

Rootless podman works the same way:

```bash
podman run -d --name cyrus --env-file deploy/container/.env \
  --security-opt no-new-privileges -v cyrus-data:/data \
  -p 127.0.0.1:3456:3456 cyrus:local
```

The same `start.sh` also runs on the plain `node:22-bookworm` image, mounted at `/start.sh`. It then installs the missing tools itself:

```bash
docker run -d --env-file deploy/container/.env -v cyrus-data:/data \
  -v "$PWD/deploy/container/start.sh:/start.sh:ro" -p 127.0.0.1:3456:3456 \
  node:22-bookworm bash /start.sh
```

## Repositories

`CYRUS_REPOS` lists the repositories: `url|baseBranch|TEAM1,TEAM2` entries separated by `;`. A repository that is not yet in `config.json` is added with `cyrus self-add-repo`. For a repository that is already there, only `baseBranch` and `teamKeys` are set (when given); all other fields (`routingLabels`, `mcpConfigPath`, `allowedTools`, ...) stay. `config.json` is written through a temporary file and a rename, mode 600.

At each start, `git ls-remote` and `gh api` check access to every repository in `CYRUS_REPOS`.

`GH_TOKEN` is used for git and `gh`. To use a second token for one other GitHub owner, set `GH_SECOND_OWNER` and `GH_SECOND_OWNER_TOKEN`.

## Prepare mode

`CYRUS_PREPARE_ONLY=1` installs the tools, clones and builds the fork and installs the browsers, then prints one line `PREPARED <commit>` and waits until it is stopped (it stops at once on SIGTERM). In this mode it does not talk to Linear, does not start `cyrus` and does not write `config.json`. Use it to fill a new volume before the switch. Do not run it on the volume of a running instance: a new build replaces `cyrus-src`.

## Update

At each start, `start.sh` fetches `CYRUS_REF` (default `main`) of `CYRUS_FORK_REPO` and builds it once per commit and Node version. To update, restart the container:

```bash
docker compose -f deploy/container/compose.yaml restart
```

A new version is built in `cyrus-src.next` and moved to `cyrus-src` only when the build succeeded. If the fetch or the build fails and a finished build exists, that build starts and the log shows a `WARNING: ... STARTING THE PREVIOUS BUILD <commit>` block. Without any finished build the container exits and is restarted.

To change the image itself (tool versions), rebuild it and recreate the container: `docker compose -f deploy/container/compose.yaml up -d --build`.

## Going back with `CYRUS_REF`

Set `CYRUS_REF` to an older commit, a tag or a branch and restart:

```bash
# in deploy/container/.env
CYRUS_REF=<commit sha>
```

```bash
docker compose -f deploy/container/compose.yaml up -d
```

A commit is fetched with `git fetch --depth 1 origin <sha>`. Remove `CYRUS_REF` (or set it to `main`) to follow `main` again.
