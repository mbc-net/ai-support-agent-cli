import { ENV_VARS } from '../constants'

/**
 * Marker that tells the AI work-log hook "this process was started by the
 * agent; do not record it".
 *
 * The agent starts AI tools and interactive shells for customers (chat,
 * commands, E2E, remote terminals). Those runs are already recorded by the
 * agent itself, so the work-log hook installed on the same machine must skip
 * them. Every path that can start an AI tool or a shell sets this marker:
 *
 * - `startAgent` / `runOneshotFromEnv` put it on `process.env`, so forked
 *   workers and every child built from `process.env` inherit it.
 * - `buildCleanEnv` (AI tool runs) and `buildSafeEnv` (shell / terminal)
 *   add it explicitly, so it is present even if the caller's environment
 *   lost it.
 * - Terminal tmux runs on a per-session server, so the marker reaches the
 *   panes and never leaks into the user's own default tmux server.
 */
export const WORKLOG_DISABLED_VALUE = '1'

/** Set the work-log marker on the given environment (mutates it). */
export function markWorklogDisabled(env: Record<string, string | undefined>): void {
  env[ENV_VARS.WORKLOG_DISABLED] = WORKLOG_DISABLED_VALUE
}
