import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import {
  acknowledgeTranscriptEvent, listTranscriptEvidence, markTranscriptEvidenceGap, recordTranscriptEvent,
} from '../../src/worklog/transcript-evidence'
import { getWorklogTranscriptEligibility, type WorklogTranscriptEvent } from '../../src/worklog/transcript-eligibility'

const sessionId = 'test-session'
const promptId = '00000000-0000-7000-8000-000000000001'
const finalId = '00000000-0000-7000-8000-000000000002'
const batchId = '00000000-0000-7000-8000-000000000003'
const receipt = { origin: 'https://api.example.test', batchId, status: 'ingested', skippedCount: 0 } as const

describe('transcript evidence journal', () => {
  let directory: string
  let transcript: string
  let journal: string

  beforeEach(() => {
    directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'transcript-evidence-')))
    transcript = path.join(directory, 'transcript.jsonl')
    journal = path.join(directory, 'worklog', 'transcript-evidence', `codex-${sessionId}`)
  })

  afterEach(() => fs.rmSync(directory, { recursive: true, force: true }))

  function record(kind: WorklogTranscriptEvent['kind'], pending = false, filename = transcript): void {
    const event: WorklogTranscriptEvent & { text: string } = {
      eventId: kind === 'prompt' ? promptId : finalId,
      kind,
      turnId: 'turn',
      occurredAt: 1000 + Number(kind === 'final'),
      destination: pending ? undefined : { visibility: 'internal' },
      text: 'must never be recorded in evidence',
    }
    recordTranscriptEvent('codex', sessionId, event, filename, true, pending, directory)
  }

  it('assembles sorted immutable facts and keeps raw text out', () => {
    record('final')
    record('prompt')
    record('prompt')
    acknowledgeTranscriptEvent('codex', sessionId, promptId, receipt, directory)
    acknowledgeTranscriptEvent('codex', sessionId, promptId, receipt, directory)
    expect(listTranscriptEvidence(directory)).toEqual([{
      sessionId, transcriptPath: transcript,
      evidence: {
        tool: 'codex', startedHere: true, hasGap: false, rerouted: false,
        events: [
          { eventId: promptId, kind: 'prompt', turnId: 'turn', occurredAt: 1000, destination: { visibility: 'internal' }, receipt },
          { eventId: finalId, kind: 'final', turnId: 'turn', occurredAt: 1001, destination: { visibility: 'internal' } },
        ],
      },
    }])
    for (const file of fs.readdirSync(journal)) {
      const filename = path.join(journal, file)
      expect(fs.statSync(filename).mode & 0o777).toBe(0o600)
      expect(fs.readFileSync(filename, 'utf8')).not.toContain('must never be recorded')
    }
  })

  it('uses the acknowledged event times for transcript eligibility after clock correction', () => {
    const corrected = Date.now() - 20 * 60_000
    record('prompt')
    record('final')
    acknowledgeTranscriptEvent('codex', sessionId, promptId, { ...receipt, occurredAt: corrected }, directory)
    acknowledgeTranscriptEvent('codex', sessionId, finalId, { ...receipt, occurredAt: corrected + 1000 }, directory)
    const { evidence } = listTranscriptEvidence(directory)[0]
    expect(getWorklogTranscriptEligibility(evidence, receipt.origin, 1, Date.now())).toMatchObject({ eligible: true })
    expect(evidence.events.map(event => event.occurredAt)).toEqual([corrected, corrected + 1000])
  })

  it('keeps a gap marker when its journal survives an apparent expiration', () => {
    const now = Date.now()
    record('prompt')
    record('final')
    acknowledgeTranscriptEvent('codex', sessionId, promptId, { ...receipt, occurredAt: now - 20 * 60_000 }, directory)
    acknowledgeTranscriptEvent('codex', sessionId, finalId, { ...receipt, occurredAt: now - 19 * 60_000 }, directory)
    markTranscriptEvidenceGap('codex', sessionId, directory)
    const incoming = path.join(directory, 'worklog', 'spool', 'incoming')
    const marker = path.join(incoming, fs.readdirSync(incoming).find(file => file.startsWith('transcript-gap-'))!)
    const old = new Date(now - 61 * 24 * 60 * 60_000)
    fs.utimesSync(marker, old, old)
    expect(listTranscriptEvidence(directory, now)).toEqual([])
    expect(fs.existsSync(marker)).toBe(true)
  })

  it('never removes pending status and refuses mixed transcript paths', () => {
    record('prompt', true)
    expect(listTranscriptEvidence(directory)[0].evidence.rerouted).toBe(true)
    record('final', false, path.join(directory, 'different.jsonl'))
    expect(listTranscriptEvidence(directory)).toEqual([])
  })

  it('does not create a standalone receipt for an unrecorded event', () => {
    acknowledgeTranscriptEvent('codex', sessionId, promptId, receipt, directory)
    expect(fs.existsSync(journal)).toBe(false)
    expect(listTranscriptEvidence(directory)).toEqual([])
  })

  it('canonicalizes the configured root alias for recording and acknowledgment', () => {
    const root = path.join(directory, 'real')
    const alias = path.join(directory, 'alias')
    fs.mkdirSync(root, { mode: 0o700 })
    fs.symlinkSync(root, alias)
    recordTranscriptEvent('codex', sessionId, {
      eventId: promptId, kind: 'prompt', occurredAt: 1000, destination: { visibility: 'internal' },
    }, transcript, true, false, alias)
    acknowledgeTranscriptEvent('codex', sessionId, promptId, receipt, alias)
    expect(listTranscriptEvidence(root)[0].evidence.events[0].receipt).toEqual(receipt)
    expect(listTranscriptEvidence(alias)).toEqual(listTranscriptEvidence(root))
  })

  it('does not accept a symlink as the journal root', () => {
    const elsewhere = path.join(directory, 'outside')
    fs.mkdirSync(elsewhere, { mode: 0o700 })
    fs.mkdirSync(path.dirname(path.dirname(journal)), { mode: 0o700 })
    fs.symlinkSync(elsewhere, path.dirname(journal))
    expect(() => record('prompt')).toThrow('Unsafe worklog evidence directory')
    expect(listTranscriptEvidence(directory)).toEqual([])
    expect(fs.readdirSync(elsewhere)).toEqual([])
  })

  it('validates a receipt only when evidence exists for the event', () => {
    const invalid = { ...receipt, batchId: 'old-format' }
    expect(() => acknowledgeTranscriptEvent('codex', sessionId, promptId, invalid, directory)).not.toThrow()
    record('prompt')
    expect(() => acknowledgeTranscriptEvent('codex', sessionId, promptId, invalid, directory))
      .toThrow('Invalid worklog evidence acknowledgment')
  })

  it('does not follow a symlinked session directory', () => {
    const elsewhere = path.join(directory, 'outside')
    fs.mkdirSync(elsewhere, { mode: 0o700 })
    fs.mkdirSync(path.dirname(journal), { recursive: true, mode: 0o700 })
    fs.symlinkSync(elsewhere, journal)
    expect(() => record('prompt')).toThrow('Unsafe worklog evidence directory')
    expect(fs.readdirSync(elsewhere)).toEqual([])
    expect(listTranscriptEvidence(directory)).toEqual([])
  })

  it('retains the whole journal if any facts are fresh, and clears fully expired facts', () => {
    record('prompt')
    record('final')
    const old = new Date(Date.now() - 61 * 24 * 60 * 60 * 1000)
    const prompt = path.join(journal, `${promptId}.event.json`)
    fs.utimesSync(prompt, old, old)
    expect(listTranscriptEvidence(directory)[0].evidence.events).toHaveLength(2)
    fs.utimesSync(path.join(journal, `${finalId}.event.json`), old, old)
    expect(listTranscriptEvidence(directory)).toEqual([])
    expect(fs.readdirSync(journal)).toHaveLength(0)
  })

  it('expires acknowledged evidence by server time while preserving a journal with an unconfirmed event', () => {
    const day = 24 * 60 * 60_000
    const localTime = Date.now()
    const serverTime = localTime + 61 * day
    record('prompt')
    record('final')
    acknowledgeTranscriptEvent('codex', sessionId, promptId, { ...receipt, occurredAt: localTime }, directory)

    const wall = jest.spyOn(Date, 'now').mockReturnValue(localTime)
    try {
      expect(listTranscriptEvidence(directory, serverTime)[0].evidence.events).toHaveLength(2)
      acknowledgeTranscriptEvent('codex', sessionId, finalId, { ...receipt, occurredAt: localTime + 1 }, directory)
      expect(listTranscriptEvidence(directory, localTime + 59 * day)[0].evidence.events).toHaveLength(2)
      expect(listTranscriptEvidence(directory, serverTime)).toEqual([])
      expect(fs.readdirSync(journal)).toHaveLength(0)
    } finally {
      wall.mockRestore()
    }
  })

  it('expires acknowledged evidence even when journal file timestamps are ahead', () => {
    const day = 24 * 60 * 60_000
    const confirmedAt = Date.now()
    record('prompt')
    acknowledgeTranscriptEvent('codex', sessionId, promptId, { ...receipt, occurredAt: confirmedAt }, directory)
    const future = new Date(confirmedAt + 30 * day)
    for (const name of fs.readdirSync(journal)) {
      const filename = path.join(journal, name)
      fs.utimesSync(filename, future, future)
    }
    expect(listTranscriptEvidence(directory, confirmedAt + 60 * day)).toHaveLength(1)
    expect(listTranscriptEvidence(directory, confirmedAt + 60 * day + 1)).toEqual([])
    expect(fs.readdirSync(journal)).toHaveLength(0)
  })
})
