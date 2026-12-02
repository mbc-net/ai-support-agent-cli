import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'

import { ApiClient } from '../../api-client'
import { DB_CONNECT_TIMEOUT_MS } from '../../constants'
import type { DbCredentials, SshCredentials } from '../../types'
import { openSsmTunnel } from './db-ssm-tunnel'
import { type DbTunnel, type TunnelTarget, openSshTunnel } from './db-tunnel'
import { mcpErrorResponse, mcpJsonResponse, withMcpErrorHandling } from './mcp-response'

/** コメントインジェクション検出パターン */
const COMMENT_PATTERNS = ['--', '/*', '*/', '#']

/**
 * SQL文字列リテラル（シングル・ダブルクォート）を除去する。
 * コメントパターン検査前に適用することで、文字列リテラル内の '--' 等の誤検知を防ぐ。
 */
function stripStringLiterals(sql: string): string {
  return sql
    .replace(/'(?:[^'\\]|\\.)*'/g, "''")
    .replace(/"(?:[^"\\]|\\.)*"/g, '""')
}

/** 時間ベース・ブラインドSQLインジェクション検出パターン */
const TIME_BASED_PATTERNS: Array<{ pattern: RegExp; name: string }> = [
  { pattern: /\bDBMS_LOCK\.SLEEP\s*\(/i, name: 'DBMS_LOCK.SLEEP' },
  { pattern: /\bPG_SLEEP\s*\(/i, name: 'PG_SLEEP' },
  { pattern: /\bSLEEP\s*\(/i, name: 'SLEEP' },
  { pattern: /\bBENCHMARK\s*\(/i, name: 'BENCHMARK' },
  { pattern: /\bWAITFOR\s+DELAY\b/i, name: 'WAITFOR DELAY' },
]

/** エンコーディングバイパス検出パターン */
const ENCODING_BYPASS_PATTERNS: Array<{ pattern: RegExp; name: string }> = [
  { pattern: /(?<![A-Za-z0-9_$])U&["']/i, name: 'Unicode escape' },
  { pattern: /\b0x[0-9a-fA-F]+\b/, name: 'hex literal' },
  { pattern: /\bCONVERT\s*\(/i, name: 'CONVERT' },
  { pattern: /\bUNHEX\s*\(/i, name: 'UNHEX' },
]

/** ファイルシステム・システムアクセス検出パターン */
const FILE_SYSTEM_PATTERNS: Array<{ pattern: RegExp; name: string }> = [
  { pattern: /\bLOAD\s+DATA\b/i, name: 'LOAD DATA' },
  { pattern: /\bINTO\s+OUTFILE\b/i, name: 'INTO OUTFILE' },
  { pattern: /\bINTO\s+DUMPFILE\b/i, name: 'INTO DUMPFILE' },
  { pattern: /\bxp_cmdshell\b/i, name: 'xp_cmdshell' },
  { pattern: /\bxp_regread\b/i, name: 'xp_regread' },
  { pattern: /\bsp_executesql\b/i, name: 'sp_executesql' },
]

/** サブクエリ最大ネスト深度 */
const MAX_SUBQUERY_DEPTH = 3

/** Classify the first keyword after leading whitespace, parentheses and comments. */
export function isWriteStatement(sql: string): boolean {
  const statement = sql.replace(/^(?:[\s(]+|\/\*[\s\S]*?\*\/|--[^\r\n]*(?:\r?\n|$)|#[^\r\n]*(?:\r?\n|$))*/, '')
  return /^(?:INSERT|UPDATE|DELETE)\b/i.test(statement)
}

/** Remove literals and comments for structural checks; raw guards remain separate. */
function normalizeSqlForStructure(sql: string, backslashEscapes: boolean, dollarQuotes: boolean): { text: string; unterminatedQuote: boolean } {
  let normalized = ''
  let index = 0
  while (index < sql.length) {
    const start = index
    const quote = sql[index]
    if (quote === "'" || quote === '"' || quote === '`') {
      let closed = false
      index++
      while (index < sql.length) {
        if (backslashEscapes && sql[index] === '\\') {
          index += 2
        } else if (sql[index] === quote) {
          index++
          if (sql[index] !== quote) {
            closed = true
            break
          }
          index++
        } else {
          index++
        }
      }
      // Preserve the tail so an unterminated quote cannot conceal an INTO clause.
      if (!closed) return { text: normalized + sql.slice(start), unterminatedQuote: true }
    } else if (sql.startsWith('--', index) || quote === '#') {
      while (index < sql.length && !/[\r\n]/.test(sql[index])) index++
    } else if (sql.startsWith('/*', index)) {
      let depth = 1
      index += 2
      while (index < sql.length && depth > 0) {
        if (sql.startsWith('/*', index)) {
          depth++
          index += 2
        } else if (sql.startsWith('*/', index)) {
          depth--
          index += 2
        } else {
          index++
        }
      }
    } else if (dollarQuotes && quote === '$' && (index === 0 || !/[A-Za-z0-9_$\u0080-\uFFFF]/.test(sql[index - 1]))) {
      // Only PostgreSQL supports dollar quotes; MySQL treats dollar signs as identifier characters.
      const delimiter = sql.slice(index).match(/^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/)?.[0]
      if (delimiter) {
        const end = sql.indexOf(delimiter, index + delimiter.length)
        if (end !== -1) index = end + delimiter.length
      }
    }
    if (index > start) {
      normalized += ' '
    } else {
      normalized += sql[index++]
    }
  }
  return { text: normalized, unterminatedQuote: false }
}

/** Validate SQL with write permissions and the connection engine's quoting rules. */
export function validateSql(
  sql: string,
  writePermissions?: { insert: boolean; update: boolean; delete: boolean },
  engine?: DbCredentials['engine'],
): { valid: boolean; error?: string } {
  const trimmed = sql.trim()
  if (!trimmed) {
    return { valid: false, error: 'SQL query is empty' }
  }

  const upper = trimmed.toUpperCase()

  // コメントインジェクション検出（最優先）
  // 文字列リテラルを除去してからチェックすることで、リテラル内の '--' 等の誤検知を防ぐ
  const stripped = stripStringLiterals(trimmed)
  for (const pattern of COMMENT_PATTERNS) {
    if (stripped.includes(pattern)) {
      return { valid: false, error: 'SQL comments are not allowed' }
    }
  }

  // 複数ステートメント検出（末尾セミコロンは許可）
  const withoutTrailingSemicolon = trimmed.replace(/;\s*$/, '')
  if (withoutTrailingSemicolon.includes(';')) {
    return { valid: false, error: 'Multiple SQL statements are not allowed' }
  }

  // DDLは常に禁止（EXEC/EXECUTE追加）
  const ddlKeywords = ['DROP', 'TRUNCATE', 'ALTER', 'CREATE', 'GRANT', 'REVOKE', 'UNION', 'EXEC', 'EXECUTE']
  for (const keyword of ddlKeywords) {
    const regex = new RegExp(`(?<![A-Z_])${keyword}(?![A-Z_])`)
    if (regex.test(upper)) {
      return { valid: false, error: `Forbidden SQL operation: ${keyword}` }
    }
  }

  const normalizedStatements = [false, true].map((backslashEscapes) =>
    normalizeSqlForStructure(trimmed, backslashEscapes, engine === 'postgresql'),
  )
  const writeStatement = isWriteStatement(trimmed)
  if (!writeStatement && normalizedStatements.some(({ text }) => /\b(?:INSERT|UPDATE|DELETE)\b/i.test(text))) {
    return {
      valid: false,
      error: 'Data-modifying statements (including SELECT ... FOR UPDATE and CTE writes) must start with INSERT, UPDATE or DELETE',
    }
  }

  // Check permissions for first-keyword writes; literals do not classify reads as writes.
  const dmlChecks: Array<{ keyword: string; permission: boolean }> = [
    { keyword: 'INSERT', permission: writePermissions?.insert === true },
    { keyword: 'UPDATE', permission: writePermissions?.update === true },
    { keyword: 'DELETE', permission: writePermissions?.delete === true },
  ]
  for (const { keyword, permission } of dmlChecks) {
    const regex = new RegExp(`(?<![A-Z_])${keyword}(?![A-Z_])`)
    if (writeStatement && regex.test(upper) && !permission) {
      return { valid: false, error: `Forbidden SQL operation: ${keyword}` }
    }
  }

  // 時間ベース・ブラインドSQLインジェクション検出
  for (const { pattern, name } of TIME_BASED_PATTERNS) {
    if (pattern.test(trimmed)) {
      return { valid: false, error: `Dangerous function detected: ${name}` }
    }
  }

  // エンコーディングバイパス検出
  for (const { pattern, name } of ENCODING_BYPASS_PATTERNS) {
    if (pattern.test(trimmed)) {
      return { valid: false, error: `Encoding bypass detected: ${name}` }
    }
  }

  // ファイルシステム・システムアクセス検出
  for (const { pattern, name } of FILE_SYSTEM_PATTERNS) {
    if (pattern.test(trimmed)) {
      return { valid: false, error: `Dangerous operation detected: ${name}` }
    }
  }

  // Check both escape interpretations so neither can hide an INTO clause (§17.7).
  const hasIntoClause = normalizedStatements.some(({ text }) => {
    const withoutInsertInto = text.replace(
      /\b(?:INSERT|REPLACE)\s+(?:(?:LOW_PRIORITY|DELAYED|HIGH_PRIORITY|IGNORE)\s+)*INTO\b/gi,
      ' ',
    )
    return /\bINTO\b/i.test(withoutInsertInto)
  })
  if (hasIntoClause) {
    return { valid: false, error: 'Forbidden SQL operation: SELECT INTO' }
  }
  // Reject unclosed quotes only when neither escape interpretation closes them.
  if (normalizedStatements.every(({ unterminatedQuote }) => unterminatedQuote)) {
    return { valid: false, error: 'Unterminated SQL quote' }
  }
  // Keep checking raw SQL, including literals, for dblink and other guards (J25).
  if (/dblink/i.test(trimmed)) {
    return { valid: false, error: 'Dangerous function detected: dblink' }
  }

  // サブクエリ深度制限
  const selectCount = (upper.match(/\bSELECT\b/g) || []).length
  if (selectCount > MAX_SUBQUERY_DEPTH + 1) {
    return { valid: false, error: `Subquery nesting too deep (max ${MAX_SUBQUERY_DEPTH} levels)` }
  }

  // 許可される先頭キーワード（SHOW/DESCRIBE追加）
  const allowedStarts = ['SELECT', 'WITH', 'EXPLAIN', 'SHOW', 'DESCRIBE', 'DESC']
  if (writePermissions?.insert) allowedStarts.push('INSERT')
  if (writePermissions?.update) allowedStarts.push('UPDATE')
  if (writePermissions?.delete) allowedStarts.push('DELETE')

  const startsWithAllowed = allowedStarts.some((kw) => upper.startsWith(kw))
  if (!startsWithAllowed) {
    const allowed = allowedStarts.join(', ')
    return { valid: false, error: `Only ${allowed} statements are allowed` }
  }

  return { valid: true }
}

/**
 * MySQL SSL設定を構築する
 * @see https://dev.mysql.com/doc/refman/8.0/en/using-encrypted-connections.html
 */
function buildMysqlSslConfig(
  credentials: DbCredentials,
): boolean | Record<string, unknown> {
  const mode = credentials.ssl?.mode
  if (!mode || mode === 'disabled') return false
  if (mode === 'preferred') return { rejectUnauthorized: false }
  if (mode === 'required') return { rejectUnauthorized: false }
  if (mode === 'verify_ca') return { rejectUnauthorized: true }
  if (mode === 'verify_identity') return { rejectUnauthorized: true }
  return false
}

/**
 * PostgreSQL SSL設定を構築する
 * @see https://www.postgresql.org/docs/current/libpq-ssl.html
 */
function buildPgSslConfig(
  credentials: DbCredentials,
): boolean | Record<string, unknown> {
  const mode = credentials.ssl?.mode
  if (mode) {
    if (mode === 'disable') return false
    if (mode === 'allow' || mode === 'prefer') return { rejectUnauthorized: false }
    if (mode === 'require') return { rejectUnauthorized: false }
    if (mode === 'verify-ca' || mode === 'verify-full') return { rejectUnauthorized: true }
    return false
  }
  // 後方互換: ssl未設定の場合、localhostならSSLなし、それ以外はSSL有効（証明書検証なし）
  const isLocalHost = credentials.host === 'localhost' || credentials.host === '127.0.0.1'
  return isLocalHost ? false : { rejectUnauthorized: false }
}

/** DB接続を作成してクエリを実行する */
export async function executeQuery(
  credentials: DbCredentials,
  sql: string,
): Promise<unknown[]> {
  // Phase 0 preserves autocommit for existing permitted DML writes.
  const readOnly = !isWriteStatement(sql)
  if (credentials.engine === 'mysql') {
    const mysql2 = await import('mysql2/promise')
    const sslConfig = buildMysqlSslConfig(credentials)
    const connectionOptions: Record<string, unknown> = {
      host: credentials.host,
      port: credentials.port,
      user: credentials.user,
      password: credentials.password,
      database: credentials.database,
      connectTimeout: DB_CONNECT_TIMEOUT_MS,
      multipleStatements: false,
    }
    if (sslConfig) {
      connectionOptions.ssl = sslConfig
    }
    const connection = await mysql2.createConnection(connectionOptions)
    try {
      try {
        if (readOnly) await connection.query('START TRANSACTION READ ONLY')
        const [rows] = await connection.query(sql)
        return rows as unknown[]
      } finally {
        if (readOnly) {
          try {
            await connection.query('ROLLBACK')
          } catch {
            // The dedicated connection is closed below; preserve the query outcome.
          }
        }
      }
    } finally {
      await connection.end()
    }
  }

  if (credentials.engine === 'postgresql') {
    const { Client } = await import('pg')
    const sslConfig = buildPgSslConfig(credentials)
    const client = new Client({
      host: credentials.host,
      port: credentials.port,
      user: credentials.user,
      password: credentials.password,
      database: credentials.database,
      connectionTimeoutMillis: DB_CONNECT_TIMEOUT_MS,
      ssl: sslConfig,
    })
    try {
      await client.connect()
      try {
        if (readOnly) {
          await client.query('BEGIN READ ONLY')
        }
        // pg supports queryMode at runtime; @types/pg omits it from QueryConfig.
        const readQuery = { text: sql, queryMode: 'extended' } as const
        const result = readOnly
          ? await client.query(readQuery)
          : await client.query(sql)
        return result.rows
      } finally {
        if (readOnly) {
          try {
            await client.query('ROLLBACK')
          } catch {
            // The dedicated connection is closed below; preserve the query outcome.
          }
        }
      }
    } finally {
      await client.end()
    }
  }

  if (credentials.engine === 'mssql') {
    throw new Error('MSSQL is not yet supported for direct queries. Configure a supported database engine.')
  }

  throw new Error(`Unsupported database engine: ${credentials.engine}`)
}

/**
 * Open the tunnel appropriate for the resolved SSH credential's transport.
 *
 * Both branches return the same `DbTunnel` (`{ host, port, close }`) shape so
 * the caller stays transport-agnostic:
 *  - `'ssm'`: `aws ssm start-session` local port forward (`openSsmTunnel`).
 *    Requires instanceId/region/awsCredentials; フォールバック禁止 — missing
 *    fields are a hard error, never a silent plain-SSH fallback.
 *  - `'tailscale'`: not supported for DB tunneling (hard error).
 *  - `'ssh'` / undefined: plain SSH local port forward (`openSshTunnel`).
 *  - any other value: hard error. フォールバック禁止 — an unrecognized transport
 *    must never silently fall back to the plain-SSH path (same discipline as
 *    `isSupportedSshAuthType`). `connectionType` arrives over the network, so it
 *    is validated at runtime even though the type restricts it.
 */
function openTunnelForCredential(
  cred: SshCredentials,
  target: TunnelTarget,
): Promise<DbTunnel> {
  const connectionType: string | undefined = cred.connectionType
  if (
    connectionType !== undefined &&
    connectionType !== 'ssh' &&
    connectionType !== 'ssm' &&
    connectionType !== 'tailscale'
  ) {
    throw new Error(
      `Unsupported SSH connectionType for DB tunneling: ${JSON.stringify(connectionType)}`,
    )
  }

  if (cred.connectionType === 'ssm') {
    if (!cred.instanceId || !cred.region || !cred.awsCredentials) {
      throw new Error(
        'SSM DB tunnel requires instanceId, region, and awsCredentials from the SSH credential response',
      )
    }
    return openSsmTunnel({
      instanceId: cred.instanceId,
      region: cred.region,
      awsCredentials: cred.awsCredentials,
      target,
    })
  }

  if (cred.connectionType === 'tailscale') {
    throw new Error('Tailscale SSH hosts are not supported for DB tunneling')
  }

  return openSshTunnel(cred, target)
}

/**
 * Execute a query against `credentials`, transparently routing through an SSH
 * (plain or SSM) tunnel when `credentials.ssh` is set.
 *
 * When tunneled: resolves the SSH credential (`apiClient.getSshCredentials`),
 * opens a local port forward to the DB host/port (plain SSH or SSM depending on
 * the credential's `connectionType`), connects mysql2/pg to the forwarded
 * `127.0.0.1:<localPort>` endpoint (all other connection fields —
 * user/password/database/ssl — unchanged), and always closes the tunnel in a
 * `finally`. When `ssh` is absent, connects directly as before.
 */
export async function executeQueryWithTunnel(
  apiClient: ApiClient,
  credentials: DbCredentials,
  sql: string,
): Promise<unknown[]> {
  if (!credentials.ssh?.hostId) {
    return executeQuery(credentials, sql)
  }

  const cred = await apiClient.getSshCredentials(credentials.ssh.hostId)
  const tunnel = await openTunnelForCredential(cred, { host: credentials.host, port: credentials.port })
  try {
    return await executeQuery({ ...credentials, host: tunnel.host, port: tunnel.port }, sql)
  } finally {
    await tunnel.close()
  }
}

/** db_query ツールを MCP サーバーに登録する */
export function registerDbQueryTool(server: McpServer, apiClient: ApiClient): void {
  server.tool(
    'db_query',
    'Execute a SQL query on a project database. Supports SELECT, INSERT, UPDATE, and DELETE. Write operations (INSERT/UPDATE/DELETE) are allowed when the database connection has the corresponding write permissions configured. DDL operations are always forbidden. Submit the SQL directly — permission checks are handled server-side.',
    {
      name: z.string().describe('Database connection name (e.g. "MAIN", "READONLY")'),
      sql: z.string().describe('SQL query to execute (SELECT, INSERT, UPDATE, DELETE)'),
    },
    async ({ name, sql }) => withMcpErrorHandling(async () => {
      // Get credentials from API (includes writePermissions)
      const credentials = await apiClient.getDbCredentials(name)

      // Validate SQL with write permissions and the connection engine.
      const validation = validateSql(sql, credentials.writePermissions, credentials.engine)
      if (!validation.valid) {
        return mcpErrorResponse(validation.error!)
      }

      // Execute query (opens a plain SSH tunnel first when configured)
      const rows = await executeQueryWithTunnel(apiClient, credentials, sql)

      // Format result
      return mcpJsonResponse(rows)
    }),
  )
}
