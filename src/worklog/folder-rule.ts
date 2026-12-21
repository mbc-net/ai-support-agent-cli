import * as os from 'node:os'
import * as path from 'node:path'

import { atomicWriteFile } from '../utils'
import { type DestinationRule, expandHome, findNoRecordRule, isAbsoluteOrHomePath, isNoRecord, isSameOrInside, type TargetSpec, validateRuleFile } from './destination-config'
import { acquireWorklogSyncLock } from './sync-lock'
import { ensureWorklogDir, isPlainObject, readSmallJsonFile, userConfigPath, WORKLOG_FILE_MODE, worklogDir, writeWorklogJson } from './worklog-files'

/** Keep `~/` for a folder below the home directory that was written that way. */
function normalizeFolder(folder: string): string {
  const absolute = resolveFolder(folder)
  if (!folder.startsWith('~/') || !isSameOrInside(absolute, os.homedir())) return absolute
  return `~/${path.relative(os.homedir(), absolute)}`
}

const resolveFolder = (folder: string): string => path.resolve(expandHome(folder))

/**
 * Set the rule of one folder in the user's `worklog.json` and return the folder
 * as written there. The rule of the same folder is replaced. Otherwise the new
 * rule goes before the first rule that could match the folder, and after the
 * rules of folders inside it, so that both keep working. The previous version of
 * the file is kept as `worklog.json.bak`. The order does not matter for
 * `record: false`; a destination that such a rule would override is refused.
 */
export function setFolderRule(folder: string, target: TargetSpec, configDir: string): string {
  if (!isAbsoluteOrHomePath(folder)) throw new Error('The folder must be an absolute path without control characters, or start with ~/')
  const normalized = normalizeFolder(folder)
  ensureWorklogDir(worklogDir(configDir))
  const release = acquireWorklogSyncLock(path.join(worklogDir(configDir), 'config.lock'))
  try {
    const file = userConfigPath(configDir)
    const current = readSmallJsonFile(file)
    if (current.status === 'missing') throw new Error('worklog.json does not exist; run worklog install first')
    if (current.status !== 'ok' || !isPlainObject(current.value)) throw new Error('Invalid worklog.json; correct it first')
    const validated = validateRuleFile(current.value, true)
    if (!validated.ok) throw new Error(`Invalid worklog.json: ${validated.error}`)

    const rule: DestinationRule = { match: { path: normalized }, ...target }
    const updated = { ...current.value, rules: placeRule(validated.value.rules, rule, resolveFolder(normalized)) }
    const checked = validateRuleFile(updated, true)
    if (!checked.ok) throw new Error(`Invalid rule: ${checked.error}`)
    atomicWriteFile(`${file}.bak`, current.raw.toString('utf8'), WORKLOG_FILE_MODE)
    writeWorklogJson(file, updated)
    return normalized
  } finally {
    release()
  }
}

function placeRule(rules: DestinationRule[], rule: DestinationRule, folder: string): DestinationRule[] {
  const pathOf = (entry: DestinationRule) => entry.match?.path === undefined ? undefined : resolveFolder(entry.match.path)
  const isSame = (entry: DestinationRule) => entry.match?.gitRemote === undefined && pathOf(entry) === folder
  const couldMatch = (entry: DestinationRule) => {
    const base = pathOf(entry)
    return base === undefined || isSameOrInside(folder, base)
  }
  if (!isNoRecord(rule)) {
    const noRecord = findNoRecordRule(rules.filter(entry => !isSame(entry)), { cwd: folder })
    if (noRecord.status === 'match') {
      throw new Error(`Nothing was changed: ${noRecord.path} is not recorded (record: false), which also covers this folder. ` +
        'Change that folder first, or set only this conversation with --session')
    }
    if (noRecord.status === 'unknown') throw new Error(`Nothing was changed: cannot resolve the folder ${noRecord.path}, which is not recorded (record: false)`)
  }
  const first = rules.findIndex(entry => isSame(entry) || (!isNoRecord(entry) && couldMatch(entry)))
  if (first !== -1 && isSame(rules[first])) {
    return rules.flatMap((entry, index) => index === first ? [rule] : isSame(entry) ? [] : [entry])
  }
  const others = rules.filter(entry => !isSame(entry))
  if (isNoRecord(rule)) return [...others, rule]
  const position = others.findIndex(entry => !isNoRecord(entry) && couldMatch(entry))
  if (position === -1) return [...others, rule]

  // Rules of inner folders behind a remote-only rule still apply; keep the new rule from hiding them.
  const rest = others.slice(position)
  const hidden = rest.findIndex(entry => !isNoRecord(entry) && entry.match?.gitRemote === undefined && couldMatch(entry))
  const inner = rest.slice(0, hidden === -1 ? undefined : hidden).filter(entry => !isNoRecord(entry) && !couldMatch(entry) && isSameOrInside(pathOf(entry)!, folder))
  return [...others.slice(0, position), ...inner, rule, ...rest.filter(entry => !inner.includes(entry))]
}
