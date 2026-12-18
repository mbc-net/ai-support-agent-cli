import os from 'os'

import { ERR_CLAUDE_CLI_NOT_FOUND, ENV_VARS, LOG_STDERR_ON_FAILURE_LIMIT } from '../../src/constants'
import { ERR_CLAUDE_AUTH_FAILED, ERR_CLAUDE_USAGE_LIMIT_REACHED, buildClaudeArgs, buildCleanEnv, _resetCleanEnvCache, formatClaudeExitError, isClaudeUsageLimitError, parseFileUploadResult, processStreamJsonLine, runClaudeCode } from '../../src/commands/claude-code-runner'
import { logger } from '../../src/logger'
import { createMockChildProcess } from '../helpers/mock-factory'

jest.mock('../../src/logger')

jest.mock('child_process', () => ({
  spawn: jest.fn(),
}))

jest.mock('../../src/commands/plugin-dir')

// runClaudeCode() は spawn() 前に ensureClaudeJsonIntegrity() / ensureClaudeJsonOAuthAccount()
// を実行し、実 os.homedir() の ~/.claude.json に触れうる。本ファイルの対象は
// サブプロセスの spawn/stream/close ロジックであり、この同期処理自体ではないため
// 丸ごとモックし、開発者の実環境変数（例: シェルに export された CLAUDE_CODE_OAUTH_TOKEN）
// 次第で `npm test` が実ホームディレクトリの ~/.claude.json を書き換えてしまう事故を防ぐ。
jest.mock('../../src/utils/claude-json-oauth-sync', () => ({
  ensureClaudeJsonOAuthAccount: jest.fn(),
}))
jest.mock('../../src/utils/claude-config-validator', () => ({
  ensureClaudeJsonIntegrity: jest.fn(),
}))

/** NDJSON行を作るヘルパー */
function makeAssistantLine(text: string): string {
  return JSON.stringify({
    type: 'assistant',
    message: { content: [{ type: 'text', text }] },
  })
}

function makeToolUseLine(name: string, id: string, input?: Record<string, unknown>): string {
  return JSON.stringify({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', name, id, input }] },
  })
}

function makeResultLine(result: string, usage?: { input_tokens: number; output_tokens: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number }, total_cost_usd?: number): string {
  return JSON.stringify({
    type: 'result',
    subtype: 'success',
    result,
    ...(usage ? { usage } : {}),
    ...(total_cost_usd !== undefined ? { total_cost_usd } : {}),
  })
}

function makeInitLine(): string {
  return JSON.stringify({
    type: 'system',
    subtype: 'init',
    tools: ['Read', 'Write'],
    mcp_servers: [],
  })
}

/**
 * Real captured shape of a claude `--print --output-format stream-json` result
 * on an authentication (401) failure: subtype "success" but is_error true.
 */
function makeErrorResultLine(text: string, apiErrorStatus?: number): string {
  return JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: true,
    ...(apiErrorStatus !== undefined ? { api_error_status: apiErrorStatus } : {}),
    result: text,
    terminal_reason: 'api_error',
  })
}

