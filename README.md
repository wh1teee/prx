# `@wh1teee/prx`

GitHub PR watcher, gate, and triage CLI optimized for AI agents.

`prx` exists for one job: run a blocking PR decision loop without making the agent spam GitHub on its own. It waits, evaluates checks plus bot-review state, and exits with a stable result.

Why use `prx` instead of raw `gh pr`:

- it combines checks, review threads, and bot state into one gate
- it gives stable exit codes for automation
- it exposes one blocking `watch` contract for agents and CI wrappers

## Install

```bash
npm install -g @wh1teee/prx
```

Or run without installing:

```bash
npx @wh1teee/prx watch <pr-number>
```

## Auth

`prx` uses the local GitHub CLI for transport and auth. Requirements:

- Node `>=20`
- recent `gh` 2.x release
- `gh` installed
- `gh auth status` succeeds
- command is run inside a git repository connected to GitHub

Current v1 scope:

- GitHub only
- `github.com` is the supported host
- GitHub Enterprise may work, but is not a supported target in v1

## Commands

```bash
prx --help
prx watch <pr-number>
prx gate <pr-number>
prx triage <pr-number>
```

- `watch`: blocking orchestration command for humans and AI agents
- `gate`: evaluate current PR state and return ready / blocked / pending
- `triage`: print actionable failed-check and bot-review findings

## Exit Codes

- `0`: PR is ready / gate is green
- `1`: PR is blocked
- `2`: PR is still pending, timed out, or CLI usage is invalid

Output discipline:

- human-readable progress and summaries go to `stdout`
- `--json` writes only JSON to `stdout`
- fatal runtime errors and usage errors go to `stderr`

## AI-Agent Contract

Canonical usage:

```bash
prx watch <pr-number>
```

Decision model:

- Exit `0`: continue
- Exit `1`: treat emitted findings as remediation input
- Exit `2`: re-run later or handle as pending/timeout

For machine-readable output:

```bash
prx watch <pr-number> --json
```

JSON stability policy for v0.x:

- command names, exit codes, and top-level JSON fields are intended to stay stable
- human-readable wording may change
- additive JSON fields may appear in minor releases

## Config

Optional repo-local config file: `prx.config.json`

```json
{
  "profile": "github-coderabbit",
  "bots": {
    "enabled": true,
    "requireHumanReplyOnResolved": true,
    "users": ["coderabbitai[bot]", "copilot-pull-request-reviewer"]
  },
  "ignorePendingContexts": [],
  "timeouts": {
    "timeoutSec": 1200,
    "pollSec": 15,
    "cycleSleepSec": 10,
    "maxCycles": null
  },
  "triage": {
    "includeFailedLogs": false,
    "logLines": 120,
    "bodyLines": 12
  }
}
```

Resolution order:

1. built-in defaults
2. nearest parent `prx.config.json` discovered from the current working directory
3. CLI flags

Notes:

- `--config <path>` bypasses auto-discovery and pins one config file
- malformed config fails fast

## Examples

```bash
prx gate 123
prx triage 123 --logs
prx watch 123 --json
prx watch 123 --timeout-sec 1800 --poll-sec 20
prx watch 123 --config ./.github/prx.config.json
```

## Limitations

- the original Northlink monorepo `pnpm pr:watch` wrapper was intentionally more locked down; standalone `prx` exposes flags as a general-purpose CLI
- no GitLab or Bitbucket support
- no background daemon mode
- no direct OAuth or token management; `gh` owns auth and transport
- no promise of GitHub Enterprise compatibility in v1
