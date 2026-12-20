/**
 * Normalization of a Git remote URL for the AI work log.
 *
 * The same normalization runs on the terminal (before matching the
 * destination rules and before sending) and on the server, so the two must
 * stay identical. The shared test data in
 * `__tests__/worklog/fixtures/redaction-cases.json` (field `gitRemote`) pins
 * the behavior.
 *
 * - URL form (`scheme://[userinfo@]host[:port]/path`): the whole userinfo is
 *   removed (`user:token@`, and a token placed as the user name), the scheme
 *   and host are lower-cased.
 * - scp-like form (`[user@]host:path`): a userinfo that contains `:` (a
 *   password) is removed; a plain user name such as `git@` is kept, because
 *   it is part of how the remote is written and is not a credential.
 * - In both forms the query (`?…`) and fragment (`#…`) are removed.
 * - Anything else (a local path) only loses its query and fragment.
 *
 * Returns undefined for an empty value or a value containing whitespace or
 * control characters (it cannot be a remote Git would have printed).
 */
const URL_FORM = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)(.*)$/
const SCP_FORM = /^(?:([^@/]+)@)?([^:/]+):(.*)$/
// eslint-disable-next-line no-control-regex
const UNSAFE_CHARS = /[\s\u0000-\u001f\u007f-\u009f]/

export const MAX_GIT_REMOTE_LENGTH = 2048

function stripQueryAndFragment(value: string): string {
  const index = value.search(/[?#]/)
  return index === -1 ? value : value.slice(0, index)
}

export function normalizeGitRemote(raw: string | undefined | null): string | undefined {
  if (typeof raw !== 'string') return undefined
  const value = raw.trim()
  if (value === '' || value.length > MAX_GIT_REMOTE_LENGTH || UNSAFE_CHARS.test(value)) return undefined

  const url = URL_FORM.exec(value)
  if (url) {
    const scheme = url[1].toLowerCase()
    const authority = url[2]
    const hostPort = authority.slice(authority.lastIndexOf('@') + 1)
    // Keep the port's case as is (digits); lower-case the host name.
    const portIndex = hostPort.lastIndexOf(':')
    // `portIndex > lastIndexOf(']')` is false when there is no `:` (-1) and
    // for the colons inside an IPv6 literal (`[::1]`).
    const host = portIndex > hostPort.lastIndexOf(']')
      ?hostPort.slice(0, portIndex).toLowerCase() + hostPort.slice(portIndex)
      : hostPort.toLowerCase()
    return `${scheme}://${host}${stripQueryAndFragment(url[3])}`
  }

  const scp = SCP_FORM.exec(value)
  if (scp) {
    const user = scp[1]
    const keepUser = user !== undefined && !user.includes(':')
    return `${keepUser ? `${user}@` : ''}${scp[2]}:${stripQueryAndFragment(scp[3])}`
  }

  return stripQueryAndFragment(value)
}
