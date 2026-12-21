# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- `worklog.json` accepts `"unmatched": "hold"`: records in a directory that no rule matches stay on the device (`no_matching_rule`) instead of being sent as unclassified, and `worklog sync` sends them once a rule is added. The default (`"internal"`) is unchanged, any other value is a configuration error, and the setting is ignored in a repository's `.ai-support-agent/worklog.json`. Held records still expire with the spool, and the transcript of a session that had held records is not uploaded.
- `worklog status` reports the number of pending records per reason (`pendingReasons`) and up to 20 directories that no rule matches (`unmatchedDirectories`, with the rest counted in `unmatchedDirectoriesOmitted`).

### Changed
- The work log records the working directory relative to the home directory (`~/code/example/app`) instead of only its last name. The path of the home directory is not sent, and directories outside it are still recorded by their last name. Leading folders of a long path are omitted.
- Terminal sessions now run each on their own tmux server, addressed with `-S /tmp/ais-<uid>/<hash>` (the hash is derived from the terminal identifier sent by the API) instead of the user's default tmux server. Each session's panes get that session's own environment, and agent sessions no longer appear in, or mix with, the user's own tmux sessions. Reopening a terminal attaches to its server's only session whatever it is named now (if the agent cannot tell whether that server is running, opening fails instead of starting a second session), resize and pane split target that session (no `-t`), kill stops its server, and the session list is read from identifier files in `/tmp/ais-<uid>/`, so it survives a CLI restart and a renamed tmux session. The registration is removed only when the server is gone and only if no new server has taken its place meanwhile (a failed or timed-out `kill-server`, or a failed attach to a running server, keeps it); kill and pane split time out after 5 seconds, killing a terminal whose server is already gone reports success, identifier files left behind by a server that ended without the CLI are cleaned up after 60 seconds, and listing probes at most 8 servers at a time and answers within 8 seconds. When the session list cannot be read (e.g. an unsafe `/tmp/ais-<uid>/`) or a server does not answer, the `tmux_sessions` reply carries an `error` instead of looking like "no sessions". **Upgrade note:** terminal sessions created on the default tmux server before this change cannot be reattached from the Web; finish or close them on the host (`tmux ls` / `tmux kill-session`).
- Terminal identifiers (`tmuxSessionName` / `sessionName` / `name`) are validated: letters, digits and `-` only, up to 200 characters.
- Processes the agent starts (AI tools, `execute_command` shells, terminals, forked workers, oneshot mode) carry `AI_SUPPORT_WORKLOG_DISABLED=1`, which survives `vault run` even when the release has a variable of the same name.

### Fixed
- The work log no longer holds every new Claude Code session as `resumed_elsewhere`. Whether a session is new is now decided from the `SessionStart` hook (`startup` or `clear`) instead of the transcript, which does not exist yet when the first prompt is submitted. The plugin that calls `worklog hook` must forward `SessionStart` for Claude Code as well; without it, sessions stay pending.

### Security
- Web env overrides can no longer set `TMUX` or `TMUX_TMPDIR`.

## [0.0.1] - 2026-02-22

### Added
- Initial public release
- Multi-project support with `login`, `add-project`, `remove-project` commands
- Browser-based OAuth authentication
- Agent heartbeat and command polling
- Command execution (shell, file read/write/list, process management)
- i18n support (English default, Japanese locale)
- Environment variable support (`AI_SUPPORT_AGENT_API_URL`, `AI_SUPPORT_AGENT_TOKEN`)
- Configuration management with `~/.ai-support-agent/config.json`
