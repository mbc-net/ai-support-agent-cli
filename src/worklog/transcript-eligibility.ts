import type { WorklogDestination } from './destination-config'

const MIN_SETTLE_MS = 10 * 60 * 1000
const MAX_SESSION_AGE_MS = 30 * 24 * 60 * 60 * 1000
const MAX_BATCH_IDS = 100
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

interface WorklogTranscriptReceipt {
  batchId: string
  origin: string
  status: 'ingested' | 'accepted' | 'rejected'
  skippedCount: number
  occurredAt?: number
}

export interface WorklogTranscriptEvent {
  eventId: string
  kind: 'prompt' | 'final'
  occurredAt: number
  turnId?: string
  textMissing?: boolean
  destination?: WorklogDestination
  receipt?: WorklogTranscriptReceipt
}

export interface WorklogTranscriptEvidence {
  tool: 'claude_code' | 'codex'
  startedHere: boolean
  hasGap: boolean
  rerouted: boolean
  events: WorklogTranscriptEvent[]
}

type EligibilityFailure = 'incomplete' | 'expired' | 'settling' | 'destination' | 'unconfirmed' | 'too_many_batches'

export type WorklogTranscriptEligibility =
  | { eligible: true; batchIds: string[]; destination?: WorklogDestination }
  | { eligible: false; reason: EligibilityFailure }

function completeTurns(evidence: WorklogTranscriptEvidence, promptCount: number, now: number): boolean {
  const ids = new Set<string>()
  const turnIds = new Set<string>()
  let previousTime = -Infinity
  let currentPrompt: WorklogTranscriptEvent | undefined
  let prompts = 0
  for (const event of evidence.events) {
    if (!UUID_V7.test(event.eventId) || ids.has(event.eventId) ||
        !Number.isFinite(event.occurredAt) || event.occurredAt < previousTime || event.occurredAt > now ||
        event.textMissing) return false
    ids.add(event.eventId)
    previousTime = event.occurredAt
    if (event.kind === 'prompt') {
      if (currentPrompt) return false
      if (evidence.tool === 'codex') {
        if (!event.turnId || turnIds.has(event.turnId)) return false
        turnIds.add(event.turnId)
      }
      currentPrompt = event
      prompts++
    } else if (event.kind === 'final') {
      if (!currentPrompt || (evidence.tool === 'codex' && currentPrompt.turnId !== event.turnId)) return false
      currentPrompt = undefined
    } else return false
  }
  return currentPrompt === undefined && prompts > 0 && prompts === promptCount
}

/** Evaluate an ordered snapshot of local hook events and positively confirmed batch receipts. */
export function getWorklogTranscriptEligibility(
  evidence: WorklogTranscriptEvidence, origin: string, transcriptPromptCount: number, now: number,
): WorklogTranscriptEligibility {
  if (evidence.startedHere !== true || evidence.hasGap !== false || evidence.rerouted !== false ||
      !Number.isFinite(now) || !completeTurns(evidence, transcriptPromptCount, now)) {
    return { eligible: false, reason: 'incomplete' }
  }
  const firstEvent = evidence.events[0]
  const finalEvent = evidence.events[evidence.events.length - 1]
  if (now - firstEvent.occurredAt > MAX_SESSION_AGE_MS) return { eligible: false, reason: 'expired' }
  if (now - finalEvent.occurredAt < MIN_SETTLE_MS) return { eligible: false, reason: 'settling' }

  const expected = firstEvent.destination
  if (expected?.visibility !== 'internal') return { eligible: false, reason: 'destination' }
  const batchIds = new Set<string>()
  for (const { destination, receipt } of evidence.events) {
    if (destination?.visibility !== expected.visibility ||
        destination.subjectTenantCode !== expected.subjectTenantCode ||
        destination.subjectProjectCode !== expected.subjectProjectCode) return { eligible: false, reason: 'destination' }
    if (!receipt || receipt.origin !== origin || receipt.status !== 'ingested' ||
        receipt.skippedCount !== 0 || !UUID_V7.test(receipt.batchId)) return { eligible: false, reason: 'unconfirmed' }
    batchIds.add(receipt.batchId)
    if (batchIds.size > MAX_BATCH_IDS) return { eligible: false, reason: 'too_many_batches' }
  }
  return { eligible: true, batchIds: [...batchIds], ...(expected.subjectTenantCode ? { destination: expected } : {}) }
}
