# End-to-End Self-Hosting Guide

## Quick Start (Recommended)

If you're using any AI coding agent (Claude Code, Codex, Cursor, etc.), set up Cyrus with a single command:

```bash
npx skills add ceedaragents/cyrus -g
```

Then in your agent:

```
/cyrus-setup
```

The setup skill walks you through everything below — automatically.

To run Cyrus in a container (Docker or Podman) instead, see [Running Cyrus in a container](./CONTAINER.md).

---

## Manual Setup

This guide walks you through setting up Cyrus completely self-hosted, including your own Linear OAuth application. This is the free, zero-cost option that gives you full control.

---

## Prerequisites

- **Linear workspace** with admin access (required to create OAuth apps)
- **Node.js** v18 or higher
- **jq** (for Claude Code parsing)
- **A public URL** for receiving Linear webhooks

### Install Dependencies

**macOS:**
```bash
brew install jq gh

# Verify
jq --version      # Should show version like jq-1.7
node --version    # Should show v18 or higher
```

**Linux/Ubuntu:**
```bash
apt install -y gh npm git jq

# Verify
jq --version      # Should show version like jq-1.7
node --version    # Should show v18 or higher
```

---

## Overview

You'll complete these steps:

1. Set up a public URL for webhooks
2. Configure Claude Code authentication
3. Create a Linear OAuth application
4. Install Cyrus and complete your environment file
5. Start Cyrus, authorize with Linear, and add repositories

> **Tip:** Cyrus automatically loads environment variables from `~/.cyrus/.env` on startup. You can override this path with `cyrus --env-file=/path/to/your/env`.

---

## Step 1: Set Up Public URL

Linear needs to send webhooks to your Cyrus instance. Choose one option:

| Option | Best For | Persistence |
|--------|----------|-------------|
| [Cloudflare Tunnel](./CLOUDFLARE_TUNNEL.md) | Production | Permanent URL |
| ngrok | Development/testing | Free static domain included |
| Public server/domain | VPS or cloud hosting | Permanent URL |
| Reverse proxy (nginx/caddy) | Existing infrastructure | Permanent URL |

You'll need:
- A public URL (e.g., `https://cyrus.yourdomain.com`)
- The URL must be accessible from the internet

---

## Step 2: Configure Claude Code Authentication

Cyrus needs Claude Code credentials. Choose one option and add it to your env file (`~/.cyrus/.env`):

