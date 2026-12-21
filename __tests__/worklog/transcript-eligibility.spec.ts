import { getWorklogTranscriptEligibility, type WorklogTranscriptEvidence } from '../../src/worklog/transcript-eligibility'

const minute = 60_000
const now = 1_800_000_000_000
const origin = 'https://example.test'
const batchId = '00000000-0000-7000-8000-111111111111'
const promptId = '00000000-0000-7000-8000-222222222222'
const finalId = '00000000-0000-7000-8000-333333333333'
const destination = { visibility: 'internal' } as const
const receipt = { batchId, origin, status: 'ingested', skippedCount: 0 } as const

function evidence(): WorklogTranscriptEvidence {
  return {
    tool: 'codex', startedHere: true, hasGap: false, rerouted: false,
    events: [
      { eventId: promptId, kind: 'prompt', occurredAt: now - 11 * minute, turnId: 'turn-1', destination, receipt },
      { eventId: finalId, kind: 'final', occurredAt: now - 10 * minute, turnId: 'turn-1', destination, receipt },
    ],
  }
}

describe('worklog transcript eligibility', () => {
  it('allows a complete session and deduplicates its ingested batch IDs', () => {
    expect(getWorklogTranscriptEligibility(evidence(), origin, 1, now)).toEqual({ eligible: true, batchIds: [batchId] })
  })

  it('waits ten minutes from the final event', () => {
    expect(getWorklogTranscriptEligibility(evidence(), origin, 1, now - 1)).toEqual({ eligible: false, reason: 'settling' })
  })

  it('requires the transcript prompt count to equal the durable event count', () => {
    expect(getWorklogTranscriptEligibility(evidence(), origin, 2, now)).toEqual({ eligible: false, reason: 'incomplete' })
  })

  it.each([
    { startedHere: false }, { hasGap: true }, { rerouted: true },
  ])('blocks history with incomplete or changed routing evidence (%j)', adjustment => {
    expect(getWorklogTranscriptEligibility({ ...evidence(), ...adjustment }, origin, 1, now)).toEqual({
      eligible: false, reason: 'incomplete',
    })
  })

  it('blocks a queued event or a batch with skipped events', () => {
    for (const eventReceipt of [undefined, { ...receipt, skippedCount: 1 }]) {
      const session = evidence()
      session.events[0].receipt = eventReceipt
      expect(getWorklogTranscriptEligibility(session, origin, 1, now)).toEqual({ eligible: false, reason: 'unconfirmed' })
    }
  })

  it('allows scoped internal transcripts only and rejects tenant transcripts', () => {
    const session = evidence()
    const tenant = { visibility: 'tenant', subjectTenantCode: 'tenant-a', subjectProjectCode: 'project-a' } as const
    const internal = { ...tenant, visibility: 'internal' } as const
    for (const event of session.events) event.destination = internal
    expect(getWorklogTranscriptEligibility(session, origin, 1, now)).toMatchObject({
      eligible: true, destination: internal,
    })
    for (const event of session.events) event.destination = tenant
    expect(getWorklogTranscriptEligibility(session, origin, 1, now)).toEqual({ eligible: false, reason: 'destination' })
  })

  it('blocks a receipt from a different origin, or a different destination', () => {
    const session = evidence()
    expect(getWorklogTranscriptEligibility(session, 'https://elsewhere.example.test', 1, now)).toEqual({
      eligible: false, reason: 'unconfirmed',
    })
    session.events[1].destination = { visibility: 'internal', subjectTenantCode: 'tenant-1' }
    expect(getWorklogTranscriptEligibility(session, origin, 1, now)).toEqual({ eligible: false, reason: 'destination' })
  })

  it('blocks an incomplete Codex turn and history beyond the 30-day limit', () => {
    const session = evidence()
    session.events[1].turnId = 'turn-2'
    expect(getWorklogTranscriptEligibility(session, origin, 1, now)).toEqual({ eligible: false, reason: 'incomplete' })
    session.events[1].turnId = 'turn-1'
    session.events[0].occurredAt = now - 30 * 24 * 60 * minute - 1
    expect(getWorklogTranscriptEligibility(session, origin, 1, now)).toEqual({ eligible: false, reason: 'expired' })
  })
})
