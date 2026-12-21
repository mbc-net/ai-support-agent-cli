import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'

import type { WorklogDestination } from './destination-config'
import { createLineRedactor, redactText } from './redaction'
import { getWorklogTranscriptEligibility, type WorklogTranscriptEvidence } from './transcript-eligibility'
import { parseWorklogTranscript } from './transcript-file'
import { isPlainObject } from './worklog-files'

const MAX_COMPRESSED_BYTES = 50 * 1024 * 1024
const MAX_REDACTED_LINE_BYTES = 8 * 1024 * 1024
const MAX_REDACTED_BYTES = 256 * 1024 * 1024

export interface PreparedWorklogTranscript {
  batchIds: string[]
  destination?: WorklogDestination
  gzip: Buffer
  digest: string
}

function redactJsonStrings(value: unknown): unknown {
  if (typeof value === 'string') return redactText(value)
  if (Array.isArray(value)) return value.map(redactJsonStrings)
  if (!isPlainObject(value)) return value
  const entries: [string, unknown][] = Object.entries(value).map(([key, item]) => [redactText(key), redactJsonStrings(item)])
  if (new Set(entries.map(([key]) => key)).size !== entries.length) throw new Error('Transcript keys collide after redaction')
  return Object.fromEntries(entries)
}

/** Prepare a redacted upload candidate without writing its contents or contacting the server. */
export function prepareWorklogTranscript(input: {
  evidence: WorklogTranscriptEvidence
  origin: string
  sessionId: string
  transcriptPath: string
  now: number
}): PreparedWorklogTranscript | undefined {
  const { evidence, origin, sessionId, transcriptPath, now } = input
  const expectedPrompts = evidence.events.filter(event => event.kind === 'prompt').length
  const eligibility = getWorklogTranscriptEligibility(evidence, origin, expectedPrompts, now)
  if (!eligibility.eligible) return undefined
  const transcript = parseWorklogTranscript(evidence.tool, sessionId, transcriptPath)
  if (!transcript || transcript.promptCount !== expectedPrompts) return undefined

  const redact = createLineRedactor()
  const redacted: string[] = []
  let total = 0
  for (const line of transcript.bytes.toString('utf8').split('\n')) {
    let value = ''
    if (line.trim()) {
      try {
        // Decode JSON escapes before inspecting values, then redact assignments in the serialized object.
        value = redact(JSON.stringify(redactJsonStrings(JSON.parse(line) as unknown)))
        if (!isPlainObject(JSON.parse(value) as unknown)) return undefined
      } catch {
        return undefined
      }
    }
    const size = Buffer.byteLength(value)
    total += size + 1
    if (size > MAX_REDACTED_LINE_BYTES || total > MAX_REDACTED_BYTES) return undefined
    redacted.push(value)
  }
  const content = redacted.join('\n')
  const gzip = gzipSync(content)
  if (gzip.byteLength > MAX_COMPRESSED_BYTES) return undefined
  const { batchIds, destination } = eligibility
  const digest = createHash('sha256')
  if (destination) {
    digest.update(JSON.stringify([destination.visibility, destination.subjectTenantCode, destination.subjectProjectCode]) + '\n')
  }
  return { batchIds, gzip, digest: digest.update(content).digest('hex'), ...(destination ? { destination } : {}) }
}
