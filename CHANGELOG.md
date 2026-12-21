# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- `worklog.json` accepts `"unmatched"`: with `"hold"`, records in a directory that no rule matches stay on the device (`no_matching_rule`), and `worklog sync` sends them once a rule or a default is added; with `"internal"` they are sent as unclassified; with `"skip"` they are not recorded at all, like `"record": false`, so only registered folders are recorded (before repository settings and holds, and not together with `"default"`). A registered folder is also found by its real path, and a record is held instead when a rule cannot be compared, for example because the Git remote could not be read. Any other value is a configuration error, and the setting is ignored in a repository's `.ai-support-agent/worklog.json`. Held records still expire with the spool, and the transcript of a session that had held records is not uploaded.
- `worklog.json` accepts `"default"`: the destination (`internal` visibility, with a tenant and a project) of records that no rule matches. It comes after the user and repository rules and before `unmatched`, does not release sessions resumed from another device, and is ignored in a repository's settings.
- `"record": false` in a rule of `worklog.json` keeps a folder out of the work log, whatever the order of the rules is and also when it is reached through a symbolic link (`match.path` only, `gitRemote` is refused): no text, transcript or folder name of its prompts and replies is stored or sent, only their number (`unrecorded` in `worklog status`). `worklog target --session <id> --no-record` does the same for one conversation from then on; records that are not sent yet stay unless `--discard-unsent` is given. The transcript of a conversation with anything unrecorded is never sent, and `worklog sync` deletes, and counts in its output, records that were held because of damaged settings and that the corrected settings do not record.
- `worklog target --folder <path>` writes the rule of a folder to `worklog.json` (with `--tenant`/`--project` or `--no-record`, and optionally `--session`), and keeps the previous version as `worklog.json.bak`. `--current-folder` does the same for the working directory. A destination that a broader `"record": false` rule would override is refused.
- `worklog projects [--json]` lists the projects that can be chosen as a destination, without network access. `worklog sync` stores the list at most once an hour; an API without the endpoint does not affect the sync, and the reason of a refusal (403) is shown with the stored list.
- `worklog hook` reports where a conversation is recorded, not recorded or held when a session starts, and with `"showLink": true` in `worklog.json` the Web link of the conversation after each reply. The output is one line of JSON with only `systemMessage`; every other hook call still prints nothing.
- `worklog status` reports the number of pending records per reason (`pendingReasons`), up to 20 directories that no rule matches (`unmatchedDirectories`, with the rest counted in `unmatchedDirectoriesOmitted`), and in the same way the directories whose rule could not be checked (`unverifiedDirectories`, `unverifiedDirectoriesOmitted`).

### Changed
- **Breaking:** records in a directory that no rule matches are now held on the device (`no_matching_rule`) unless `worklog.json` has a `"default"`. They used to be sent as unclassified. To keep that behavior, set `"unmatched": "internal"`.
- The work log records the working directory relative to the home directory (`~/code/example/app`) instead of only its last name. The path of the home directory is not sent, and directories outside it are still recorded by their last name. Leading folders of a long path are omitted.
- Terminal sessions now run each on their own tmux server, addressed with `-S /tmp/ais-<uid>/<hash>` (the hash is derived from the terminal identifier sent by the API) instead of the user's default tmux server. Each session's panes get that session's own environment, and agent sessions no longer appear in, or mix with, the user's own tmux sessions. Reopening a terminal attaches to its server's only session whatever it is named now (if the agent cannot tell whether that server is running, opening fails instead of starting a second session), resize and pane split target that session (no `-t`), kill stops its server, and the session list is read from identifier files in `/tmp/ais-<uid>/`, so it survives a CLI restart and a renamed tmux session. The registration is removed only when the server is gone and only if no new server has taken its place meanwhile (a failed or timed-out `kill-server`, or a failed attach to a running server, keeps it); kill and pane split time out after 5 seconds, killing a terminal whose server is already gone reports success, identifier files left behind by a server that ended without the CLI are cleaned up after 60 seconds, and listing probes at most 8 servers at a time and answers within 8 seconds. When the session list cannot be read (e.g. an unsafe `/tmp/ais-<uid>/`) or a server does not answer, the `tmux_sessions` reply carries an `error` instead of looking like "no sessions". **Upgrade note:** terminal sessions created on the default tmux server before this change cannot be reattached from the Web; finish or close them on the host (`tmux ls` / `tmux kill-session`).
- Terminal identifiers (`tmuxSessionName` / `sessionName` / `name`) are validated: letters, digits and `-` only, up to 200 characters.
- Processes the agent starts (AI tools, `execute_command` shells, terminals, forked workers, oneshot mode) carry `AI_SUPPORT_WORKLOG_DISABLED=1`, which survives `vault run` even when the release has a variable of the same name.

### Fixed
- The work log no longer holds every new Claude Code session as `resumed_elsewhere`. Whether a session is new is now decided from the `SessionStart` hook (`startup` or `clear`) instead of the transcript, which does not exist yet when the first prompt is submitted. The plugin that calls `worklog hook` must forward `SessionStart` for Claude Code as well; without it, sessions stay pending.

- The work log no longer sends a record to the `"default"` destination, or as unclassified, when a rule may match that could not be checked: a `gitRemote` rule when Git could not read the remote (the folder is gone, a failure or a timeout), or the `.ai-support-agent/worklog.json` of a repository that could not be read. The record is held on the device (`no_matching_rule`), also when a later rule matches. With any `"record": false` rule, a record is also held when its folder is gone, because the folder may have been a link to one that is not recorded. Otherwise, rules with only a path that come before a rule that could not be checked apply as before. The target of a conversation always applies, and nothing is held when no such rule or file can matter; for a folder that is gone, repository settings matter only if they were found before in the conversation or any repository's settings have been confirmed on the device. `worklog sync` reads the repository again and sends the record to the right destination, but only while the folder is still the same one: a folder or repository that is made later at the same path decides nothing, also for records held for unconfirmed or invalid repository settings. The same applies to a folder without a creation time (such as the root of an exFAT volume), and such a record is neither sent nor deleted by `"unmatched": "skip"` unless a rule matches the path as written. If the folder is gone or was replaced, choose a destination with `worklog target --session <id>`. The notice of `worklog hook` and `worklog target` say why the record is held.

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