describe('claude-code-runner', () => {
  describe('buildCleanEnv', () => {
    let originalEnv: NodeJS.ProcessEnv

    beforeEach(() => {
      originalEnv = process.env
      _resetCleanEnvCache()
    })

    afterEach(() => {
      process.env = originalEnv
      _resetCleanEnvCache()
    })

    it('should exclude CLAUDECODE', () => {
      process.env = { CLAUDECODE: '1', HOME: '/home/user' }
      const result = buildCleanEnv()
      expect(result).not.toHaveProperty('CLAUDECODE')
      expect(result).toHaveProperty('HOME', '/home/user')
    })

    it('should exclude CLAUDE_CODE_* variables', () => {
      process.env = { CLAUDE_CODE_SSE_PORT: '1234', CLAUDE_CODE_FOO: 'bar', PATH: '/usr/bin' }
      const result = buildCleanEnv()
      expect(result).not.toHaveProperty('CLAUDE_CODE_SSE_PORT')
      expect(result).not.toHaveProperty('CLAUDE_CODE_FOO')
      expect(result).toHaveProperty('PATH', '/usr/bin')
    })

    it('should keep CLAUDE_CODE_OAUTH_TOKEN', () => {
      process.env = { [ENV_VARS.CLAUDE_CODE_OAUTH_TOKEN]: 'sk-ant-xxx', CLAUDE_CODE_SSE_PORT: '1234', PATH: '/usr/bin' }
      const result = buildCleanEnv()
      expect(result).toHaveProperty(ENV_VARS.CLAUDE_CODE_OAUTH_TOKEN, 'sk-ant-xxx')
      expect(result).not.toHaveProperty('CLAUDE_CODE_SSE_PORT')
      expect(result).toHaveProperty('PATH', '/usr/bin')
    })

    it('should keep other environment variables', () => {
      process.env = { NODE_ENV: 'test', HOME: '/home/user', LANG: 'en_US.UTF-8' }
      const result = buildCleanEnv()
      expect(result).toEqual({
        NODE_ENV: 'test',
        HOME: '/home/user',
        LANG: 'en_US.UTF-8',
        // The work-log marker is always added (see worklog/agent-run-marker).
        [ENV_VARS.WORKLOG_DISABLED]: '1',
      })
    })

    it('should exclude undefined values', () => {
      process.env = { DEFINED: 'yes' }
      const result = buildCleanEnv()
      expect(result).toHaveProperty('DEFINED', 'yes')
      for (const value of Object.values(result)) {
        expect(value).toBeDefined()
      }
    })

    it('should return cached result on subsequent calls', () => {
      process.env = { HOME: '/home/user' }
      const first = buildCleanEnv()
      // Modify process.env — cached result should still be returned
      process.env = { HOME: '/home/other', NEW_VAR: 'new' }
      const second = buildCleanEnv()
      expect(second).toEqual(first)
      expect(second).not.toHaveProperty('NEW_VAR')
    })

    it('should return a copy, not the cached object itself', () => {
      process.env = { HOME: '/home/user' }
      const first = buildCleanEnv()
      first.INJECTED = 'value'
      const second = buildCleanEnv()
      expect(second).not.toHaveProperty('INJECTED')
    })

    it('should refresh after _resetCleanEnvCache', () => {
      process.env = { HOME: '/home/user' }
      buildCleanEnv()
      _resetCleanEnvCache()
      process.env = { HOME: '/home/other' }
      const result = buildCleanEnv()
      expect(result).toHaveProperty('HOME', '/home/other')
    })
  })

  describe('buildClaudeArgs', () => {
    // buildClaudeArgs no longer injects a default --model; the caller (runClaudeCode)
    // resolves the model value based on options.model / env / default.
    const BASE_ARGS = ['-p', '--output-format', 'stream-json', '--verbose']

    it('should return base args + message for basic message', () => {
      const result = buildClaudeArgs('hello')
      expect(result).toEqual([...BASE_ARGS, 'hello'])
    })

    it('should add --allowedTools for each tool', () => {
      const result = buildClaudeArgs('hello', { allowedTools: ['WebFetch', 'WebSearch'] })
      expect(result).toEqual([...BASE_ARGS, '--allowedTools', 'WebFetch', '--allowedTools', 'WebSearch', 'hello'])
    })

    it('should add --add-dir for each directory', () => {
      const result = buildClaudeArgs('hello', { addDirs: ['/tmp/project'] })
      expect(result).toEqual([...BASE_ARGS, '--add-dir', '/tmp/project', 'hello'])
    })

    it('should resolve ~ to homedir in addDirs', () => {
      const result = buildClaudeArgs('hello', { addDirs: ['~/projects/MBC_01'] })
      expect(result).toContain('--add-dir')
      const addDirIdx = result.indexOf('--add-dir')
      expect(result[addDirIdx + 1]).toBe(`${os.homedir()}/projects/MBC_01`)
      expect(result[addDirIdx + 1]).not.toContain('~')
    })

    it('should add --append-system-prompt with Japanese prompt for locale "ja"', () => {
      const result = buildClaudeArgs('hello', { locale: 'ja' })
      expect(result).toContain('--append-system-prompt')
      const promptIdx = result.indexOf('--append-system-prompt')
      expect(result[promptIdx + 1]).toContain('Japanese')
    })

    it('should add --append-system-prompt with English prompt for locale "en"', () => {
      const result = buildClaudeArgs('hello', { locale: 'en' })
      expect(result).toContain('--append-system-prompt')
      const promptIdx = result.indexOf('--append-system-prompt')
      expect(result[promptIdx + 1]).toContain('English')
    })

    it('should not add --append-system-prompt when locale is not provided', () => {
      const result = buildClaudeArgs('hello')
      expect(result).not.toContain('--append-system-prompt')
    })

    it('should not add --allowedTools when array is empty', () => {
      const result = buildClaudeArgs('hello', { allowedTools: [] })
      expect(result).toEqual([...BASE_ARGS, 'hello'])
    })

    it('should not add --add-dir when array is empty', () => {
      const result = buildClaudeArgs('hello', { addDirs: [] })
      expect(result).toEqual([...BASE_ARGS, 'hello'])
    })

    it('should include systemPrompt in --append-system-prompt', () => {
      const result = buildClaudeArgs('hello', { systemPrompt: 'Custom instructions' })
      expect(result).toContain('--append-system-prompt')
      const promptIdx = result.indexOf('--append-system-prompt')
      expect(result[promptIdx + 1]).toContain('Custom instructions')
    })

    it('should combine locale and systemPrompt in single --append-system-prompt', () => {
      const result = buildClaudeArgs('hello', { locale: 'ja', systemPrompt: 'Custom instructions' })
      const promptIdx = result.indexOf('--append-system-prompt')
      const prompt = result[promptIdx + 1]
      expect(prompt).toContain('Japanese')
      expect(prompt).toContain('Custom instructions')
    })

    it('should include file_upload instruction when mcpConfigPath is provided', () => {
      const result = buildClaudeArgs('hello', { mcpConfigPath: '/tmp/mcp.json', locale: 'ja' })
      const promptIdx = result.indexOf('--append-system-prompt')
      const prompt = result[promptIdx + 1]
      expect(prompt).toContain('file_upload')
    })

    it('should add --mcp-config when mcpConfigPath is provided', () => {
      const result = buildClaudeArgs('hello', { mcpConfigPath: '/tmp/mcp.json' })
      expect(result).toContain('--mcp-config')
      const mcpIdx = result.indexOf('--mcp-config')
      expect(result[mcpIdx + 1]).toBe('/tmp/mcp.json')
    })

    it('should handle all options combined', () => {
      const result = buildClaudeArgs('hello', {
        allowedTools: ['WebFetch'],
        addDirs: ['/tmp/dir'],
        locale: 'ja',
      })
      expect(result).toContain('--allowedTools')
      expect(result).toContain('WebFetch')
      expect(result).toContain('--add-dir')
      expect(result).toContain('/tmp/dir')
      expect(result).toContain('--append-system-prompt')
      expect(result[result.length - 1]).toBe('hello')
    })
  })

  describe('processStreamJsonLine', () => {
    it('should extract text from assistant message and send as delta', () => {
      const sendChunk = jest.fn().mockResolvedValue(undefined)
      const line = makeAssistantLine('Hello world')

      const result = processStreamJsonLine(line, sendChunk, 123, { sentTextLength: 0 })

      expect(sendChunk).toHaveBeenCalledWith('delta', 'Hello world')
      expect(result.newSentTextLength).toBe(11)
      expect(result.text).toBeUndefined()
      expect(result.toolExecutionChange).toBeUndefined()
    })

    it('should only send new text portion (avoid duplicates)', () => {
      const sendChunk = jest.fn().mockResolvedValue(undefined)
      const line = makeAssistantLine('Hello world, extended text')

      const result = processStreamJsonLine(line, sendChunk, 123, { sentTextLength: 11 })

      expect(sendChunk).toHaveBeenCalledWith('delta', ', extended text')
      expect(result.newSentTextLength).toBe(26)
    })

    it('should not send delta when no new text', () => {
      const sendChunk = jest.fn().mockResolvedValue(undefined)
      const line = makeAssistantLine('Hello')

      const result = processStreamJsonLine(line, sendChunk, 123, { sentTextLength: 5 })

      expect(sendChunk).not.toHaveBeenCalledWith('delta', expect.anything())
      expect(result.newSentTextLength).toBe(5)
    })

    it('should send tool_call chunk with toolName and input for tool_use blocks', () => {
      const sendChunk = jest.fn().mockResolvedValue(undefined)
      const line = makeToolUseLine('Write', 'tool-123', { file_path: '/tmp/test.ts', content: 'hello' })

      const result = processStreamJsonLine(line, sendChunk, 123, { sentTextLength: 0 })

      expect(sendChunk).toHaveBeenCalledWith('tool_call', JSON.stringify({
        toolName: 'Write',
        name: 'Write',
        id: 'tool-123',
        input: { file_path: '/tmp/test.ts', content: 'hello' },
      }))
      expect(result.toolExecutionChange).toBe('started')
    })

    it('should send tool_call chunk with empty input when input is undefined', () => {
      const sendChunk = jest.fn().mockResolvedValue(undefined)
      const line = makeToolUseLine('Read', 'tool-456')

      processStreamJsonLine(line, sendChunk, 123, { sentTextLength: 0 })

      expect(sendChunk).toHaveBeenCalledWith('tool_call', JSON.stringify({
        toolName: 'Read',
        name: 'Read',
        id: 'tool-456',
        input: {},
      }))
    })

    it('should track tool_use_id to tool name mapping in pendingToolNames', () => {
      const sendChunk = jest.fn().mockResolvedValue(undefined)
      const state: { sentTextLength: number; pendingToolNames?: Map<string, string> } = { sentTextLength: 0 }
      const line = makeToolUseLine('Bash', 'tool-789')

      processStreamJsonLine(line, sendChunk, 123, state)

      expect(state.pendingToolNames).toBeDefined()
      expect(state.pendingToolNames!.get('tool-789')).toBe('Bash')
    })

    it('should extract result text from result event', () => {
      const sendChunk = jest.fn().mockResolvedValue(undefined)
      const line = makeResultLine('Final answer')

      const result = processStreamJsonLine(line, sendChunk, 123, { sentTextLength: 0 })

      expect(result.text).toBe('Final answer')
      expect(result.usage).toBeUndefined()
    })

    it('should extract usage and cost from result event', () => {
      const sendChunk = jest.fn().mockResolvedValue(undefined)
      const usage = { input_tokens: 1000, output_tokens: 200, cache_creation_input_tokens: 500, cache_read_input_tokens: 300 }
      const line = makeResultLine('Final answer', usage, 0.0123)

      const result = processStreamJsonLine(line, sendChunk, 123, { sentTextLength: 0 })

      expect(result.text).toBe('Final answer')
      expect(result.usage).toEqual({ ...usage, total_cost_usd: 0.0123 })
    })

    it('should handle init event without error', () => {
      const sendChunk = jest.fn().mockResolvedValue(undefined)
      const line = makeInitLine()

      const result = processStreamJsonLine(line, sendChunk, 123, { sentTextLength: 0 })

      expect(result.newSentTextLength).toBe(0)
      expect(result.text).toBeUndefined()
    })

    it('should log MCP server connection status from init event', () => {
      const sendChunk = jest.fn().mockResolvedValue(undefined)
      const line = JSON.stringify({
        type: 'system',
        subtype: 'init',
        tools: ['Read', 'Write', 'mcp__ai-support-agent__file_upload', 'mcp__ai-support-agent__db_query'],
        mcp_servers: [
          { name: 'ai-support-agent', status: 'connected' },
        ],
      })

      const result = processStreamJsonLine(line, sendChunk, 123, { sentTextLength: 0 })

      expect(result.newSentTextLength).toBe(0)
      expect(result.text).toBeUndefined()
    })

    it('should log MCP server error from init event', () => {
      const sendChunk = jest.fn().mockResolvedValue(undefined)
      const line = JSON.stringify({
        type: 'system',
        subtype: 'init',
        tools: ['Read', 'Write'],
        mcp_servers: [
          { name: 'ai-support-agent', status: 'failed', error: 'Connection refused' },
        ],
      })

      const result = processStreamJsonLine(line, sendChunk, 123, { sentTextLength: 0 })

      expect(result.newSentTextLength).toBe(0)
      expect(result.text).toBeUndefined()
    })

    it('should handle init event with no tools listed', () => {
      const sendChunk = jest.fn().mockResolvedValue(undefined)
      const line = JSON.stringify({
        type: 'system',
        subtype: 'init',
      })

      const result = processStreamJsonLine(line, sendChunk, 123, { sentTextLength: 0 })

      expect(result.newSentTextLength).toBe(0)
      expect(result.text).toBeUndefined()
    })

    it('should handle invalid JSON gracefully', () => {
      const sendChunk = jest.fn().mockResolvedValue(undefined)

      const result = processStreamJsonLine('not json', sendChunk, 123, { sentTextLength: 0 })

      expect(result.newSentTextLength).toBe(0)
      expect(sendChunk).not.toHaveBeenCalled()
    })

    it('should handle unknown event types gracefully', () => {
      const sendChunk = jest.fn().mockResolvedValue(undefined)
      const line = JSON.stringify({ type: 'rate_limit_event' })

      const result = processStreamJsonLine(line, sendChunk, 123, { sentTextLength: 0 })

      expect(result.newSentTextLength).toBe(0)
      expect(sendChunk).not.toHaveBeenCalled()
    })

    it('should handle assistant message with mixed text and tool_use blocks', () => {
      const sendChunk = jest.fn().mockResolvedValue(undefined)
      const line = JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            { type: 'text', text: 'Creating file...' },
            { type: 'tool_use', name: 'Write', id: 'tool-1' },
          ],
        },
      })

      const result = processStreamJsonLine(line, sendChunk, 123, { sentTextLength: 0 })

      expect(sendChunk).toHaveBeenCalledWith('delta', 'Creating file...')
      expect(sendChunk).toHaveBeenCalledWith('tool_call', JSON.stringify({ toolName: 'Write', name: 'Write', id: 'tool-1', input: {} }))
      expect(result.newSentTextLength).toBe(16)
    })

    it('should send tool_result chunk for all tool_results in user messages', () => {
      const sendChunk = jest.fn().mockResolvedValue(undefined)
      const state: { sentTextLength: number; pendingToolNames?: Map<string, string> } = {
        sentTextLength: 0,
        pendingToolNames: new Map([['tool-1', 'Bash']]),
      }

      const toolResultLine = JSON.stringify({
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'tool-1', content: 'command output here' },
          ],
        },
      })
      const result = processStreamJsonLine(toolResultLine, sendChunk, 123, state)

      expect(sendChunk).toHaveBeenCalledWith('tool_result', JSON.stringify({
        toolName: 'Bash',
        success: true,
        output: { text: 'command output here' },
      }))
      // pendingToolNames should be cleaned up
      expect(state.pendingToolNames!.has('tool-1')).toBe(false)
      expect(result.toolExecutionChange).toBe('finished')
    })

    it('should reset sentTextLength after user message so next assistant text is not skipped', () => {
      const sendChunk = jest.fn().mockResolvedValue(undefined)
      const state: { sentTextLength: number; pendingToolNames?: Map<string, string> } = {
        sentTextLength: 0,
        pendingToolNames: new Map(),
      }

      // 1. First assistant message with text (20 chars)
      const assistant1 = JSON.stringify({
        type: 'assistant',
        message: { content: [
          { type: 'text', text: 'Sentryを確認します。' },
          { type: 'tool_use', name: 'Bash', id: 'tool-1', input: {} },
        ] },
      })
      const r1 = processStreamJsonLine(assistant1, sendChunk, 123, state)
      expect(r1.newSentTextLength).toBeGreaterThan(0)
      expect(sendChunk).toHaveBeenCalledWith('delta', 'Sentryを確認します。')
      state.sentTextLength = r1.newSentTextLength

      // 2. User message with tool_result → should reset sentTextLength
      const toolResult = JSON.stringify({
        type: 'user',
        message: { content: [
          { type: 'tool_result', tool_use_id: 'tool-1', content: 'result data' },
        ] },
      })
      const r2 = processStreamJsonLine(toolResult, sendChunk, 123, state)
      expect(r2.newSentTextLength).toBe(0) // Reset!
      state.sentTextLength = r2.newSentTextLength

      // 3. Next assistant message with shorter text — should still be sent
      sendChunk.mockClear()
      const assistant2 = JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'ログを確認' }] },
      })
      const r3 = processStreamJsonLine(assistant2, sendChunk, 123, state)
      expect(sendChunk).toHaveBeenCalledWith('delta', 'ログを確認')
      expect(r3.newSentTextLength).toBeGreaterThan(0)
    })

    it('should send tool_result chunk with JSON output when content is valid JSON', () => {
      const sendChunk = jest.fn().mockResolvedValue(undefined)
      const state: { sentTextLength: number; pendingToolNames?: Map<string, string> } = {
        sentTextLength: 0,
        pendingToolNames: new Map([['tool-2', 'Read']]),
      }

      const jsonOutput = JSON.stringify({ rows: [{ id: 1, name: 'test' }] })
      const toolResultLine = JSON.stringify({
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'tool-2', content: jsonOutput },
          ],
        },
      })
      processStreamJsonLine(toolResultLine, sendChunk, 123, state)

      expect(sendChunk).toHaveBeenCalledWith('tool_result', JSON.stringify({
        toolName: 'Read',
        success: true,
        output: { rows: [{ id: 1, name: 'test' }] },
      }))
    })

    it('should mark tool_result as error when content starts with Error:', () => {
      const sendChunk = jest.fn().mockResolvedValue(undefined)
      const state: { sentTextLength: number; pendingToolNames?: Map<string, string> } = {
        sentTextLength: 0,
        pendingToolNames: new Map([['tool-3', 'Bash']]),
      }

      const toolResultLine = JSON.stringify({
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'tool-3', content: 'Error: command not found' },
          ],
        },
      })
      processStreamJsonLine(toolResultLine, sendChunk, 123, state)

      expect(sendChunk).toHaveBeenCalledWith('tool_result', JSON.stringify({
        toolName: 'Bash',
        success: false,
        output: { text: 'Error: command not found' },
      }))
    })

    it('should use "unknown" as toolName when tool_use_id is not tracked', () => {
      const sendChunk = jest.fn().mockResolvedValue(undefined)
      const state: { sentTextLength: number; pendingToolNames?: Map<string, string> } = { sentTextLength: 0 }

      const toolResultLine = JSON.stringify({
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'untracked-id', content: 'some result' },
          ],
        },
      })
      processStreamJsonLine(toolResultLine, sendChunk, 123, state)

      expect(sendChunk).toHaveBeenCalledWith('tool_result', JSON.stringify({
        toolName: 'unknown',
        success: true,
        output: { text: 'some result' },
      }))
    })

    it('should handle MCP array content in tool_result', () => {
      const sendChunk = jest.fn().mockResolvedValue(undefined)
      const state: { sentTextLength: number; pendingToolNames?: Map<string, string> } = {
        sentTextLength: 0,
        pendingToolNames: new Map([['tool-4', 'mcp__ai-support-agent__db_query']]),
      }

      const toolResultLine = JSON.stringify({
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tool-4',
              content: [
                { type: 'text', text: JSON.stringify({ columns: ['id'], rows: [[1]] }) },
              ],
            },
          ],
        },
      })
      processStreamJsonLine(toolResultLine, sendChunk, 123, state)

      expect(sendChunk).toHaveBeenCalledWith('tool_result', JSON.stringify({
        toolName: 'mcp__ai-support-agent__db_query',
        success: true,
        output: { columns: ['id'], rows: [[1]] },
      }))
    })

    it('should extract only text from image+text content blocks (screenshot ignored)', () => {
      const sendChunk = jest.fn().mockResolvedValue(undefined)
      const state: { sentTextLength: number; pendingToolNames?: Map<string, string> } = {
        sentTextLength: 0,
        pendingToolNames: new Map([['tool-img1', 'mcp__browser__screenshot']]),
      }

      const toolResultLine = JSON.stringify({
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tool-img1',
              content: [
                { type: 'text', text: 'Screenshot taken' },
                { type: 'image', data: 'iVBORw0KGgoAAAANS' },
              ],
            },
          ],
        },
      })
      processStreamJsonLine(toolResultLine, sendChunk, 123, state)

      expect(sendChunk).toHaveBeenCalledWith('tool_result', JSON.stringify({
        toolName: 'mcp__browser__screenshot',
        success: true,
        output: { text: 'Screenshot taken' },
      }))
    })

    it('should handle tool_result with neither string nor array content', () => {
      const sendChunk = jest.fn().mockResolvedValue(undefined)
      const state: { sentTextLength: number; pendingToolNames?: Map<string, string> } = {
        sentTextLength: 0,
        pendingToolNames: new Map([['tool-empty', 'some_tool']]),
      }

      const toolResultLine = JSON.stringify({
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tool-empty',
              content: undefined,
            },
          ],
        },
      })
      processStreamJsonLine(toolResultLine, sendChunk, 123, state)

      expect(sendChunk).toHaveBeenCalledWith('tool_result', JSON.stringify({
        toolName: 'some_tool',
        success: true,
        output: { text: '' },
      }))
    })

    it('should skip tool_reference blocks and not send tool_result for them', () => {
      const sendChunk = jest.fn().mockResolvedValue(undefined)
      const state: { sentTextLength: number; pendingToolNames?: Map<string, string> } = {
        sentTextLength: 0,
        pendingToolNames: new Map([['tool-5', 'mcp__ai-support-agent__db_query']]),
      }

      const toolRefLine = JSON.stringify({
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tool-5',
              content: [{ type: 'tool_reference', tool_name: 'mcp__ai-support-agent__db_query' }],
            },
          ],
        },
      })
      const result = processStreamJsonLine(toolRefLine, sendChunk, 123, state)

      expect(sendChunk).not.toHaveBeenCalledWith('tool_result', expect.anything())
      // pendingToolNames should still have the entry (waiting for actual result)
      expect(state.pendingToolNames!.has('tool-5')).toBe(true)
      // tool_reference only — tool is still executing, should not signal 'finished'
      expect(result.toolExecutionChange).toBeUndefined()
    })

    it('should track file_upload tool_use and send both tool_result and file_attachment on tool_result', () => {
      const sendChunk = jest.fn().mockResolvedValue(undefined)
      const state: { sentTextLength: number; pendingFileUploadIds?: Set<string>; pendingToolNames?: Map<string, string> } = { sentTextLength: 0 }

      // Step 1: assistant message with file_upload tool_use
      const toolUseLine = JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            { type: 'tool_use', name: 'mcp__ai-support-agent__file_upload', id: 'upload-1' },
          ],
        },
      })
      processStreamJsonLine(toolUseLine, sendChunk, 123, state)

      expect(state.pendingFileUploadIds).toBeDefined()
      expect(state.pendingFileUploadIds!.has('upload-1')).toBe(true)

      // Step 2: user message with tool_result containing file upload result
      const fileResult = { success: true, fileId: 'f1', s3Key: 'tenant/proj/conv/msg/f1_logo.svg', filename: 'logo.svg', contentType: 'image/svg+xml' }
      const toolResultLine = JSON.stringify({
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'upload-1',
              content: JSON.stringify(fileResult),
            },
          ],
        },
      })
      processStreamJsonLine(toolResultLine, sendChunk, 123, state)

      // Should send tool_result chunk
      expect(sendChunk).toHaveBeenCalledWith('tool_result', JSON.stringify({
        toolName: 'mcp__ai-support-agent__file_upload',
        success: true,
        output: fileResult,
      }))
      // Should also send file_attachment chunk
      expect(sendChunk).toHaveBeenCalledWith('file_attachment', JSON.stringify({
        fileId: 'f1',
        s3Key: 'tenant/proj/conv/msg/f1_logo.svg',
        filename: 'logo.svg',
        contentType: 'image/svg+xml',
        fileSize: 0,
      }))
      expect(state.pendingFileUploadIds!.has('upload-1')).toBe(false)
    })

    it('should handle MCP tool_result with array content format for file_upload', () => {
      const sendChunk = jest.fn().mockResolvedValue(undefined)
      const fileResult = { success: true, fileId: 'f2', s3Key: 'tenant/proj/conv/msg/f2_logo.svg', filename: 'mbc-logo.svg', contentType: 'image/svg+xml' }
      const state: { sentTextLength: number; pendingFileUploadIds?: Set<string>; pendingToolNames?: Map<string, string> } = {
        sentTextLength: 0,
        pendingFileUploadIds: new Set(['upload-2']),
        pendingToolNames: new Map([['upload-2', 'mcp__ai-support-agent__file_upload']]),
      }

      // MCP tool_result has array content: [{type: "text", text: "..."}]
      const toolResultLine = JSON.stringify({
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'upload-2',
              content: [
                { type: 'text', text: JSON.stringify(fileResult) },
              ],
            },
          ],
        },
      })
      processStreamJsonLine(toolResultLine, sendChunk, 123, state)

      // Should send tool_result chunk
      expect(sendChunk).toHaveBeenCalledWith('tool_result', JSON.stringify({
        toolName: 'mcp__ai-support-agent__file_upload',
        success: true,
        output: fileResult,
      }))
      // Should also send file_attachment chunk
      expect(sendChunk).toHaveBeenCalledWith('file_attachment', JSON.stringify({
        fileId: 'f2',
        s3Key: 'tenant/proj/conv/msg/f2_logo.svg',
        filename: 'mbc-logo.svg',
        contentType: 'image/svg+xml',
        fileSize: 0,
      }))
    })

    it('should skip tool_reference content in MCP tool_result and keep tracking', () => {
      const sendChunk = jest.fn().mockResolvedValue(undefined)
      const state: { sentTextLength: number; pendingFileUploadIds?: Set<string>; pendingToolNames?: Map<string, string> } = {
        sentTextLength: 0,
        pendingFileUploadIds: new Set(['upload-3']),
        pendingToolNames: new Map([['upload-3', 'mcp__ai-support-agent__file_upload']]),
      }

      // tool_reference block (appears before actual result for MCP tools)
      const toolRefLine = JSON.stringify({
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'upload-3',
              content: [{ type: 'tool_reference', tool_name: 'mcp__ai-support-agent__file_upload' }],
            },
          ],
        },
      })
      processStreamJsonLine(toolRefLine, sendChunk, 123, state)

      // tool_reference should be skipped entirely
      expect(sendChunk).not.toHaveBeenCalledWith('file_attachment', expect.anything())
      expect(sendChunk).not.toHaveBeenCalledWith('tool_result', expect.anything())
      // ID should still be tracked for the actual result that comes later
      expect(state.pendingFileUploadIds!.has('upload-3')).toBe(true)
      expect(state.pendingToolNames!.has('upload-3')).toBe(true)
    })

    it('should send tool_result but not file_attachment for non-file_upload tool_results', () => {
      const sendChunk = jest.fn().mockResolvedValue(undefined)
      const state: { sentTextLength: number; pendingToolNames?: Map<string, string> } = {
        sentTextLength: 0,
        pendingToolNames: new Map([['other-tool-1', 'Bash']]),
      }

      // user message with tool_result for a different tool
      const toolResultLine = JSON.stringify({
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'other-tool-1', content: 'some result' },
          ],
        },
      })
      processStreamJsonLine(toolResultLine, sendChunk, 123, state)

      expect(sendChunk).toHaveBeenCalledWith('tool_result', JSON.stringify({
        toolName: 'Bash',
        success: true,
        output: { text: 'some result' },
      }))
      expect(sendChunk).not.toHaveBeenCalledWith('file_attachment', expect.anything())
    })

    it('should handle file_upload tool_result with failed result gracefully', () => {
      const sendChunk = jest.fn().mockResolvedValue(undefined)
      const state: { sentTextLength: number; pendingFileUploadIds?: Set<string>; pendingToolNames?: Map<string, string> } = {
        sentTextLength: 0,
        pendingFileUploadIds: new Set(['upload-1']),
        pendingToolNames: new Map([['upload-1', 'mcp__ai-support-agent__file_upload']]),
      }

      const toolResultLine = JSON.stringify({
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'upload-1', content: 'Error: File extension not allowed: .exe' },
          ],
        },
      })
      processStreamJsonLine(toolResultLine, sendChunk, 123, state)

      // Should send tool_result with error status
      expect(sendChunk).toHaveBeenCalledWith('tool_result', JSON.stringify({
        toolName: 'mcp__ai-support-agent__file_upload',
        success: false,
        output: { text: 'Error: File extension not allowed: .exe' },
      }))
      // Should not send file_attachment for error results
      expect(sendChunk).not.toHaveBeenCalledWith('file_attachment', expect.anything())
    })
  })

  describe('parseFileUploadResult', () => {
    it('should parse valid file upload result', () => {
      const content = JSON.stringify({ success: true, fileId: 'f1', s3Key: 'key', filename: 'test.svg', contentType: 'image/svg+xml', fileSize: 1234 })
      const result = parseFileUploadResult(content)
      expect(result).toEqual({ fileId: 'f1', s3Key: 'key', filename: 'test.svg', contentType: 'image/svg+xml', fileSize: 1234 })
    })

    it('should return null for undefined content', () => {
      expect(parseFileUploadResult(undefined)).toBeNull()
    })

    it('should return null for non-JSON content', () => {
      expect(parseFileUploadResult('Error: something went wrong')).toBeNull()
    })

    it('should return null for non-success result', () => {
      const content = JSON.stringify({ success: false, error: 'failed' })
      expect(parseFileUploadResult(content)).toBeNull()
    })

    it('should return null for missing required fields', () => {
      const content = JSON.stringify({ success: true, fileId: 'f1' })
      expect(parseFileUploadResult(content)).toBeNull()
    })

    it('should default contentType to application/octet-stream', () => {
      const content = JSON.stringify({ success: true, fileId: 'f1', s3Key: 'key', filename: 'test.bin' })
      const result = parseFileUploadResult(content)
      expect(result).toEqual({ fileId: 'f1', s3Key: 'key', filename: 'test.bin', contentType: 'application/octet-stream', fileSize: 0 })
    })

    it('should parse array content format (MCP tool result)', () => {
      const content = [{ type: 'text', text: JSON.stringify({ success: true, fileId: 'f1', s3Key: 'key', filename: 'test.svg', contentType: 'image/svg+xml', fileSize: 5678 }) }]
      const result = parseFileUploadResult(content)
      expect(result).toEqual({ fileId: 'f1', s3Key: 'key', filename: 'test.svg', contentType: 'image/svg+xml', fileSize: 5678 })
    })

    it('should return null for array content without text block', () => {
      const content = [{ type: 'tool_reference', tool_name: 'mcp__ai-support-agent__file_upload' }]
      expect(parseFileUploadResult(content as Array<{ type: string; text?: string }>)).toBeNull()
    })

    it('should return null for empty array content', () => {
      expect(parseFileUploadResult([])).toBeNull()
    })
  })

  describe('runClaudeCode', () => {
    let savedEnv: NodeJS.ProcessEnv

    beforeEach(() => {
      jest.clearAllMocks()
      jest.useFakeTimers()
      // 周辺テストの ANTHROPIC_MODEL 汚染や buildCleanEnv キャッシュの影響を遮断する
      savedEnv = process.env
      process.env = { ...savedEnv }
      delete process.env.ANTHROPIC_MODEL
      _resetCleanEnvCache()
    })

    afterEach(() => {
      jest.useRealTimers()
      process.env = savedEnv
      _resetCleanEnvCache()
    })

    it('starts Claude Code with the work-log marker in its environment (agent run)', async () => {
      const { spawn } = require('child_process')
      delete process.env[ENV_VARS.WORKLOG_DISABLED]
      _resetCleanEnvCache()
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)

      const handle = runClaudeCode({ message: 'hello', sendChunk: jest.fn().mockResolvedValue(undefined) })

      const spawnOptions = spawn.mock.calls[0][2] as { env: Record<string, string> }
      expect(spawnOptions.env[ENV_VARS.WORKLOG_DISABLED]).toBe('1')
      mockProcess.emit('close', 0)
      await handle.result.catch(() => undefined)
    })

    it('should resolve with text from result event on success', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)

      const sendChunk = jest.fn().mockResolvedValue(undefined)

      const onChildProcess = jest.fn()
      const handle = runClaudeCode({ message: 'hello', sendChunk, onChildProcess })
      expect(onChildProcess).toHaveBeenCalledWith(mockProcess)

      // Send NDJSON lines
      mockProcess.emitStdout('data', Buffer.from(makeAssistantLine('response text') + '\n'))
      mockProcess.emitStdout('data', Buffer.from(makeResultLine('response text') + '\n'))
      mockProcess.emit('close', 0)

      const result = await handle.result

      expect(result.text).toBe('response text')
      expect(result.metadata.exitCode).toBe(0)
      expect(result.metadata.hasStderr).toBe(false)
      expect(typeof result.metadata.durationMs).toBe('number')
      expect(result.usage).toBeUndefined()
    })

    it('should resolve with usage and cost from result event', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)

      const sendChunk = jest.fn().mockResolvedValue(undefined)

      const handle = runClaudeCode({ message: 'hello', sendChunk })

      const usage = { input_tokens: 500, output_tokens: 100, cache_creation_input_tokens: 200, cache_read_input_tokens: 50 }
      mockProcess.emitStdout('data', Buffer.from(makeResultLine('hi', usage, 0.00654) + '\n'))
      mockProcess.emit('close', 0)

      const result = await handle.result

      expect(result.usage).toEqual({ ...usage, total_cost_usd: 0.00654 })
    })

    it('should send delta chunks for text in assistant messages', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)

      const sendChunk = jest.fn().mockResolvedValue(undefined)

      const handle = runClaudeCode({ message: 'hello', sendChunk })

      mockProcess.emitStdout('data', Buffer.from(makeAssistantLine('chunk1') + '\n'))
      mockProcess.emitStdout('data', Buffer.from(makeResultLine('chunk1') + '\n'))
      mockProcess.emit('close', 0)

      await handle.result
      expect(sendChunk).toHaveBeenCalledWith('delta', 'chunk1')
    })

    it('should reject when CLI exits with non-zero code', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)

      const sendChunk = jest.fn().mockResolvedValue(undefined)

      const handle = runClaudeCode({ message: 'hello', sendChunk })

      mockProcess.emit('close', 1)

      await expect(handle.result).rejects.toThrow('コード 1')
    })

    it('should log the captured stderr at warn level when the CLI exits non-zero (so it is visible without --verbose)', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)

      const sendChunk = jest.fn().mockResolvedValue(undefined)

      const handle = runClaudeCode({ message: 'hello', sendChunk })

      mockProcess.emitStderr('data', Buffer.from('Error: some internal claude CLI failure detail\n'))
      mockProcess.emit('close', 1)

      await expect(handle.result).rejects.toThrow()

      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('some internal claude CLI failure detail'),
      )
      // pid とexit codeで運用者が既存の spawned/exited ログと相関付けられること
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringMatching(/pid=12345/),
      )
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringMatching(/code=1/),
      )
    })

    it('should not log a stderr warning when the CLI exits non-zero with no stderr output', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)

      const sendChunk = jest.fn().mockResolvedValue(undefined)

      const handle = runClaudeCode({ message: 'hello', sendChunk })

      mockProcess.emit('close', 1)

      await expect(handle.result).rejects.toThrow()

      const stderrWarnCalls = (logger.warn as jest.Mock).mock.calls.filter(
        ([msg]) => typeof msg === 'string' && msg.includes('claude CLI'),
      )
      expect(stderrWarnCalls).toHaveLength(0)
    })

    it('rejects with an auth-error message and logs the 401 when the failure rides the stream-json (empty stderr)', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)

      const sendChunk = jest.fn().mockResolvedValue(undefined)

      const handle = runClaudeCode({ message: 'hello', sendChunk })

      // Reproduces the real 401 stream: init, synthetic assistant text, then an
      // is_error result — all on stdout, with NO stderr — and exit code 1.
      mockProcess.emitStdout('data', Buffer.from(makeInitLine() + '\n'))
      mockProcess.emitStdout('data', Buffer.from(makeAssistantLine('Failed to authenticate. API Error: 401 OAuth access token is invalid.') + '\n'))
      mockProcess.emitStdout('data', Buffer.from(makeErrorResultLine('Failed to authenticate. API Error: 401 OAuth access token is invalid.', 401) + '\n'))
      mockProcess.emit('close', 1)

      // The user-facing rejection must be the actionable auth message, NOT the
      // generic "claude CLI がコード 1 で終了しました".
      await expect(handle.result).rejects.toThrow(ERR_CLAUDE_AUTH_FAILED)

      // And the cause must be logged at warn level (visible without --verbose),
      // correlatable by pid and carrying the 401 status.
      const warnCalls = (logger.warn as jest.Mock).mock.calls.map(([m]) => String(m))
      expect(warnCalls.some((m) => /401/.test(m))).toBe(true)
      expect(warnCalls.some((m) => /pid=12345/.test(m))).toBe(true)
    })

    it('redacts secret env values from a stream-json error before it reaches the user message or logs', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)

      const sendChunk = jest.fn().mockResolvedValue(undefined)
      const secretValue = 'sk-ant-oat01-super-secret-abc123'

      const handle = runClaudeCode({
        message: 'hello',
        sendChunk,
        envVarsOverride: { CLAUDE_CODE_OAUTH_TOKEN: secretValue },
      })

      // A non-401/non-usage API error whose text echoes the token (claude CLI is an
      // uncontrolled external process). This text must NOT reach the rejection
      // message (which handleChatError forwards to the end user) nor the warn log.
      mockProcess.emitStdout('data', Buffer.from(makeErrorResultLine(`Bad request: token ${secretValue} rejected`, 400) + '\n'))
      mockProcess.emit('close', 1)

      let rejectionMessage = ''
      await handle.result.catch((e) => { rejectionMessage = String(e?.message ?? e) })

      expect(rejectionMessage).not.toContain(secretValue)
      expect(rejectionMessage).toContain('***')

      const warnMessages = (logger.warn as jest.Mock).mock.calls.map(([m]) => String(m))
      expect(warnMessages.some((m) => m.includes(secretValue))).toBe(false)
    })

    it('treats an is_error result as a failure even when the process exits 0 (no silent success)', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)

      const sendChunk = jest.fn().mockResolvedValue(undefined)

      const handle = runClaudeCode({ message: 'hello', sendChunk })

      // is_error and exit code are independent fields. A 401 that somehow pairs with
      // exit 0 must NOT resolve as a (empty) success — it must reject so the caller
      // can classify/fallback instead of persisting a blank "successful" answer.
      mockProcess.emitStdout('data', Buffer.from(makeErrorResultLine('Failed to authenticate. API Error: 401 OAuth access token is invalid.', 401) + '\n'))
      mockProcess.emit('close', 0)

      await expect(handle.result).rejects.toThrow(ERR_CLAUDE_AUTH_FAILED)
      const warnMessages = (logger.warn as jest.Mock).mock.calls.map(([m]) => String(m))
      expect(warnMessages.some((m) => /is_error but exit 0/.test(m))).toBe(true)
    })

    it('should redact known secret env values from the stderr before logging at warn level', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)

      const sendChunk = jest.fn().mockResolvedValue(undefined)
      const secretValue = 'sk-ant-super-secret-abc123'

      const handle = runClaudeCode({
        message: 'hello',
        sendChunk,
        // ANTHROPIC_API_KEY のような秘密っぽいキー名の env 値は、パターンベースの
        // maskSecrets（logger.ts）では拾えない裸のトークン形式でも redactSecretValues
        // により値ベースでマスクされることを検証する
        envVarsOverride: { ANTHROPIC_API_KEY: secretValue },
      })

      mockProcess.emitStderr('data', Buffer.from(`Error: invalid key ${secretValue} rejected\n`))
      mockProcess.emit('close', 1)

      await expect(handle.result).rejects.toThrow()

      const warnCalls = (logger.warn as jest.Mock).mock.calls.filter(
        ([msg]) => typeof msg === 'string' && msg.includes('claude CLI failed'),
      )
      expect(warnCalls).toHaveLength(1)
      const [loggedMessage] = warnCalls[0]
      expect(loggedMessage).not.toContain(secretValue)
      expect(loggedMessage).toContain('***')
    })

    it('should keep the most recent (tail) portion of long stderr, not the head, when truncating for the warn log', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)

      const sendChunk = jest.fn().mockResolvedValue(undefined)
      const handle = runClaudeCode({ message: 'hello', sendChunk })

      // 実際の失敗原因（fatal エラー）は通常 stderr の末尾に出る。
      // 先頭を優先して切り詰めると、まさにその情報が失われる。
      const headMarker = 'HEAD_MARKER_SHOULD_BE_DROPPED'
      const tailMarker = 'TAIL_MARKER_FATAL_ERROR'
      const filler = 'x'.repeat(LOG_STDERR_ON_FAILURE_LIMIT + 100)
      mockProcess.emitStderr('data', Buffer.from(`${headMarker}${filler}${tailMarker}`))
      mockProcess.emit('close', 1)

      await expect(handle.result).rejects.toThrow()

      const warnCalls = (logger.warn as jest.Mock).mock.calls.filter(
        ([msg]) => typeof msg === 'string' && msg.includes('claude CLI failed'),
      )
      expect(warnCalls).toHaveLength(1)
      const [loggedMessage] = warnCalls[0]
      expect(loggedMessage).toContain(tailMarker)
      expect(loggedMessage).not.toContain(headMarker)
    })

    it('should not log a stderr warning when the CLI exits with code 0 (success)', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)

      const sendChunk = jest.fn().mockResolvedValue(undefined)

      const handle = runClaudeCode({ message: 'hello', sendChunk })

      // --verbose 相当のログ等、成功時にもstderrに何か出ることはある
      mockProcess.emitStderr('data', Buffer.from('some informational noise\n'))
      mockProcess.emitStdout('data', Buffer.from(makeResultLine('ok') + '\n'))
      mockProcess.emit('close', 0)

      await handle.result

      const stderrWarnCalls = (logger.warn as jest.Mock).mock.calls.filter(
        ([msg]) => typeof msg === 'string' && msg.includes('claude CLI'),
      )
      expect(stderrWarnCalls).toHaveLength(0)
    })

    it('should reject with a usage limit error when Claude Code reaches Monthly Limit', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)

      const sendChunk = jest.fn().mockResolvedValue(undefined)

      const handle = runClaudeCode({ message: 'hello', sendChunk })

      mockProcess.emitStderr('data', Buffer.from('Claude AI usage limit reached|Monthly limit reached\n'))
      mockProcess.emit('close', 1)

      await expect(handle.result).rejects.toThrow(ERR_CLAUDE_USAGE_LIMIT_REACHED)
    })

    it('should reject with ENOENT error when claude CLI is not found', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)

      const sendChunk = jest.fn().mockResolvedValue(undefined)

      const handle = runClaudeCode({ message: 'hello', sendChunk })

      const enoentError = new Error('spawn claude ENOENT') as NodeJS.ErrnoException
      enoentError.code = 'ENOENT'
      mockProcess.emit('error', enoentError)

      await expect(handle.result).rejects.toThrow(ERR_CLAUDE_CLI_NOT_FOUND)
    })

    it('should reject with original error for non-ENOENT errors', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)

      const sendChunk = jest.fn().mockResolvedValue(undefined)

      const handle = runClaudeCode({ message: 'hello', sendChunk })

      mockProcess.emit('error', new Error('Permission denied'))

      await expect(handle.result).rejects.toThrow('Permission denied')
    })

    it('should classify Claude Code usage limit stderr in multiple languages', () => {
      expect(isClaudeUsageLimitError('Claude AI usage limit reached|Monthly limit reached')).toBe(true)
      expect(isClaudeUsageLimitError("You've hit your monthly spend limit · raise it at claude.ai/settings/usage")).toBe(true)
      expect(isClaudeUsageLimitError('Spend limit reached. Please raise it in settings.')).toBe(true)
      expect(isClaudeUsageLimitError('Usage limit exceeded. Please try again later.')).toBe(true)
      expect(isClaudeUsageLimitError('Rate limit reached. Please try again later.')).toBe(true)
      expect(isClaudeUsageLimitError('Claude Code の月間制限に達しました。')).toBe(true)
      expect(isClaudeUsageLimitError('利用上限に達しました。しばらくしてから再試行してください。')).toBe(true)
      expect(isClaudeUsageLimitError('月次制限を超過しました。')).toBe(true)
      expect(isClaudeUsageLimitError('レート制限を超えました。')).toBe(true)
      expect(isClaudeUsageLimitError('ファイルサイズ制限に達しました。')).toBe(false)
      expect(formatClaudeExitError(1, 'Monthly limit reached')).toBe(ERR_CLAUDE_USAGE_LIMIT_REACHED)
      expect(formatClaudeExitError(1, 'some other failure')).toBe('claude CLI がコード 1 で終了しました')
    })

    it('classifies a 401 stream-json error as an auth failure instead of the generic exit message', () => {
      // stderr is empty on a 401 (the error rides the stream-json stdout), which
      // is exactly why the old stderr-only path produced the useless generic text.
      const streamError = {
        text: 'Failed to authenticate. API Error: 401 OAuth access token is invalid.',
        apiErrorStatus: 401,
      }
      expect(formatClaudeExitError(1, '', streamError)).toBe(ERR_CLAUDE_AUTH_FAILED)
    })

    it('classifies a 401 by message text even when api_error_status is absent', () => {
      const streamError = { text: 'API Error: 401 Invalid bearer token. Please run /login' }
      expect(formatClaudeExitError(1, '', streamError)).toBe(ERR_CLAUDE_AUTH_FAILED)
    })

    it('classifies a 401 that appears only on stderr (CLI-version differences)', () => {
      expect(formatClaudeExitError(1, 'API Error: 401 Invalid bearer token')).toBe(ERR_CLAUDE_AUTH_FAILED)
    })

    it('classifies a usage-limit stream-json error (not just stderr)', () => {
      const streamError = { text: 'Claude AI usage limit reached. Monthly limit reached' }
      expect(formatClaudeExitError(1, '', streamError)).toBe(ERR_CLAUDE_USAGE_LIMIT_REACHED)
    })

    it('surfaces the actual error text for other stream-json errors instead of the generic message', () => {
      const streamError = { text: 'Overloaded: please try again later', apiErrorStatus: 529 }
      const msg = formatClaudeExitError(1, '', streamError)
      expect(msg).toContain('Overloaded: please try again later')
      expect(msg).not.toBe('claude CLI がコード 1 で終了しました')
    })

    it('detects auth failures across the wordings claude actually emits', () => {
      const { isClaudeAuthError } = require('../../src/commands/claude-code-runner')
      // Real captured wording (401 + auth/api context)
      expect(isClaudeAuthError('Failed to authenticate. API Error: 401 OAuth access token is invalid.')).toBe(true)
      // Interactive-terminal wording
      expect(isClaudeAuthError('API Error: 401 Invalid bearer token. Please run /login')).toBe(true)
      // api_retry error field
      expect(isClaudeAuthError('authentication_failed')).toBe(true)
      expect(isClaudeAuthError('Unauthorized')).toBe(true)
      // Non-auth failures must not be misclassified
      expect(isClaudeAuthError('Overloaded: please try again later')).toBe(false)
      expect(isClaudeAuthError('Claude AI usage limit reached')).toBe(false)
    })

    it('does not over-detect 401: bare number or non-auth 401 context is not an auth error', () => {
      const { isClaudeAuthError } = require('../../src/commands/claude-code-runner')
      // "401" embedded in a larger number → word boundary rejects it
      expect(isClaudeAuthError('processed 40123 records')).toBe(false)
      // standalone 401 but no auth/api context → not classified as auth
      expect(isClaudeAuthError('deleted 401 rows from the table')).toBe(false)
      // standalone 401 WITH auth/api context → auth
      expect(isClaudeAuthError('HTTP 401 returned by the API error handler')).toBe(true)
    })

    it('should pass awsEnv to spawn environment', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)

      const sendChunk = jest.fn().mockResolvedValue(undefined)
      const awsEnv = { AWS_ACCESS_KEY_ID: 'AKIA', AWS_SECRET_ACCESS_KEY: 'secret' }

      const handle = runClaudeCode({ message: 'hello', sendChunk, awsEnv })

      mockProcess.emit('close', 0)

      await handle.result

      const spawnCall = spawn.mock.calls[0]
      const env = spawnCall[2].env
      expect(env).toHaveProperty('AWS_ACCESS_KEY_ID', 'AKIA')
      expect(env).toHaveProperty('AWS_SECRET_ACCESS_KEY', 'secret')
    })

    it('should set policyContext env vars when provided', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)

      const sendChunk = jest.fn().mockResolvedValue(undefined)

      const handle = runClaudeCode({
        message: 'hello',
        sendChunk,
        policyContext: {
          tenantCode: 'mbc',
          projectCode: 'MBC_01',
          conversationId: 'conv-123',
          browserLocalPort: 12345,
        },
      })

      mockProcess.emit('close', 0)

      await handle.result

      const spawnCall = spawn.mock.calls[0]
      const env = spawnCall[2].env
      expect(env).toHaveProperty('AI_SUPPORT_TENANT_CODE', 'mbc')
      expect(env).toHaveProperty('AI_SUPPORT_PROJECT_CODE', 'MBC_01')
      expect(env).toHaveProperty('AI_SUPPORT_CONVERSATION_ID', 'conv-123')
      expect(env).toHaveProperty('AI_SUPPORT_BROWSER_LOCAL_PORT', '12345')
    })

    it('should not set policyContext env vars when not provided', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)

      const sendChunk = jest.fn().mockResolvedValue(undefined)

      const handle = runClaudeCode({ message: 'hello', sendChunk })

      mockProcess.emit('close', 0)

      await handle.result

      const spawnCall = spawn.mock.calls[0]
      const env = spawnCall[2].env
      expect(env).not.toHaveProperty('AI_SUPPORT_TENANT_CODE')
      expect(env).not.toHaveProperty('AI_SUPPORT_PROJECT_CODE')
      expect(env).not.toHaveProperty('AI_SUPPORT_CONVERSATION_ID')
    })

    it('should only set non-empty policyContext fields', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)

      const sendChunk = jest.fn().mockResolvedValue(undefined)

      const handle = runClaudeCode({
        message: 'hello',
        sendChunk,
        policyContext: {
          tenantCode: 'mbc',
        },
      })

      mockProcess.emit('close', 0)

      await handle.result

      const spawnCall = spawn.mock.calls[0]
      const env = spawnCall[2].env
      expect(env).toHaveProperty('AI_SUPPORT_TENANT_CODE', 'mbc')
      expect(env).not.toHaveProperty('AI_SUPPORT_PROJECT_CODE')
      expect(env).not.toHaveProperty('AI_SUPPORT_CONVERSATION_ID')
    })

    it('should pass cwd to spawn when provided', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)

      const sendChunk = jest.fn().mockResolvedValue(undefined)

      const handle = runClaudeCode({ message: 'hello', sendChunk, cwd: '/tmp/project' })

      mockProcess.emit('close', 0)

      await handle.result

      const spawnCall = spawn.mock.calls[0]
      expect(spawnCall[2].cwd).toBe('/tmp/project')
    })

    it('should not set cwd when not provided', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)

      const sendChunk = jest.fn().mockResolvedValue(undefined)

      const handle = runClaudeCode({ message: 'hello', sendChunk })

      mockProcess.emit('close', 0)

      await handle.result

      const spawnCall = spawn.mock.calls[0]
      expect(spawnCall[2].cwd).toBeUndefined()
    })

    it('should send SIGTERM on timeout and SIGKILL if still running', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)

      const sendChunk = jest.fn().mockResolvedValue(undefined)

      const handle = runClaudeCode({ message: 'hello', sendChunk })

      // Advance past CHAT_TIMEOUT to trigger SIGTERM
      jest.advanceTimersByTime(300_000)
      expect(mockProcess.kill).toHaveBeenCalledWith('SIGTERM')

      // Advance past SIGKILL delay — process not killed yet
      mockProcess.killed = false
      jest.advanceTimersByTime(5_000)
      expect(mockProcess.kill).toHaveBeenCalledWith('SIGKILL')

      // Complete the process to resolve the promise
      mockProcess.emit('close', 1)
      await expect(handle.result).rejects.toThrow()
    })

    it('should pause timeout during tool execution and resume on tool_result', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)

      const sendChunk = jest.fn().mockResolvedValue(undefined)

      const handle = runClaudeCode({ message: 'hello', sendChunk })

      // Emit tool_use — should pause the normal timeout
      mockProcess.emitStdout('data', Buffer.from(makeToolUseLine('mcp__ai-support-agent__db_query', 'tool-1') + '\n'))

      // Advance past CHAT_TIMEOUT but within CHAT_TOOL_EXECUTION_TIMEOUT — should NOT trigger SIGTERM
      jest.advanceTimersByTime(600_000)
      expect(mockProcess.kill).not.toHaveBeenCalled()

      // Emit tool_result — should resume normal timeout
      const toolResultLine = JSON.stringify({
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'tool-1', content: 'query result' },
          ],
        },
      })
      mockProcess.emitStdout('data', Buffer.from(toolResultLine + '\n'))

      // Now advance past CHAT_TIMEOUT again — should trigger SIGTERM
      jest.advanceTimersByTime(300_000)
      expect(mockProcess.kill).toHaveBeenCalledWith('SIGTERM')

      mockProcess.emit('close', 143)
      await expect(handle.result).rejects.toThrow()
    })

    it('should trigger fallback SIGTERM if tool execution exceeds CHAT_TOOL_EXECUTION_TIMEOUT', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)

      const sendChunk = jest.fn().mockResolvedValue(undefined)

      const handle = runClaudeCode({ message: 'hello', sendChunk })

      // Emit tool_use — pauses normal timeout, starts fallback
      mockProcess.emitStdout('data', Buffer.from(makeToolUseLine('mcp__ai-support-agent__db_query', 'tool-1') + '\n'))

      // Advance to just before fallback timeout (1800s)
      jest.advanceTimersByTime(1_799_999)
      expect(mockProcess.kill).not.toHaveBeenCalled()

      // Advance past fallback timeout
      jest.advanceTimersByTime(1)
      expect(mockProcess.kill).toHaveBeenCalledWith('SIGTERM')

      mockProcess.emit('close', 143)
      await expect(handle.result).rejects.toThrow()
    })

    it('should include --output-format stream-json --verbose in args', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)

      const sendChunk = jest.fn().mockResolvedValue(undefined)

      const handle = runClaudeCode({ message: 'hello', sendChunk })

      mockProcess.emit('close', 0)

      await handle.result

      const spawnCall = spawn.mock.calls[0]
      const args = spawnCall[1] as string[]
      expect(args).toContain('--output-format')
      expect(args).toContain('stream-json')
      expect(args).toContain('--verbose')
    })

    it('should pass the provided model to spawn args via --model', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)

      const sendChunk = jest.fn().mockResolvedValue(undefined)

      const handle = runClaudeCode({ message: 'hello', sendChunk, model: 'claude-opus-4-8' })

      mockProcess.emit('close', 0)

      await handle.result

      const args = spawn.mock.calls[0][1] as string[]
      const modelIdx = args.indexOf('--model')
      expect(modelIdx).toBeGreaterThan(-1)
      expect(args[modelIdx + 1]).toBe('claude-opus-4-8')
    })

    it('should log model resolution via config when options.model is set', async () => {
      const { spawn } = require('child_process')
      const { logger } = require('../../src/logger')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)

      const sendChunk = jest.fn().mockResolvedValue(undefined)

      const originalEnv = process.env
      process.env = { ...originalEnv }
      delete process.env.ANTHROPIC_MODEL
      _resetCleanEnvCache()
      try {
        const handle = runClaudeCode({ message: 'hello', sendChunk, model: 'claude-opus-4-8' })
        mockProcess.emit('close', 0)
        await handle.result

        const logged = (logger.debug as jest.Mock).mock.calls
          .concat((logger.info as jest.Mock).mock.calls)
          .map((c: unknown[]) => String(c[0]))
        expect(logged.some((m) => m.includes('model resolved: claude-opus-4-8') && m.includes('source=config'))).toBe(true)
      } finally {
        process.env = originalEnv
        _resetCleanEnvCache()
      }
    })

    it('should log model resolution via ANTHROPIC_MODEL env when options.model is unset', async () => {
      const { spawn } = require('child_process')
      const { logger } = require('../../src/logger')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)

      const sendChunk = jest.fn().mockResolvedValue(undefined)

      const originalEnv = process.env
      process.env = { ...originalEnv, ANTHROPIC_MODEL: 'claude-3-5-haiku-latest' }
      _resetCleanEnvCache()
      try {
        const handle = runClaudeCode({ message: 'hello', sendChunk })
        mockProcess.emit('close', 0)
        await handle.result

        const logged = (logger.debug as jest.Mock).mock.calls
          .concat((logger.info as jest.Mock).mock.calls)
          .map((c: unknown[]) => String(c[0]))
        expect(logged.some((m) =>
          m.includes('model resolved: claude-3-5-haiku-latest') &&
          m.includes('ANTHROPIC_MODEL') &&
          m.includes('source=env') &&
          m.includes('--model omitted'),
        )).toBe(true)
      } finally {
        process.env = originalEnv
        _resetCleanEnvCache()
      }
    })

    it('should log model resolution via default when neither model nor env is set', async () => {
      const { spawn } = require('child_process')
      const { logger } = require('../../src/logger')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)

      const sendChunk = jest.fn().mockResolvedValue(undefined)

      const originalEnv = process.env
      process.env = { ...originalEnv }
      delete process.env.ANTHROPIC_MODEL
      _resetCleanEnvCache()
      try {
        const handle = runClaudeCode({ message: 'hello', sendChunk })
        mockProcess.emit('close', 0)
        await handle.result

        const logged = (logger.debug as jest.Mock).mock.calls
          .concat((logger.info as jest.Mock).mock.calls)
          .map((c: unknown[]) => String(c[0]))
        expect(logged.some((m) => m.includes('model resolved: claude-sonnet-4-6') && m.includes('source=default'))).toBe(true)
      } finally {
        process.env = originalEnv
        _resetCleanEnvCache()
      }
    })

    it('should default --model to claude-sonnet-4-6 in spawn args when neither model nor ANTHROPIC_MODEL env is set', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)

      const sendChunk = jest.fn().mockResolvedValue(undefined)

      const originalEnv = process.env
      process.env = { ...originalEnv }
      delete process.env.ANTHROPIC_MODEL
      _resetCleanEnvCache()
      try {
        const handle = runClaudeCode({ message: 'hello', sendChunk })

        mockProcess.emit('close', 0)

        await handle.result

        const args = spawn.mock.calls[0][1] as string[]
        const modelIdx = args.indexOf('--model')
        expect(modelIdx).toBeGreaterThan(-1)
        expect(args[modelIdx + 1]).toBe('claude-sonnet-4-6')
      } finally {
        process.env = originalEnv
        _resetCleanEnvCache()
      }
    })

    it('should NOT pass --model when model is not set but ANTHROPIC_MODEL env is present (let CLI honor env)', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)

      const sendChunk = jest.fn().mockResolvedValue(undefined)

      const originalEnv = process.env
      process.env = { ...originalEnv, ANTHROPIC_MODEL: 'claude-3-5-haiku-latest' }
      _resetCleanEnvCache()
      try {
        const handle = runClaudeCode({ message: 'hello', sendChunk })

        mockProcess.emit('close', 0)

        await handle.result

        const args = spawn.mock.calls[0][1] as string[]
        expect(args).not.toContain('--model')
      } finally {
        process.env = originalEnv
        _resetCleanEnvCache()
      }
    })

    it('should let options.model win over ANTHROPIC_MODEL env (JSON config > env)', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)

      const sendChunk = jest.fn().mockResolvedValue(undefined)

      const originalEnv = process.env
      process.env = { ...originalEnv, ANTHROPIC_MODEL: 'claude-3-5-haiku-latest' }
      _resetCleanEnvCache()
      try {
        const handle = runClaudeCode({ message: 'hello', sendChunk, model: 'claude-opus-4-8' })

        mockProcess.emit('close', 0)

        await handle.result

        const args = spawn.mock.calls[0][1] as string[]
        const modelIdx = args.indexOf('--model')
        expect(modelIdx).toBeGreaterThan(-1)
        expect(args[modelIdx + 1]).toBe('claude-opus-4-8')
      } finally {
        process.env = originalEnv
        _resetCleanEnvCache()
      }
    })

    it('should treat empty/whitespace model as unset and fall back to default when no env', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)

      const sendChunk = jest.fn().mockResolvedValue(undefined)

      const originalEnv = process.env
      process.env = { ...originalEnv }
      delete process.env.ANTHROPIC_MODEL
      _resetCleanEnvCache()
      try {
        const handle = runClaudeCode({ message: 'hello', sendChunk, model: '   ' })

        mockProcess.emit('close', 0)

        await handle.result

        const args = spawn.mock.calls[0][1] as string[]
        const modelIdx = args.indexOf('--model')
        expect(modelIdx).toBeGreaterThan(-1)
        expect(args[modelIdx + 1]).toBe('claude-sonnet-4-6')
      } finally {
        process.env = originalEnv
        _resetCleanEnvCache()
      }
    })

    it('should treat whitespace-only ANTHROPIC_MODEL env as unset and fall back to default', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)

      const sendChunk = jest.fn().mockResolvedValue(undefined)

      const originalEnv = process.env
      process.env = { ...originalEnv, ANTHROPIC_MODEL: '   ' }
      _resetCleanEnvCache()
      try {
        const handle = runClaudeCode({ message: 'hello', sendChunk })

        mockProcess.emit('close', 0)

        await handle.result

        const args = spawn.mock.calls[0][1] as string[]
        const modelIdx = args.indexOf('--model')
        expect(modelIdx).toBeGreaterThan(-1)
        expect(args[modelIdx + 1]).toBe('claude-sonnet-4-6')
      } finally {
        process.env = originalEnv
        _resetCleanEnvCache()
      }
    })

    it('should handle NDJSON lines split across multiple data events', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)

      const sendChunk = jest.fn().mockResolvedValue(undefined)

      const handle = runClaudeCode({ message: 'hello', sendChunk })

      // Split a NDJSON line across two data events
      const fullLine = makeResultLine('split result')
      const half1 = fullLine.substring(0, 10)
      const half2 = fullLine.substring(10) + '\n'

      mockProcess.emitStdout('data', Buffer.from(half1))
      mockProcess.emitStdout('data', Buffer.from(half2))
      mockProcess.emit('close', 0)

      const result = await handle.result

      expect(result.text).toBe('split result')
    })

    it('should not kill process if already killed', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)
      const sendChunk = jest.fn().mockResolvedValue(undefined)
      const handle = runClaudeCode({ message: 'hello', sendChunk })
      mockProcess.killed = true
      handle.cancel()
      expect(mockProcess.kill).not.toHaveBeenCalled()
      mockProcess.emit('close', 0)
      await handle.result
    })

    it('should send SIGKILL after SIGTERM if process is still running', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)
      const sendChunk = jest.fn().mockResolvedValue(undefined)
      const handle = runClaudeCode({ message: 'hello', sendChunk })
      handle.cancel() // calls killFn → SIGTERM
      expect(mockProcess.kill).toHaveBeenCalledWith('SIGTERM')
      jest.advanceTimersByTime(5000) // CHAT_SIGKILL_DELAY
      // process still not killed
      expect(mockProcess.kill).toHaveBeenCalledWith('SIGKILL')
      mockProcess.emit('close', 143)
      await expect(handle.result).rejects.toThrow()
    })

    it('should not send SIGKILL if process was killed before delay', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)
      const sendChunk = jest.fn().mockResolvedValue(undefined)
      const handle = runClaudeCode({ message: 'hello', sendChunk })
      handle.cancel() // SIGTERM
      mockProcess.killed = true // process dies before SIGKILL timer
      jest.advanceTimersByTime(5000)
      expect(mockProcess.kill).toHaveBeenCalledTimes(1) // only SIGTERM
      expect(mockProcess.kill).not.toHaveBeenCalledWith('SIGKILL')
      mockProcess.emit('close', 143)
      await expect(handle.result).rejects.toThrow()
    })

    it('should reject when exit code is null', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)
      const sendChunk = jest.fn().mockResolvedValue(undefined)
      const handle = runClaudeCode({ message: 'hello', sendChunk })
      mockProcess.emit('close', null)
      await expect(handle.result).rejects.toThrow()
    })

    it('should set e2eExecutionId and e2eTestCaseId env vars from policyContext', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)
      const sendChunk = jest.fn().mockResolvedValue(undefined)
      const handle = runClaudeCode({
        message: 'hello',
        sendChunk,
        policyContext: {
          e2eExecutionId: 'exec-123',
          e2eTestCaseId: 'tc-456',
        },
      })
      mockProcess.emit('close', 0)
      await handle.result
      const env = spawn.mock.calls[0][2].env
      expect(env).toHaveProperty('AI_SUPPORT_E2E_EXECUTION_ID', 'exec-123')
      expect(env).toHaveProperty('AI_SUPPORT_E2E_TEST_CASE_ID', 'tc-456')
    })

    it('should set browserSessionId env var from policyContext', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)
      const sendChunk = jest.fn().mockResolvedValue(undefined)
      const handle = runClaudeCode({
        message: 'hello',
        sendChunk,
        policyContext: { browserSessionId: 'sess-abc' },
      })
      mockProcess.emit('close', 0)
      await handle.result
      const env = spawn.mock.calls[0][2].env
      expect(env).toHaveProperty('AI_SUPPORT_BROWSER_SESSION_ID', 'sess-abc')
    })

    it('should apply envVarsOverride to spawn environment', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)
      const sendChunk = jest.fn().mockResolvedValue(undefined)
      const handle = runClaudeCode({
        message: 'hello',
        sendChunk,
        envVarsOverride: {
          ANTHROPIC_API_KEY: 'sk-web-override',
          ANTHROPIC_MODEL: 'claude-sonnet-4-6',
          GIT_AUTHOR_NAME: 'Bot',
        },
      })
      mockProcess.emit('close', 0)
      await handle.result
      const env = spawn.mock.calls[0][2].env
      expect(env).toHaveProperty('ANTHROPIC_API_KEY', 'sk-web-override')
      expect(env).toHaveProperty('ANTHROPIC_MODEL', 'claude-sonnet-4-6')
      expect(env).toHaveProperty('GIT_AUTHOR_NAME', 'Bot')
    })

    it('should let envVarsOverride win over cleanEnv values', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)
      const sendChunk = jest.fn().mockResolvedValue(undefined)

      const originalEnv = process.env
      process.env = { ...originalEnv, ANTHROPIC_API_KEY: 'sk-local-only' }
      _resetCleanEnvCache()
      try {
        const handle = runClaudeCode({
          message: 'hello',
          sendChunk,
          envVarsOverride: { ANTHROPIC_API_KEY: 'sk-web' },
        })
        mockProcess.emit('close', 0)
        await handle.result
        const env = spawn.mock.calls[0][2].env
        expect(env.ANTHROPIC_API_KEY).toBe('sk-web')
      } finally {
        process.env = originalEnv
        _resetCleanEnvCache()
      }
    })

    it('should keep cleanEnv values when envVarsOverride does not include that key', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)
      const sendChunk = jest.fn().mockResolvedValue(undefined)

      const originalEnv = process.env
      process.env = { ...originalEnv, ANTHROPIC_API_KEY: 'sk-local-kept' }
      _resetCleanEnvCache()
      try {
        const handle = runClaudeCode({
          message: 'hello',
          sendChunk,
          envVarsOverride: { ANTHROPIC_MODEL: 'claude-sonnet-4-6' },
        })
        mockProcess.emit('close', 0)
        await handle.result
        const env = spawn.mock.calls[0][2].env
        expect(env.ANTHROPIC_API_KEY).toBe('sk-local-kept')
        expect(env.ANTHROPIC_MODEL).toBe('claude-sonnet-4-6')
      } finally {
        process.env = originalEnv
        _resetCleanEnvCache()
      }
    })

    it('should win over awsEnv when same key is set', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)
      const sendChunk = jest.fn().mockResolvedValue(undefined)
      const handle = runClaudeCode({
        message: 'hello',
        sendChunk,
        awsEnv: { AWS_REGION: 'us-east-1' },
        envVarsOverride: { AWS_REGION: 'ap-northeast-1' },
      })
      mockProcess.emit('close', 0)
      await handle.result
      const env = spawn.mock.calls[0][2].env
      expect(env.AWS_REGION).toBe('ap-northeast-1')
    })

    it('should not change spawn env when envVarsOverride is undefined', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)
      const sendChunk = jest.fn().mockResolvedValue(undefined)
      const handle = runClaudeCode({ message: 'hello', sendChunk })
      mockProcess.emit('close', 0)
      await handle.result
      const env = spawn.mock.calls[0][2].env
      // envVarsOverride 未指定でもエラーにならず、policyContext 等が混入しない
      expect(env).not.toHaveProperty('AI_SUPPORT_TENANT_CODE')
    })

    it('should skip non-string and empty values in envVarsOverride', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)
      const sendChunk = jest.fn().mockResolvedValue(undefined)
      const handle = runClaudeCode({
        message: 'hello',
        sendChunk,
        envVarsOverride: {
          VALID: 'ok',
          EMPTY: '',
          NULLY: null as unknown as string,
          NUMERIC: 42 as unknown as string,
          UNDEFINED: undefined as unknown as string,
          BOOLY: true as unknown as string,
          OBJECTY: {} as unknown as string,
        },
      })
      mockProcess.emit('close', 0)
      await handle.result
      const env = spawn.mock.calls[0][2].env
      expect(env.VALID).toBe('ok')
      expect(env.EMPTY).toBeUndefined()
      expect(env.NULLY).toBeUndefined()
      expect(env.NUMERIC).toBeUndefined()
      expect(env.UNDEFINED).toBeUndefined()
      expect(env.BOOLY).toBeUndefined()
      expect(env.OBJECTY).toBeUndefined()
    })

    it('should clear sigkillTimer when close event fires after cancel', async () => {
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)
      const sendChunk = jest.fn().mockResolvedValue(undefined)
      const handle = runClaudeCode({ message: 'hello', sendChunk })
      // Advance past CHAT_TIMEOUT to trigger SIGTERM + start sigkillTimer
      jest.advanceTimersByTime(300_000)
      expect(mockProcess.kill).toHaveBeenCalledWith('SIGTERM')
      // Process closes before SIGKILL delay — sigkillTimer should be cleared
      mockProcess.emit('close', 143)
      await expect(handle.result).rejects.toThrow()
      // Advance past SIGKILL delay — kill should NOT have been called with SIGKILL
      jest.advanceTimersByTime(5_000)
      expect(mockProcess.kill).not.toHaveBeenCalledWith('SIGKILL')
    })
  })

  describe('branch coverage: args with spaces, pid=null, sigkillTimer on error', () => {
    beforeEach(() => {
      jest.clearAllMocks()
      jest.useFakeTimers()
    })
    afterEach(() => {
      jest.useRealTimers()
    })

    it('argument containing space → wrapped in quotes in debug log（line 121 branch [0]）', async () => {
      // Cover: a.includes(' ') ? `"${a}"` : a  when argument contains space
      // Pass a systemPrompt with spaces so it gets added to args (with quotes in debug log)
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)
      const sendChunk = jest.fn().mockResolvedValue(undefined)

      // Use systemPrompt with spaces
      const handle = runClaudeCode({
        message: 'hello',
        sendChunk,
        systemPrompt: 'You are an AI assistant',  // contains spaces → quotes in debug log
      })

      // Emit events synchronously to avoid timeout
      mockProcess.emitStdout('data', Buffer.from('{"type":"result","subtype":"success","result":"done","session_id":"s1"}\n'))
      mockProcess.emit('close', 0)
      await handle.result

      expect(spawn).toHaveBeenCalled()
    })

    it('error event with sigkillTimer set → clears sigkillTimer（line 186 branch [0]）', async () => {
      // Cover: if (sigkillTimer) clearTimeout(sigkillTimer)  when sigkillTimer IS set
      // We need to trigger SIGTERM (which sets sigkillTimer) then emit error before sigkill fires
      const { spawn } = require('child_process')
      const mockProcess = createMockChildProcess()
      spawn.mockReturnValue(mockProcess)
      const sendChunk = jest.fn().mockResolvedValue(undefined)

      const handle = runClaudeCode({ message: 'hello', sendChunk })

      // Advance past CHAT_TIMEOUT to trigger SIGTERM + sigkillTimer
      jest.advanceTimersByTime(300_000)
      expect(mockProcess.kill).toHaveBeenCalledWith('SIGTERM')

      // Now emit an error event — this should clear sigkillTimer
      mockProcess.emit('error', new Error('Process crashed'))

      await expect(handle.result).rejects.toThrow()

      // Advance past SIGKILL delay — SIGKILL should NOT have been called (timer cleared)
      jest.advanceTimersByTime(5_000)
      expect(mockProcess.kill).not.toHaveBeenCalledWith('SIGKILL')
    })

    describe('bundled plugin auto-attachment', () => {
      afterEach(() => {
        const { resolveValidPluginDir } = require('../../src/commands/plugin-dir')
        ;(resolveValidPluginDir as jest.Mock).mockReset()
      })

      it('should always call resolveValidPluginDir and add --plugin-dir when a path is returned', async () => {
        const { spawn } = require('child_process')
        const { resolveValidPluginDir } = require('../../src/commands/plugin-dir')
        ;(resolveValidPluginDir as jest.Mock).mockReturnValue('/opt/app/dist/plugin')
        const mockProcess = createMockChildProcess()
        spawn.mockReturnValue(mockProcess)
        const sendChunk = jest.fn().mockResolvedValue(undefined)

        const handle = runClaudeCode({ message: 'hello', sendChunk })
        mockProcess.emit('close', 0)
        await handle.result

        expect(resolveValidPluginDir).toHaveBeenCalledTimes(1)
        const args = spawn.mock.calls[0][1] as string[]
        const idx = args.indexOf('--plugin-dir')
        expect(idx).toBeGreaterThan(-1)
        expect(args[idx + 1]).toBe('/opt/app/dist/plugin')
      })

      it('should omit --plugin-dir when resolveValidPluginDir returns null (bundled plugin missing)', async () => {
        const { spawn } = require('child_process')
        const { resolveValidPluginDir } = require('../../src/commands/plugin-dir')
        ;(resolveValidPluginDir as jest.Mock).mockReturnValue(null)
        const mockProcess = createMockChildProcess()
        spawn.mockReturnValue(mockProcess)
        const sendChunk = jest.fn().mockResolvedValue(undefined)

        const handle = runClaudeCode({ message: 'hello', sendChunk })
        mockProcess.emit('close', 0)
        await handle.result

        expect(resolveValidPluginDir).toHaveBeenCalledTimes(1)
        const args = spawn.mock.calls[0][1] as string[]
        expect(args).not.toContain('--plugin-dir')
      })
    })
  })
})
