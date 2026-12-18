import os from 'os'

import { CLI_FLAG_VERBOSE } from '../constants'
import { markWorklogDisabled } from '../worklog/agent-run-marker'

/** CLAUDECODE / CLAUDE_CODE_* 環境変数を除外した env を構築
 *  ただし CLAUDE_CODE_OAUTH_TOKEN は認証に必要なため保持する
 *  プロセス生存中は結果不変のためキャッシュする */
let cachedCleanEnv: Record<string, string> | null = null

export function buildCleanEnv(): Record<string, string> {
  if (cachedCleanEnv) return { ...cachedCleanEnv }
  const cleanEnv: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (key === 'CLAUDECODE' || (key.startsWith('CLAUDE_CODE_') && key !== 'CLAUDE_CODE_OAUTH_TOKEN')) continue
    if (value !== undefined) cleanEnv[key] = value
  }
  // AI tool runs (chat / commands / Codex / E2E) are agent runs. Set the
  // work-log marker explicitly so it holds even for a process.env that never
  // went through startAgent (see worklog/agent-run-marker).
  markWorklogDisabled(cleanEnv)
  cachedCleanEnv = cleanEnv
  return { ...cleanEnv }
}

/** テスト用のキャッシュリセット */
export function _resetCleanEnvCache(): void {
  cachedCleanEnv = null
}

/** Claude CLI の引数配列を構築 */
export function buildClaudeArgs(
  message: string,
  options?: {
    allowedTools?: string[]
    tools?: string[]
    addDirs?: string[]
    locale?: string
    mcpConfigPath?: string
    systemPrompt?: string
    model?: string
    pluginDir?: string
    /**
     * `--mcp-config` を渡さないだけでは Claude Code CLI のプロジェクト/ユーザー
     * レベルの MCP 自動読み込みを防げない。true の場合 `--strict-mcp-config` を
     * 付与し、MCP サーバーが一切読み込まれないことを保証する
     * （Slack Marketplace の「読み取り専用ツールのみ許可」という設計意図が
     * MCP 経由で回避されるのを防ぐ）。
     */
    strictMcpConfig?: boolean
  },
): string[] {
  const args = ['-p', '--output-format', 'stream-json', CLI_FLAG_VERBOSE]
  if (options?.tools !== undefined) {
    args.push('--tools', options.tools.join(','))
  }
  if (options?.pluginDir) {
    args.push('--plugin-dir', options.pluginDir)
  }
  // モデルは呼び出し側（runClaudeCode）で「JSON設定 > env > デフォルト」の
  // 優先順位に基づき解決済みの値を渡す。ここでは渡された値があれば付与し、
  // 未指定（undefined / 空文字）なら付けない（CLI に ANTHROPIC_MODEL env を
  // 尊重させるため）。
  const model = options?.model?.trim()
  if (model) {
    args.push('--model', model)
  }
  if (options?.allowedTools?.length) {
    for (const tool of options.allowedTools) {
      args.push('--allowedTools', tool)
    }
  }
  if (options?.addDirs?.length) {
    for (const dir of options.addDirs) {
      const resolved = dir.replace(/^~/, os.homedir())
      args.push('--add-dir', resolved)
    }
  }
  if (options?.mcpConfigPath) {
    args.push('--mcp-config', options.mcpConfigPath)
  }
  if (options?.strictMcpConfig) {
    args.push('--strict-mcp-config')
  }
  // システムプロンプトを構築: 言語設定 + サーバー設定 + file_upload 指示
  const promptParts: string[] = []
  if (options?.locale) {
    promptParts.push(options.locale === 'ja'
      ? 'Always respond in Japanese. Use Japanese for all explanations and communications.'
      : 'Always respond in English. Use English for all explanations and communications.')
  }
  if (options?.systemPrompt) {
    promptParts.push(options.systemPrompt)
  }
  if (options?.mcpConfigPath) {
    promptParts.push([
      'CRITICAL FILE DELIVERY RULE:',
      'When you create or modify a file using the Write tool, the user CANNOT see or download the file unless you upload it.',
      'You MUST call the mcp__ai-support-agent__file_upload tool AFTER every Write tool call.',
      'Required parameters for file_upload:',
      '- filePath: the absolute path of the file you just wrote',
      '- filename: the display name (e.g., "mbc-logo.svg")',
      '- conversationId: from <message_metadata> in the user message',
      '- messageId: from <message_metadata> in the user message',
      '- projectCode: from <message_metadata> in the user message',
      'If you skip the upload, the file is invisible to the user. Always upload.',
    ].join('\n'))
  }
  if (promptParts.length > 0) {
    args.push('--append-system-prompt', promptParts.join('\n\n'))
  }
  args.push(message)
  return args
}
