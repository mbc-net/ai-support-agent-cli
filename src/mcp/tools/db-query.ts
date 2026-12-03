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

// Structural separators differ from PostgreSQL's dollar-quote identifier rules below.
const SQL_SEPARATOR = /[\s\u0085\u180E\u200B-\u200D\u2060]/
const SQL_IDENTIFIER_START = /[A-Za-z_\u0080-\uFFFF]/
const SQL_IDENTIFIER_ASCII_PART = /[A-Za-z0-9_]/
const SQL_DIGIT = /[0-9]/
const WRITE_KEYWORDS = new Set(['INSERT', 'UPDATE', 'DELETE'])
const INSERT_MODIFIERS = new Set(['LOW_PRIORITY', 'DELAYED', 'HIGH_PRIORITY', 'IGNORE'])

type SqlToken = { value: string; precededByDollar: boolean; asciiWhitespaceBefore: boolean }

/** Fold only ASCII letters; Unicode identifier characters must remain unchanged. */
function uppercaseSqlKeywords(text: string): string {
  return text.replace(/[a-z]+/g, (ascii) => ascii.toUpperCase())
}

/** Scan normalized SQL once, preserving whole identifiers and engine-specific numeric boundaries. */
function tokenizeSql(text: string, engine?: DbCredentials['engine']): SqlToken[] {
  const tokens: SqlToken[] = []
  const dollarInIdentifier = engine === 'mysql' || engine === 'postgresql'
  const isDigit = (index: number): boolean => index < text.length && SQL_DIGIT.test(text[index])
  const isIdentifierPart = (index: number): boolean => {
    if (index >= text.length) return false
    const char = text[index]
    return SQL_IDENTIFIER_ASCII_PART.test(char)
      || (char.charCodeAt(0) >= 0x80 && !SQL_SEPARATOR.test(char))
      || (dollarInIdentifier && char === '$')
  }

  let index = 0
  let previousEnd = 0
  while (index < text.length) {
    if (SQL_SEPARATOR.test(text[index])) {
      index++
      continue
    }
    const start = index
    if (isDigit(index) || (text[index] === '.' && isDigit(index + 1))) {
      while (isDigit(index)) index++
      let hasDecimalOrExponent = false
      if (text[index] === '.') {
        hasDecimalOrExponent = true
        index++
        while (isDigit(index)) index++
      }
      if (text[index] === 'e' || text[index] === 'E') {
        let exponent = index + 1
        if (text[exponent] === '+' || text[exponent] === '-') exponent++
        if (isDigit(exponent)) {
          hasDecimalOrExponent = true
          index = exponent + 1
          while (isDigit(index)) index++
        }
      }
      // MySQL integer-prefixed names (1INTO, 0xAUNION) are identifiers.
      if (engine === 'mysql' && !hasDecimalOrExponent) {
        while (isIdentifierPart(index)) index++
      }
    } else if (SQL_IDENTIFIER_START.test(text[index]) || (engine === 'mysql' && text[index] === '$')) {
      index++
      while (isIdentifierPart(index)) index++
    } else {
      index++
    }
    const token = text.slice(start, index)
    // SQL keywords are ASCII; Unicode identifier letters must not fold into keywords.
    tokens.push({
      value: uppercaseSqlKeywords(token),
      precededByDollar: start > 0 && text[start - 1] === '$',
      asciiWhitespaceBefore: /^[ \t\r\n\f\v]+$/.test(text.slice(previousEnd, start)),
    })
    previousEnd = index
  }
  return tokens
}

/** Skip only opening parentheses before the first statement token. */
function firstStatementToken(tokens: SqlToken[]): string | undefined {
  let index = 0
  while (tokens[index]?.value === '(') index++
  return tokens[index]?.value
}

/** Only a leading INSERT/REPLACE with ASCII whitespace between its tokens may own INTO. */
function hasSelectInto(tokens: SqlToken[]): boolean {
  let insertOrReplace = false
  let atStatementStart = true
  for (const { value: token, precededByDollar, asciiWhitespaceBefore } of tokens) {
    if (atStatementStart && token === '(') continue
    insertOrReplace = insertOrReplace && asciiWhitespaceBefore
    if (token === 'INTO' && !insertOrReplace) return true
    // A dollar-adjacent keyword may belong to an identifier in the actual database.
    insertOrReplace = (atStatementStart && !precededByDollar && (token === 'INSERT' || token === 'REPLACE'))
      || (insertOrReplace && INSERT_MODIFIERS.has(token))
    atStatementStart = false
  }
  return false
}

