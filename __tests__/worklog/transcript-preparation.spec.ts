import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { gunzipSync } from 'node:zlib'

import type { WorklogTranscriptEvidence } from '../../src/worklog/transcript-eligibility'
import { prepareWorklogTranscript } from '../../src/worklog/transcript-preparation'

const minute = 60_000
const now = 1_800_000_000_000
const origin = 'https://example.test'
const sessionId = 'synthetic-session'
const batchId = '00000000-0000-7000-8000-111111111111'
const destination = { visibility: 'internal' } as const
const receipt = { batchId, origin, status: 'ingested', skippedCount: 0 } as const

describe('transcript upload preparation', () => {
  let config: string
  let transcriptPath: string
  const previousConfig = process.env.CLAUDE_CONFIG_DIR

  beforeEach(() => {
    config = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'worklog-transcript-prepare-')))
    process.env.CLAUDE_CONFIG_DIR = config
    fs.mkdirSync(path.join(config, 'projects'))
    transcriptPath = path.join(config, 'projects', `${sessionId}.jsonl`)
  })

  afterEach(() => {
    if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousConfig
    fs.rmSync(config, { recursive: true, force: true })
  })

  function candidate(prompts: string[], encode: (line: string) => string = line => line) {
    fs.writeFileSync(transcriptPath, prompts.map(content => encode(JSON.stringify({
      type: 'user', sessionId, message: { role: 'user', content },
    }))).join('\n') + '\n')
    const evidence: WorklogTranscriptEvidence = {
      tool: 'claude_code', startedHere: true, hasGap: false, rerouted: false,
      events: [
        { eventId: '00000000-0000-7000-8000-222222222222', kind: 'prompt', occurredAt: now - 11 * minute, destination, receipt },
        { eventId: '00000000-0000-7000-8000-333333333333', kind: 'final', occurredAt: now - 10 * minute, destination, receipt },
      ],
    }
    return prepareWorklogTranscript({ evidence, origin, sessionId, transcriptPath, now })
  }

  it('only produces a compressed, redacted payload and a digest', () => {
    const prepared = candidate(['password=example-redaction-value'])
    expect(prepared?.batchIds).toEqual([batchId])
    expect(prepared?.digest).toMatch(/^[a-f0-9]{64}$/)
    const payload = gunzipSync(prepared?.gzip ?? Buffer.alloc(0)).toString('utf8')
    expect(payload).not.toContain('example-redaction-value')
    expect(JSON.parse(payload).message.content).toBe('password=[REDACTED:assignment]')
  })

  it('rejects a transcript containing an unrecorded prompt', () => {
    expect(candidate(['Recorded prompt', 'Unrecorded prompt'])).toBeUndefined()
  })

  it('redacts sensitive text written with JSON Unicode escapes', () => {
    const prepared = candidate(['password=example-redaction-value'], line => line.replace('password', '\\u0070assword'))
    const payload = gunzipSync(prepared?.gzip ?? Buffer.alloc(0)).toString('utf8')
    expect(JSON.parse(payload).message.content).toBe('password=[REDACTED:assignment]')
  })
})
