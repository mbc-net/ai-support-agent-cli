import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

import { isSameOrInside } from './destination-config'

/** The server keeps the first 255 code points of `cwdLabel`. */
export const MAX_CWD_LABEL_CODE_POINTS = 255

function homeDirectories(homeDir: string): string[] {
  // A root home (some containers) would turn every path, including other users' homes, into `~/…`.
  if (!path.isAbsolute(homeDir) || path.resolve(homeDir) === path.parse(homeDir).root) return []
  try {
    // AI tools may report the real path of a home directory that is a symbolic link.
    return [path.resolve(homeDir), fs.realpathSync(homeDir)]
  } catch {
    return [path.resolve(homeDir)]
  }
}

/** Path below the home directory as `~/…`; only the last name elsewhere, so that no user name is sent. */
export function worklogCwdLabel(cwd: string, homeDir: string = os.homedir()): string {
  const directory = path.resolve(cwd)
  const home = homeDirectories(homeDir).find((candidate) => isSameOrInside(directory, candidate))
  return home === undefined ? path.basename(directory) : path.join('~', path.relative(home, directory))
}

/** Omit leading folders of a long label: the last ones identify the work. Apply after redaction. */
export function limitCwdLabel(label: string): string {
  const points = Array.from(label)
  if (points.length <= MAX_CWD_LABEL_CODE_POINTS) return label
  const tail = points.slice(1 - MAX_CWD_LABEL_CODE_POINTS).join('')
  return `…${tail.slice(Math.max(0, tail.indexOf('/')))}`
}
