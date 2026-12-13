export type RuntimePreflight =
  | { method: 'systemd-executable'; unit: string }
  | {
      method: 'systemd-deployment-files'
      unit: string
      include: string[]
      exclude: string[]
    }

function readPaths(value: unknown): string[] | null {
  if (
    !Array.isArray(value) ||
    value.length > 64 ||
    !value.every(
      (path) =>
        typeof path === 'string' &&
        path.length <= 256 &&
        path
          .split('/')
          .every(
            (part) =>
              part !== '.' && part !== '..' && /^[a-zA-Z0-9._-]+$/.test(part),
          ),
    )
  )
    return null
  return [...new Set<string>(value)].sort()
}

export function readRuntimePreflight(value: unknown): RuntimePreflight | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const { method, unit, include, exclude, ...other } = value as Record<
    string,
    unknown
  >
  if (
    Object.keys(other).length ||
    typeof unit !== 'string' ||
    unit.length > 128 ||
    !/^[a-zA-Z0-9][a-zA-Z0-9@._-]*\.service$/.test(unit)
  )
    return null
  if (
    method === 'systemd-executable' &&
    include === undefined &&
    exclude === undefined
  )
    return { method, unit }
  const included = readPaths(include)
  const excluded = readPaths(exclude)
  if (method !== 'systemd-deployment-files' || !included?.length || !excluded)
    return null
  return { method, unit, include: included, exclude: excluded }
}

export interface RuntimePreflightProof {
  expectedDigest: string
  bootGeneration: string
  expiresAtMs: number
  measurement: RuntimePreflight
}

/** Accept only the bundled callback's terminal document for the single generated task and inventory host. */
export function confirmedTargetPreflightFailure(stdout: string, tag: string, hostname: string): boolean {
  try {
    const plays = JSON.parse(stdout).plays
    if (!Array.isArray(plays) || plays.length !== 1) return false
    const tasks = plays[0]?.tasks
    if (!Array.isArray(tasks) || tasks.length !== 1) return false
    const task = tasks[0]
    if (task?.preflightFailureTag !== tag || !task.hosts || Object.keys(task.hosts).length !== 1 ||
        !Object.prototype.hasOwnProperty.call(task.hosts, hostname)) return false
    const host = task.hosts[hostname]
    return host?.failed === true && host.changed === false && host.skipped === false && !host.unreachable && !host.censored
  } catch {
    return false
  }
}

export function readPreflightProof(value: unknown): RuntimePreflightProof {
  if (!value || typeof value !== 'object')
    throw new Error('Runtime preflight proof is missing')
  const {
    expectedDigest,
    bootGeneration,
    expiresAtMs,
    measurement: input,
  } = value as Record<string, unknown>
  const measurement = readRuntimePreflight(input)
  if (
    !measurement ||
    typeof expectedDigest !== 'string' ||
    !/^sha256:[a-f0-9]{64}$/.test(expectedDigest) ||
    typeof bootGeneration !== 'string' ||
    !/^[a-f0-9]{32}$/.test(bootGeneration) ||
    typeof expiresAtMs !== 'number' ||
    !Number.isSafeInteger(expiresAtMs) ||
    expiresAtMs <= Date.now()
  )
    throw new Error('Runtime preflight proof is invalid or expired')
  return { expectedDigest, bootGeneration, expiresAtMs, measurement }
}