**Option A: API Key** (recommended)
```bash
ANTHROPIC_API_KEY=your-api-key
```
Get your API key from the [Anthropic Console](https://console.anthropic.com/).

**Option B: OAuth Token** (for Max subscription users)

Run `claude setup-token` on any machine where you already have Claude Code installed (e.g., your laptop), then add to your env file:
```bash
CLAUDE_CODE_OAUTH_TOKEN=your-oauth-token
```

**Option C: Third-Party Providers**

For Vertex AI, Azure, AWS Bedrock, and other providers, see the [Third-Party Integrations](https://docs.anthropic.com/en/docs/claude-code/bedrock-vertex) documentation.

---

## Step 3: Create Linear OAuth Application

**IMPORTANT:** You must be a **workspace admin** in Linear.

### 3.1 Open Linear Settings

1. Go to Linear: https://linear.app
2. Click your workspace name (top-left corner)
3. Click **Settings** in the dropdown
4. In the left sidebar, scroll down to **Account** section
5. Click **API**
6. Scroll down to **OAuth Applications** section

### 3.2 Create New Application

1. Click **Create new OAuth Application** button

2. Fill in the form:
   - **Name:** `Cyrus`
   - **Description:** `Self-hosted Cyrus agent for automated development`
   - **Callback URLs:** `https://your-public-url.com/callback`

3. **Enable Client credentials** toggle

4. **Enable Webhooks** toggle

5. **Configure Webhook Settings:**
   - **Webhook URL:** `https://your-public-url.com/linear-webhook`
   - **App events** - Check these boxes:
     - **Agent session events** (REQUIRED - makes Cyrus appear as agent)
     - **Inbox notifications** (recommended)
     - **Permission changes** (recommended)

6. Click **Save**

### 3.3 Copy OAuth Credentials

After saving, copy these values:

1. **Client ID** - Long string like `client_id_27653g3h4y4ght3g4`
2. **Client Secret** - Another long string (may only be shown once!)
3. **Webhook Signing Secret** - Found in webhook settings

### 3.4 Add to Environment File

Add these to your env file (`~/.cyrus/.env`):

```bash
# Linear OAuth configuration
LINEAR_DIRECT_WEBHOOKS=true
LINEAR_CLIENT_ID=client_id_27653g3h4y4ght3g4
LINEAR_CLIENT_SECRET=client_secret_shgd5a6jdk86823h
LINEAR_WEBHOOK_SECRET=lin_whs_s56dlmfhg72038474nmfojhsn7
```

---

## Step 4: Install and Configure Cyrus

### 4.1 Install Cyrus

```bash
npm install -g cyrus-ai
```

### 4.2 Complete Your Environment File

Your env file (`~/.cyrus/.env`) should now contain:

```bash
# Server configuration
LINEAR_DIRECT_WEBHOOKS=true
CYRUS_BASE_URL=https://your-public-url.com
CYRUS_SERVER_PORT=3456

# Linear OAuth
LINEAR_CLIENT_ID=your_client_id
LINEAR_CLIENT_SECRET=your_client_secret
LINEAR_WEBHOOK_SECRET=your_webhook_secret

# Claude Code authentication (choose one)
ANTHROPIC_API_KEY=your-api-key
# or: CLAUDE_CODE_OAUTH_TOKEN=your-oauth-token

# Optional: Cloudflare Tunnel
# CLOUDFLARE_TOKEN=your-cloudflare-token
```

---

## Step 5: Authorize and Add Repositories

### 5.1 Authorize with Linear

```bash
cyrus self-auth-linear
```

This will:
1. Start a temporary OAuth callback server
2. Open your browser to Linear's OAuth authorization page
3. After you click **Authorize**, redirect back and save the tokens to your config

### 5.2 Add a Repository

```bash
cyrus self-add-repo https://github.com/yourorg/yourrepo.git
```

This clones the repository to `~/.cyrus/repos/` and configures it with your Linear workspace credentials.

For multiple workspaces, specify which one:
```bash
cyrus self-add-repo https://github.com/yourorg/yourrepo.git "My Workspace"
```

You can run `cyrus self-add-repo` at any time, even while Cyrus is running. No restart is required—Cyrus will automatically pick up the new repository configuration.

### 5.3 Start Cyrus

Once authorization is complete and repositories are added, start Cyrus:

```bash
cyrus
```

Cyrus automatically loads `~/.cyrus/.env` on startup. You'll see Cyrus start up and show logs.

> **Note:** To use a different env file location, use `cyrus --env-file=/path/to/your/env`.

---

## Step 6: Set Up GitHub (Optional)

For Cyrus to create pull requests, configure Git and GitHub CLI authentication.

See the **[Git & GitHub Setup Guide](./GIT_GITHUB.md)** for complete instructions.

---

## Running as a Service

For 24/7 availability, run Cyrus as a persistent process.

### Using tmux

```bash
tmux new-session -s cyrus
cyrus
# Ctrl+B, D to detach
# tmux attach -t cyrus to reattach
```

### Using pm2

```bash
pm2 start cyrus --name cyrus
pm2 save
pm2 startup
```

### Using systemd (Linux)

Create `/etc/systemd/system/cyrus.service`:

```ini
[Unit]
Description=Cyrus AI Agent
After=network.target

[Service]
Type=simple
User=your-user
EnvironmentFile=/home/your-user/.cyrus/.env
ExecStart=/usr/local/bin/cyrus
Restart=always

[Install]
WantedBy=multi-user.target
```

Then:

```bash
sudo systemctl enable cyrus
sudo systemctl start cyrus
```

---

## Configuration

Cyrus stores its configuration in `~/.cyrus/config.json`. You can customize tool permissions, issue routing rules, MCP server integrations, and label-based AI modes by editing this file. Cyrus watches the config file and automatically picks up changes—no restart required.

For detailed options, see the [Configuration File Reference](./CONFIG_FILE.md).

### Weekly Cache Cleanup

Sessions download packages and browsers, and these caches grow by several gigabytes a day. Once a week (Sunday 03:00 UTC) Cyrus removes them, but only when no session runs, nothing is queued or waiting, and no session is being created. If Cyrus is busy at that time, it looks again every 15 minutes. The time of the last run is stored in `~/.cyrus/cache-cleanup.json`, so a restart neither repeats nor skips a run. If the last run is more than 7 days old when Cyrus starts, the cleanup runs at the first idle moment after 10 minutes.

Only these are removed:

- `~/.npm/_cacache` and `~/.npm/_npx`
- `~/.cache/ms-playwright`, only when `PLAYWRIGHT_BROWSERS_PATH` is set to another existing folder
- unused packages in the pnpm store (`pnpm store prune`, at most 10 minutes), when pnpm and a store exist

Worktrees, `node_modules`, repositories, logs, session history, settings and sign-ins are never touched. A folder is skipped when it is a symbolic link, resolves outside the home folder, or is in use by a running process (its working folder or an open file). Each folder is first renamed to `<name>.cleanup-<time>` and then deleted in the background; left-overs of an interrupted run are deleted at the next start. Each run writes one log line with what was removed, the space freed, the free space before and after, and the duration.

Set `CYRUS_CACHE_CLEANUP` in `~/.cyrus/.env`:

| Value | Effect |
|-------|--------|
| `on` (default) | Clean up weekly as described above |
| `dry-run` | Log the sizes that would be removed; delete nothing |
| `off` | Do nothing |

An unknown value turns the cleanup off.

---

## Memory limit per session

On Linux, Cyrus can give every Claude and Gemini session its own memory and process limit with control groups (cgroup v2). Then one runaway command, for example a test that leaks memory, is stopped by the kernel before it takes the memory of all other sessions. The session itself goes on, and Cyrus posts a short note to the Linear session: "A command used more than 6 GB of memory and was stopped. The session goes on."

| Environment variable | Default | Meaning |
| --- | --- | --- |
| `CYRUS_SESSION_MEMORY_MAX` | `6G` | Memory limit per session (`512M`, `2G`, …). `0` or `off` switches the feature off. A value Cyrus cannot read is logged and the default is used. |
| `CYRUS_SESSION_PIDS_MAX` | `1024` | Maximum number of processes per session. |

Each session also gets 1 GB of swap at most (when the kernel offers swap limits). Sessions of the same issue share one group, which is reused when the session continues and removed when the issue is done or canceled.

**What the host needs:** Cyrus must run as root in a container with its own cgroup namespace and a **writable** `/sys/fs/cgroup` (cgroup v2 with the `memory` and `pids` controllers), for example `docker run --cgroupns=private` with write access to the cgroup file system. At start Cyrus moves its own processes into a group `main` and creates one group per session next to it.

When any of this is missing (no cgroup v2, read-only `/sys/fs/cgroup`, not inside its own cgroup namespace, …), Cyrus logs one line starting with `Session memory limit: not available` with the reason and works exactly as without the feature. Codex, Cursor and OpenCode sessions do not use the limit.

---

## Troubleshooting

### OAuth Authorization Fails

- Verify `CYRUS_BASE_URL` matches your Linear OAuth callback URL exactly
- Check that your public URL is accessible from the internet
- Ensure all Linear environment variables are set

### Webhooks Not Received

- Verify Linear webhook URL matches `CYRUS_BASE_URL/linear-webhook` (the legacy `/webhook` path still works but is deprecated)
- Check Cyrus logs for incoming webhook attempts
- Ensure your public URL is accessible

### Repository Not Processing

- Check that the repository is in your config (`~/.cyrus/config.json`)
- Verify Linear tokens are valid with `cyrus check-tokens`
- Ensure the issue is assigned to Cyrus in Linear

### Claude Code Not Working

- Verify your Claude Code credentials are set in the env file
- For API key: Check it's valid at [console.anthropic.com](https://console.anthropic.com/)
- For OAuth token: Run `claude setup-token` again to refresh

---

## Development Mode

If you're developing Cyrus from source:

```bash
cd /path/to/cyrus
pnpm install

cd apps/cli
pnpm link --global

# In a separate terminal
pnpm dev

# Then run cyrus normally
cyrus
```