// PostgreSQL dollar quoting treats all non-ASCII characters, including JS whitespace, as identifier characters.
const PG_IDENTIFIER_CHARACTER = /[A-Za-z0-9_$\u0080-\uFFFF]/
const PG_DOLLAR_TAG_START = '[A-Za-z_\\u0080-\\uFFFF]'
const DOLLAR_QUOTE_DELIMITER = new RegExp(`\\$(?:${PG_DOLLAR_TAG_START}(?:${PG_DOLLAR_TAG_START}|[0-9])*)?\\$`, 'y')

/** Index every possible delimiter, including overlaps and those inside literals or identifiers. */
function lastDollarDelimiterPositions(sql: string): Map<string, number> {
  const positions = new Map<string, number>()
  for (let index = 0; index < sql.length; index++) {
    if (sql[index] !== '$') continue
    DOLLAR_QUOTE_DELIMITER.lastIndex = index
    const delimiter = DOLLAR_QUOTE_DELIMITER.exec(sql)?.[0]
    if (delimiter) {
      positions.set(delimiter, index)
      // The closing $ can also start another tag ($a$b$), so visit it again.
      index += delimiter.length - 2
    }
  }
  return positions
}

/** Classify the first token after leading whitespace, parentheses and comments. */
export function isWriteStatement(sql: string, engine?: DbCredentials['engine']): boolean {
  const statement = sql.replace(/^(?:[\s(]+|\/\*[\s\S]*?\*\/|--[^\r\n]*(?:\r?\n|$)|#[^\r\n]*(?:\r?\n|$))*/, '')
  const firstToken = firstStatementToken(tokenizeSql(statement, engine))
  return firstToken !== undefined && WRITE_KEYWORDS.has(firstToken)
}

/** Remove literals and comments for structural checks; raw guards remain separate. */
function normalizeSqlForStructure(sql: string, backslashEscapes: boolean, dollarQuotes: boolean): { text: string; unterminatedQuote: boolean } {
  const lastDelimiters = dollarQuotes ? lastDollarDelimiterPositions(sql) : new Map<string, number>()
  const unmatchedDelimiters = new Set<string>()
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
    } else if (dollarQuotes && quote === '$' && (index === 0 || !PG_IDENTIFIER_CHARACTER.test(sql[index - 1]))) {
      // Only PostgreSQL supports dollar quotes; MySQL treats dollar signs as identifier characters.
      DOLLAR_QUOTE_DELIMITER.lastIndex = index
      const delimiter = DOLLAR_QUOTE_DELIMITER.exec(sql)?.[0]
      if (delimiter && !unmatchedDelimiters.has(delimiter)) {
        // A Set alone does not bound searches for distinct unmatched tags. The index
        // rules out missing closers first; successful searches skip disjoint SQL spans.
        if (lastDelimiters.get(delimiter)! < index + delimiter.length) {
          unmatchedDelimiters.add(delimiter)
        } else {
          const end = sql.indexOf(delimiter, index + delimiter.length)
          if (end !== -1) index = end + delimiter.length
        }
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

  const upper = uppercaseSqlKeywords(trimmed)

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

  // An unknown engine may be PostgreSQL: reject writes visible under either dollar-quoting interpretation.
  const normalizedStatements = [false, true].flatMap((backslashEscapes) =>
    (engine === undefined ? [false, true] : [engine === 'postgresql']).map((dollarQuotes) => {
      const normalized = normalizeSqlForStructure(trimmed, backslashEscapes, dollarQuotes)
      return { ...normalized, tokens: tokenizeSql(normalized.text, engine) }
    }),
  )
  const writeStatement = isWriteStatement(trimmed, engine)
  if (!writeStatement && normalizedStatements.some(({ tokens }) => tokens.some(({ value }) => WRITE_KEYWORDS.has(value)))) {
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
  const hasIntoClause = normalizedStatements.some(({ tokens }) => hasSelectInto(tokens))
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
  const readOnly = !isWriteStatement(sql, credentials.engine)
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
