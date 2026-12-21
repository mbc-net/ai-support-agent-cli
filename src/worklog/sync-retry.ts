import * as fs from 'node:fs'

import { isPlainObject, readSmallJsonFile, syncRetryPath, writeWorklogJson } from './worklog-files'

const MIN_DELAY_MS = 5 * 60 * 1000
const MAX_DELAY_MS = 60 * 60 * 1000
const MAX_ATTEMPTS = 5

interface RetryState {
  origin: string
  attempts: number
  retryAt: number
  clock?: 'server'
}

export class TransientWorklogError extends Error {
  constructor(message: string, readonly retryAfter?: string | null) {
    super(message)
  }
}

export function readWorklogRetry(configDir?: string): RetryState | undefined {
  const result = readSmallJsonFile(syncRetryPath(configDir))
  if (result.status !== 'ok' || !isPlainObject(result.value)) return undefined
  const { origin, attempts, retryAt, clock } = result.value
  if (typeof origin !== 'string' || typeof attempts !== 'number' || !Number.isInteger(attempts) ||
      attempts < 1 || attempts > MAX_ATTEMPTS || typeof retryAt !== 'number' || !Number.isFinite(retryAt)) return undefined
  return { origin, attempts, retryAt, clock: clock === 'server' ? clock : undefined }
}

export function retryAfterMs(value: string | null | undefined, now: number, maxDelay = Number.MAX_SAFE_INTEGER - now): number {
  if (!value) return 0
  const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now
  return Number.isNaN(delay) ? 0 : Math.min(maxDelay, Math.max(0, delay))
}

export function isWorklogRetryPending(retry: RetryState, now: number): boolean {
  return retry.retryAt > now && (retry.clock === 'server' || retry.retryAt - now <= MAX_DELAY_MS)
}

export async function withWorklogRetry(origin: string, now: () => number, attempt: () => Promise<void>, configDir?: string): Promise<void> {
  const saved = readWorklogRetry(configDir)
  const previous = saved?.origin === origin ? saved : undefined
  const startedAt = now()
  if (previous && isWorklogRetryPending(previous, startedAt)) return
  try {
    await attempt()
  } catch (error) {
    if (!(error instanceof TransientWorklogError)) throw error
    const attempts = Math.min((previous?.attempts ?? 0) + 1, MAX_ATTEMPTS)
    const timestamp = now()
    const backoff = Math.min(MAX_DELAY_MS, MIN_DELAY_MS * 2 ** (attempts - 1))
    const retryAt = timestamp + Math.max(backoff, retryAfterMs(error.retryAfter, timestamp))
    writeWorklogJson(syncRetryPath(configDir), { origin, attempts, retryAt, clock: 'server' })
    throw error
  }
  if (saved) fs.rmSync(syncRetryPath(configDir), { force: true })
}
