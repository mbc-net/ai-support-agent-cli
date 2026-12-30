import { constants, type Stats } from 'node:fs'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'

import { findNoRecordRule, validateRuleFile } from './destination-config'
import { redactLines } from './redaction'
import { readSmallJsonFile, userConfigPath } from './worklog-files'

const MAX_BYTES = 10 * 1024 * 1024
const SYSTEM_ROOTS = new Set(['bin', 'dev', 'etc', 'lib', 'lib64', 'proc', 'sbin', 'sys', 'system', 'usr', 'var'])
const UNSAFE_SEGMENT = /[\p{C}/\\:]|^\.|^(?:node_modules|credentials?|secrets?)(?:[.-]|$)/iu

export function checkFolderPolicy(configDir: string, directory: string): void {
  const config = readSmallJsonFile(userConfigPath(configDir))
  if (config.status === 'missing') return
  if (config.status !== 'ok') throw new Error('Unable to read the worklog folder rules')
  const rules = validateRuleFile(config.value, true)
  if (!rules.ok) throw new Error('Invalid worklog folder rules')
  const blocked = findNoRecordRule(rules.value.rules, { cwd: directory })
  if (blocked.status === 'match') throw new Error('The selected folder has worklog recording disabled')
  if (blocked.status === 'unknown') throw new Error('Unable to verify the worklog folder rules')
}

function safeFileError(): Error {
  return new Error('Choose a safe regular file in the current workspace (maximum 10 MiB)')
}

export async function selection(cwd: string, file: string): Promise<{ candidate: string; displayPath: string }> {
  const workspace = await fs.realpath(cwd)
  const root = path.parse(workspace).root
  const components = path.relative(root, workspace).split(path.sep)
  const [top, second] = components.map(component => component.toLowerCase())
  if (!top || SYSTEM_ROOTS.has(top) || (top === 'private' && second === 'etc') ||
      components.some(component => component.startsWith('.'))) throw safeFileError()
  const candidate = path.resolve(cwd, file)
  const display = path.relative(path.resolve(cwd), candidate)
  const segments = display.split(path.sep)
  const segmentsInInput = file.split(path.sep)
  if (!display || path.isAbsolute(display) ||
      segmentsInInput.some(segment => segment === '..') ||
      segments.some(segment => segment.trim() !== segment || UNSAFE_SEGMENT.test(segment))) {
    throw safeFileError()
  }
  const displayPath = segments.join('/')
  if (displayPath.length > 1024 || segments.at(-1)!.length > 255 ||
      !segments.every(segment => redactLines([segment])[0] === segment)) throw safeFileError()
  return { candidate: path.join(workspace, display), displayPath }
}

function matchesFile(first: Stats, second: Stats): boolean {
  return second.isFile() && second.nlink === 1 && first.ino === second.ino &&
    first.dev === second.dev && first.size === second.size &&
    first.mtimeMs === second.mtimeMs && first.ctimeMs === second.ctimeMs
}

export async function verifyFilePath(candidate: string): Promise<void> {
  if (await fs.realpath(candidate) !== candidate) throw safeFileError()
}

export async function readSelectedFile(candidate: string): Promise<Buffer> {
  try {
    await verifyFilePath(candidate)
    const initial = await fs.lstat(candidate)
    if (!initial.isFile() || initial.nlink !== 1 || initial.size < 1 || initial.size > MAX_BYTES)
      throw safeFileError()
    const file = await fs.open(candidate, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      if (!matchesFile(initial, await file.stat()) || await fs.realpath(candidate) !== candidate)
        throw safeFileError()
      const bytes = Buffer.alloc(initial.size + 1)
      let offset = 0
      while (offset < bytes.length) {
        const result = await file.read(bytes, offset, bytes.length - offset, offset)
        if (result.bytesRead === 0) break
        offset += result.bytesRead
      }
      if (offset !== initial.size || !matchesFile(initial, await file.stat()) ||
          await fs.realpath(candidate) !== candidate) throw safeFileError()
      return bytes.subarray(0, offset)
    } finally {
      await file.close()
    }
  } catch {
    throw safeFileError()
  }
}

export function prepareContent(bytes: Buffer, fileType: string): Buffer {
  if (fileType === 'pdf') {
    if (!bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw new Error('Invalid PDF header')
    return bytes
  }
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new Error('The selected text artifact must be UTF-8')
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(text))
    throw new Error('The selected artifact contains unsupported text controls')
  const content = Buffer.from(redactLines(text.split(/\r\n|\r|\n/)).join('\n'))
  if (!content.length || content.length > MAX_BYTES) throw new Error('Invalid redacted artifact size')
  return content
}
