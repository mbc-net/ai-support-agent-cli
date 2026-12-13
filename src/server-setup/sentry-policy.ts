/** Shared contract: keep API and agent copies identical. Run only after task guard. */
export const SENTRY_CAPABILITY = 'server_setup_sentry_v1'
/** Required to dispatch `upgrade` / `restore` (version catalog, pre-upgrade backups, OIDC plugin). */
export const SENTRY_UPGRADE_CAPABILITY = 'server_setup_sentry_upgrade_v1'
export const SENTRY_OPERATIONS = [
  'install',
  'upgrade',
  'restore',
  'verify',
  'diagnose',
  'stop',
] as const
export type SentryOperation = (typeof SENTRY_OPERATIONS)[number]
/** Operations that run the supervised installer and must report their own run id. */
export const SENTRY_MUTATING_OPERATIONS: readonly SentryOperation[] = [
  'install',
  'upgrade',
  'restore',
]
/** Operations allowed while the host is unsettled (restore is the way out of a failed upgrade). */
export const SENTRY_RECOVERY_OPERATIONS: readonly SentryOperation[] = [
  'diagnose',
  'stop',
  'restore',
]
/** Operations with the extended time limits below. */
export const SENTRY_LONG_OPERATIONS: readonly SentryOperation[] = [
  'upgrade',
  'restore',
]
/**
 * Agent hard cap for one `upgrade` / `restore` run (Ansible). The VPS unit allows 120 min and
 * Ansible polls for 130 min. The API accepts the result until this cap + 20 min, reaps the
 * execution after 3 h, and issues 180 min ECS one-shot tokens.
 */
export const SENTRY_LONG_OPERATION_TIMEOUT_MS = 140 * 60 * 1000
/**
 * Ordered, commit-pinned getsentry/self-hosted releases (mirror of CATALOG in the role's
 * sentry_setup.py). A `hardStop` entry can never be skipped by one upgrade.
 */
export const SENTRY_VERSION_CATALOG: readonly {
  version: string
  commit: string
  hardStop: boolean
}[] = [
  {
    version: '26.9.0',
    commit: '667094ad0b11bb27e6380fc757754c66516b59b4',
    hardStop: false,
  },
  {
    version: '26.10.0',
    commit: '5f84986651b3c4af1910e1af731d0132f5c7043d',
    hardStop: false,
  },
  {
    version: '26.10.1',
    commit: '192a826421decd7f8ce6673bb9a299737d0d6916',
    hardStop: false,
  },
  {
    version: '26.11.0',
    commit: 'ed4000de385bcd8393f588b28bd320d512b2f165',
    hardStop: false,
  },
]
const BACKUP_ID = /^[A-Za-z0-9-]{1,80}$/

export interface SentryInspection {
  operation: SentryOperation
  targetVersion?: string
  restoreBackup?: string
  /** True when any `sentry_oidc_*` variable is set (needs the upgrade-capable role). */
  oidc?: boolean
}

export function isSentryLongOperation(
  operation: string | null | undefined,
): boolean {
  return (SENTRY_LONG_OPERATIONS as readonly string[]).includes(operation ?? '')
}

/**
 * Whether the run needs an agent that bundles the catalog/backup/OIDC role
 * ({@link SENTRY_UPGRADE_CAPABILITY}): upgrade, restore, or any use of the new variables.
 */
export function requiresSentryUpgradeCapability(
  inspection: SentryInspection | null,
): boolean {
  return Boolean(
    inspection &&
    (isSentryLongOperation(inspection.operation) ||
      inspection.targetVersion ||
      inspection.oidc),
  )
}

function isCatalogVersion(value: unknown): value is string {
  return SENTRY_VERSION_CATALOG.some((entry) => entry.version === value)
}

export function inspectSentryTasks(
  tasks: readonly Record<string, unknown>[],
): SentryInspection | null {
  const matches = tasks.filter((task) => {
    const role = task['ansible.builtin.include_role'] ?? task.include_role
    return (
      role &&
      typeof role === 'object' &&
      (role as { name?: unknown }).name === 'sentry'
    )
  })
  if (!matches.length) return null
  if (matches.length !== 1)
    throw new Error('Sentry may occur only once per execution')
  const vars = matches[0].vars as Record<string, unknown> | undefined
  const operation = vars?.sentry_operation ?? 'install'
  if (!(SENTRY_OPERATIONS as readonly unknown[]).includes(operation)) {
    throw new Error(
      'sentry_operation must be a literal install, upgrade, restore, verify, diagnose or stop',
    )
  }
  if (operation !== 'install' && tasks.length !== 1)
    throw new Error(
      'Sentry upgrade, restore, recovery and verification must run alone',
    )
  const target = vars?.sentry_target_version
  const hasTarget = target !== undefined && target !== ''
  if (
    (operation === 'upgrade' || hasTarget) &&
    (!['install', 'upgrade'].includes(operation as string) ||
      !isCatalogVersion(target))
  ) {
    throw new Error(
      'sentry_target_version must be a literal catalog version (' +
        SENTRY_VERSION_CATALOG.map((entry) => entry.version).join(', ') +
        ') and is accepted only by install and upgrade',
    )
  }
  const backup = vars?.sentry_restore_backup
  const hasBackup = backup !== undefined && backup !== ''
  if (
    (operation === 'restore' || hasBackup) &&
    (operation !== 'restore' ||
      typeof backup !== 'string' ||
      !BACKUP_ID.test(backup))
  ) {
    throw new Error(
      'sentry_restore_backup must be a literal backup id (the upgrade execution id) and is accepted only by restore',
    )
  }
  const oidc = Object.keys(vars ?? {}).some((name) =>
    name.startsWith('sentry_oidc_'),
  )
  return {
    operation: operation as SentryOperation,
    ...(hasTarget ? { targetVersion: target as string } : {}),
    ...(hasBackup ? { restoreBackup: backup as string } : {}),
    ...(oidc ? { oidc: true } : {}),
  }
}
