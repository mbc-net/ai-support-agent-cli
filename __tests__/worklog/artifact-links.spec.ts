import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { runWorklogHook } from '../../src/worklog/hook-command'
import * as evidence from '../../src/worklog/transcript-evidence'
import { countDroppedArtifactLinks, pruneArtifactState } from '../../src/worklog/artifact-transcript'
import * as transcriptFile from '../../src/worklog/transcript-file'
import { runWorklogTarget } from '../../src/worklog/target-command'
import { discardUnsentRecords } from '../../src/worklog/unsent-records'
import * as files from '../../src/worklog/worklog-files'

const { hookErrorsPath, spoolIncomingDir, userConfigPath, worklogDir, writeWorklogJson } = files

/*
 * Transcript lines as Claude Code 2.1.326 - 2.1.352 writes them (observed key
 * names; all values are made up).
 */
describe('links to pages that an AI tool made', () => {
  const sessionId = '11111111-2222-4333-8444-555555555555'
  const page = (id: string) => `https://claude.ai/artifact/${id}`
  let root: string
  let configDir: string
  let work: string
  let transcript: string
  let project: string
  let ids = 0
  const previousClaudeDir = process.env.CLAUDE_CONFIG_DIR

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'worklog-artifacts-')))
    configDir = path.join(root, 'config')
    work = path.join(root, 'work')
    project = path.join(root, 'claude', 'projects', 'example')
    fs.mkdirSync(work)
    fs.mkdirSync(project, { recursive: true })
    process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude')
    transcript = path.join(project, `${sessionId}.jsonl`)
    configure()
  })
  afterEach(() => {
    jest.restoreAllMocks()
    if (previousClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousClaudeDir
    fs.rmSync(root, { recursive: true, force: true })
  })

  const destination = (project: string) => ({ visibility: 'internal', subjectTenantCode: 'example', subjectProjectCode: project })
  function configure(extra: object = {}) {
    writeWorklogJson(userConfigPath(configDir), { version: 1, rules: [], default: destination('ONE'), hookSource: { claude_code: 'mbc', codex: 'mbc' }, ...extra })
  }
  const base = () => ({ session_id: sessionId, cwd: work, transcript_path: transcript })
  const start = (source = 'startup') => runWorklogHook('mbc', { ...base(), hook_event_name: 'SessionStart', source }, configDir)
  const prompt = (extra: object = {}) => runWorklogHook('mbc', { ...base(), hook_event_name: 'UserPromptSubmit', prompt: 'go', ...extra }, configDir)
  /** The event that the Stop hook stored. */
  async function stop(extra: object = {}): Promise<Record<string, any> | undefined> {
    const directory = spoolIncomingDir(configDir)
    const names = () => fs.existsSync(directory) ? fs.readdirSync(directory).filter(name => !name.startsWith('transcript-gap')) : []
    const before = new Set(names())
    await runWorklogHook('mbc', { ...base(), hook_event_name: 'Stop', last_assistant_message: 'done', ...extra }, configDir)
    const [added] = names().filter(name => !before.has(name))
    return added && JSON.parse(fs.readFileSync(path.join(directory, added), 'utf8'))
  }
  const stateFile = () => path.join(worklogDir(configDir), 'artifacts', 'state', `claude_code-${sessionId}.json`)

  type Row = Record<string, unknown>
  function append(rows: Row[], file = transcript, at = Date.now()) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.appendFileSync(file, rows.map(row => `${JSON.stringify({ timestamp: new Date(at).toISOString(), sessionId, ...row })}\n`).join(''))
  }
  function call(name: string, input: Row, content: unknown, toolUseResult?: unknown, block: Row = {}): [Row, Row] {
    const id = `toolu_${++ids}`
    return [
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, ...block }] }, toolUseResult },
    ]
  }
  const publish = (id: string, title = 'Example plan', block: Row = {}) => call(
    'Artifact', { action: 'publish', title: 'Input title', type_url: page('type-page') }, `Created ${page(id)} from ${page('type-page')}`,
    { url: page(id), title, owned: true, version: '1', type: { url: page('type-page'), release: '1' } }, block)
  const remove = (id: string, deleted = true) => call(
    'Artifact', { action: 'delete', url: page(id) }, `Deleted ${page(id)}.`, { artifact_delete: { deleted, url: page(id) } })
  const editNode = { verb: 'update', ref: { object: 'node', id: 'n1' }, engine: 'prose', payload: { ops: [{ op: 'replace' }] } }
  const createNode = { verb: 'create', object: 'node', engine: 'widget', payload: { parent: { object: 'file', id: 'f1' }, code: '' } }
  const comment = { verb: 'create', object: 'utterance', payload: { parent: { object: 'node', id: 'n1' } } }
  function docs(id: string, { name, verdict = 'allow', artifactUrl = page(id), tool = 'mcp__claude_ai_Claude_Docs__batch', batch = name === undefined ? [editNode] : [] }: { name?: string; verdict?: string; artifactUrl?: string; tool?: string; batch?: unknown } = {}) {
    const container = name === undefined ? { kind: 'project', id: 'internal-id' } : { kind: 'project', create: { name, doc: {} } }
    const content = [{ type: 'text', text: `${JSON.stringify({ verdict, acks: [], frame: { slug: 'internal-id', url: page(id), artifactUrl } })}\n\nOpen it: ${page('other')}\n` }]
    return call(tool, { batch, container }, content, content)
  }
  const link = (id: string, extra: object = {}) => ({ provider: 'claude', kind: 'artifact', action: 'upsert', title: 'Example plan', url: page(id), ...extra })

  async function begin() {
    await start()
    await prompt()
  }

  describe('which calls count', () => {
    beforeEach(begin)

    it('records a published page, an edited document and a deleted page', async () => {
      append([...publish('a1'), ...docs('d1', { name: 'Example document' }), ...docs('d2'), ...remove('x1')])
      expect((await stop())?.artifactLinks).toEqual([
        link('a1'), link('d1', { kind: 'doc', title: 'Example document' }),
        { provider: 'claude', kind: 'doc', action: 'upsert', url: page('d2') },
        { provider: 'claude', kind: 'artifact', action: 'remove', url: page('x1') },
      ])
    })

    it.each<[string, () => Row[]]>([
      ['opening a page', () => call('Artifact', { action: 'open', url: page('a') }, 'Opened', { url: page('a'), title: 'x', opened: true })],
      ['a quickstart', () => call('Artifact', { action: 'quickstart' }, page('a'), { quickstart: { match: { type_url: page('a') } } })],
      ['an error', () => publish('a', 'x', { is_error: true })],
      ['a refused call', () => call('Artifact', { action: 'publish' }, 'refused', 'User rejected tool use')],
      ['a result without details', () => call('Artifact', { action: 'publish' }, `Created ${page('a')}`)],
      ['a deletion that did not happen', () => remove('a', false)],
      ['a refused document change', () => docs('a', { verdict: 'deny' })],
      ['two different addresses', () => docs('a', { artifactUrl: page('b') })],
      ['reading a document', () => docs('a', { tool: 'mcp__claude_ai_Claude_Docs__read' })],
      ['a batch that only reads', () => docs('a', { batch: [{ verb: 'read', ref: { object: 'node', id: 'n1' } }] })],
      ['a batch that only comments', () => docs('a', { batch: [comment, { ...editNode, ref: { object: 'utterance', id: 'u1' } }] })],
      ['an empty batch', () => docs('a', { batch: [] })],
      ['a batch in an unknown form', () => docs('a', { batch: { verb: 'update', ref: { object: 'node' } } })],
      ['an unknown tool', () => docs('a', { tool: 'mcp__example__publish_version' })],
      ['a call without a result', () => publish('a').slice(0, 1)],
      ['a result without its call', () => publish('a').slice(1)],
      ['a page of another host', () => call('Artifact', { action: 'publish' }, '', { url: 'https://claude.ai.example.com/artifact/a' })],
      ['a longer path', () => call('Artifact', { action: 'publish' }, '', { url: `${page('a')}/edit` })],
      ['user information', () => call('Artifact', { action: 'publish' }, '', { url: 'https://u:p@claude.ai/artifact/a' })],
      ['a port', () => call('Artifact', { action: 'publish' }, '', { url: 'https://claude.ai:443/artifact/a' })],
      ['an address in the reply', () => [{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `Artifact "tool_use" ${page('a')}` }] } }]],
      ['a copy of an API request', () => publish('a').map(row => ({ ...row, type: 'api-request-blob' }))],
    ])('ignores %s', async (_label, rows) => {
      append(rows())
      const event = await stop()
      expect(event).toMatchObject({ kind: 'final', text: 'done' })
      expect(event).not.toHaveProperty('artifactLinks')
    })

    it.each([['creates', createNode], ['edits', editNode]])('records a batch that %s a part of a document besides a comment', async (_label, operation) => {
      append(docs('d1', { batch: [comment, operation] }))
      expect((await stop())?.artifactLinks).toEqual([{ provider: 'claude', kind: 'doc', action: 'upsert', url: page('d1') }])
    })

    it('finds the result once although the transcript has copies of the lines before and after it', async () => {
      const rows = publish('a1')
      const copies = rows.map(row => ({ type: 'api-request-blob', message: row.message, timestamp: undefined }))
      append([...copies, ...rows, ...copies])
      expect((await stop())?.artifactLinks).toEqual([link('a1')])
    })

    it('drops the query and the fragment', async () => {
      append(call('Artifact', { action: 'publish' }, '', { url: `${page('a1')}?key=synthetic#part` }))
      expect((await stop())?.artifactLinks).toEqual([{ provider: 'claude', kind: 'artifact', action: 'upsert', url: page('a1') }])
    })

    it('redacts and shortens titles', async () => {
      const secret = `ghp_${'a'.repeat(36)}`
      append([...publish('a1', `Plan\u0000 \u202e${secret}\n`), ...publish('a2', '\u{1F600}'.repeat(300)), ...publish('a3', '\u0007')])
      const event = await stop()
      expect(JSON.stringify(event)).not.toContain(secret)
      expect(event?.artifactLinks[0].title).toMatch(/^Plan \[REDACTED:[a-z_]+\]$/)
      expect(Array.from(event?.artifactLinks[1].title)).toHaveLength(200)
      expect(event?.artifactLinks[2]).not.toHaveProperty('title')
    })

    it('merges the calls for one page', async () => {
      append([...publish('a1', 'First'), ...publish('a2'), ...publish('a1', 'Second'), ...docs('d1', { name: 'Doc' }), ...docs('d1'), ...remove('a2')])
      expect((await stop())?.artifactLinks).toEqual([
        link('a1', { title: 'Second' }), link('d1', { kind: 'doc', title: 'Doc' }), link('a2', { action: 'remove' }),
      ])
    })

    it('keeps 10 links and counts the others', async () => {
      append(Array.from({ length: 13 }, (_value, index) => publish(`a${index}`)).flat())
      expect((await stop())?.artifactLinks).toHaveLength(10)
      expect(countDroppedArtifactLinks(configDir)).toBe(3)
    })

    it('reads subagents and workflow agents of the session only', async () => {
      const directory = path.join(project, sessionId, 'subagents')
      append(publish('s1'), path.join(directory, 'agent-one.jsonl'))
      append(publish('s2'), path.join(directory, 'workflows', 'wf-1', 'agent-two.jsonl'))
      append(publish('no'), path.join(directory, 'workflows', 'wf-1', 'journal.jsonl'))
      append(publish('no'), path.join(project, 'other-session', 'subagents', 'agent-one.jsonl'))
      const outside = path.join(root, 'agent-outside.jsonl')
      append(publish('no'), outside)
      fs.symlinkSync(outside, path.join(directory, 'agent-link.jsonl'))
      expect((await stop())?.artifactLinks).toEqual([link('s1'), link('s2')])
      append(publish('s3'), path.join(directory, 'agent-one.jsonl'))
      expect((await stop())?.artifactLinks).toEqual([link('s3')])
    })

    it('does not read a transcript outside the folder of the AI tool or one that is a link', async () => {
      const outside = path.join(root, `${sessionId}.jsonl`)
      append(publish('no'), outside)
      expect(await stop({ transcript_path: outside })).not.toHaveProperty('artifactLinks')
      fs.symlinkSync(outside, transcript)
      expect(await stop()).not.toHaveProperty('artifactLinks')
    })
  })

  describe('which part of the transcript is read', () => {
    it('continues where the previous reply ended, also for a result that was written late', async () => {
      await begin()
      const [use, result] = publish('late')
      append([...publish('a1'), use])
      expect((await stop())?.artifactLinks).toEqual([link('a1')])
      append([result])
      await prompt()
      append(publish('a2'))
      expect((await stop())?.artifactLinks).toEqual([link('late'), link('a2')])
      expect(await stop()).not.toHaveProperty('artifactLinks')
    })

    it('waits for the end of an incomplete line', async () => {
      await begin()
      const [use, result] = publish('a1')
      append([use])
      const line = `${JSON.stringify({ timestamp: new Date().toISOString(), ...result })}\n`
      fs.appendFileSync(transcript, line.slice(0, 100))
      expect(await stop()).not.toHaveProperty('artifactLinks')
      fs.appendFileSync(transcript, line.slice(100))
      expect((await stop())?.artifactLinks).toEqual([link('a1')])
    })

    // Observed: the transcript of a fork does not exist at the first prompt. The old lines are copied later, with their old time.
    it('does not take over the pages of the conversation that a fork copies', async () => {
      await start('fork')
      await prompt()
      append(publish('old'), transcript, Date.now() - 60_000)
      append(publish('new'))
      expect((await stop())?.artifactLinks).toEqual([link('new')])
    })

    it('does not pick up what happened before a resumed session', async () => {
      await begin()
      await stop()
      append(publish('elsewhere'))
      await start('resume')
      await prompt()
      append(publish('new'))
      expect((await stop())?.artifactLinks).toEqual([link('new')])
    })

    it('starts at the next prompt when it was not active at the last one', async () => {
      append(publish('old'))
      expect(await stop()).not.toHaveProperty('artifactLinks')
      expect(fs.existsSync(stateFile())).toBe(false)
      await prompt()
      append(publish('new'))
      expect((await stop())?.artifactLinks).toEqual([link('new')])
    })

    it('reads and keeps nothing while the folder is not recorded, and does not catch up later', async () => {
      await begin()
      append(publish('unfinished').slice(0, 1))
      await stop()
      expect(fs.existsSync(stateFile())).toBe(true)
      configure({ rules: [{ match: { path: work }, record: false }] })
      const open = jest.spyOn(transcriptFile, 'openClaudeTranscript')
      append(publish('hidden'))
      await prompt()
      expect(await stop()).toBeUndefined()
      expect(open).not.toHaveBeenCalled()
      expect(fs.existsSync(stateFile())).toBe(false)
      configure()
      await prompt()
      append(publish('new'))
      expect((await stop())?.artifactLinks).toEqual([link('new')])
      expect(open).toHaveBeenCalled()
    })

    it('does not carry pages of an earlier reply into another destination', async () => {
      await begin()
      const [use, result] = publish('one')
      append([use])
      await stop()
      append([result])
      configure({ default: destination('TWO') })
      await prompt()
      append(publish('two'))
      expect(await stop()).toMatchObject({ destination: destination('TWO'), artifactLinks: [link('two')] })
    })

    it('files the pages of a reply with that reply when the destination changes meanwhile', async () => {
      await begin()
      const [use, result] = publish('earlier')
      append([use])
      await stop()
      await new Promise(resolve => setTimeout(resolve, 5))
      await prompt()
      append([result, ...publish('now')])
      configure({ default: destination('TWO') })
      expect(await stop()).toMatchObject({ destination: destination('TWO'), artifactLinks: [link('now')] })
    })

    it('continues with the next reply when there is too much to read', async () => {
      await begin()
      const filler = { type: 'attachment', text: 'x'.repeat(1024 * 1024) }
      append([...publish('a1'), ...Array.from({ length: 40 }, () => filler), ...publish('a2')])
      expect((await stop())?.artifactLinks).toEqual([link('a1')])
      expect((await stop())?.artifactLinks).toEqual([link('a2')])
    })

    it('reads a long reply at once', async () => {
      await begin()
      const filler = { type: 'attachment', text: 'x'.repeat(1024 * 1024) }
      append([...publish('a1'), ...Array.from({ length: 28 }, () => filler), ...publish('a2')])
      expect((await stop())?.artifactLinks).toEqual([link('a1'), link('a2')])
    })

    it('skips a line that is too long', async () => {
      await begin()
      append([...publish('a1'), { type: 'attachment', text: `Artifact "tool_use" ${'x'.repeat(5 * 1024 * 1024)}` }, ...publish('a2')])
      expect((await stop())?.artifactLinks).toEqual([link('a1'), link('a2')])
    })

    it('stops reading after its time limit and still stores the reply', async () => {
      await begin()
      append(publish('a1'))
      const now = jest.spyOn(performance, 'now')
      let time = 0
      now.mockImplementation(() => time += 1000)
      expect(await stop()).toMatchObject({ text: 'done' })
      now.mockRestore()
      expect((await stop())?.artifactLinks).toEqual([link('a1')])
    })

    it('loses nothing when the time ends before the first line of a long part', async () => {
      await begin()
      append([...publish('a1'), ...Array.from({ length: 30 }, () => ({ type: 'attachment', text: 'x'.repeat(100 * 1024) })), ...publish('a2')])
      const before = JSON.parse(fs.readFileSync(stateFile(), 'utf8')).main?.offset ?? 0
      // The limit is set, the read is allowed to start, and then the time is over.
      let calls = 0
      const now = jest.spyOn(performance, 'now').mockImplementation(() => ++calls <= 2 ? 0 : 1000)
      expect(await stop()).not.toHaveProperty('artifactLinks')
      now.mockRestore()
      expect(JSON.parse(fs.readFileSync(stateFile(), 'utf8')).main.offset).toBe(before)
      expect((await stop())?.artifactLinks).toEqual([link('a1'), link('a2')])
    })

    it('starts near the end, without old lines, when the transcript was replaced', async () => {
      await begin()
      append([{ type: 'attachment', text: 'x'.repeat(5000) }, ...publish('a1')])
      await stop()
      fs.rmSync(transcript)
      append(publish('old'), transcript, Date.now() - 60_000)
      await prompt()
      append(publish('new'))
      expect((await stop())?.artifactLinks).toEqual([link('new')])
    })

    it('leaves the transcript to another hook of the session that is reading it', async () => {
      await begin()
      append(publish('a1'))
      const lock = `${stateFile()}.lock`
      fs.writeFileSync(lock, '')
      expect(await stop()).toMatchObject({ text: 'done' })
      expect(fs.existsSync(lock)).toBe(true)
      fs.utimesSync(lock, new Date(0), new Date(0))
      expect((await stop())?.artifactLinks).toEqual([link('a1')])
      expect(fs.existsSync(lock)).toBe(false)
    })
  })

  describe('failures and settings', () => {
    beforeEach(begin)

    it('stores the reply when the state is damaged', async () => {
      append(publish('a1'))
      fs.writeFileSync(stateFile(), '{"files":1}')
      expect(await stop()).toMatchObject({ text: 'done' })
      await prompt()
      append(publish('a2'))
      expect((await stop())?.artifactLinks).toEqual([link('a2')])
    })

    it('stores the reply when reading fails, without the reason in the log', async () => {
      append(publish('a1'))
      fs.rmSync(stateFile())
      fs.rmSync(path.dirname(stateFile()), { recursive: true })
      fs.writeFileSync(path.dirname(stateFile()), '')
      expect(await stop()).toMatchObject({ text: 'done' })
      await prompt()
      const log = fs.readFileSync(hookErrorsPath(configDir), 'utf8')
      expect(log).toContain('"reason":"artifact_links_failed"')
      expect(log).not.toContain(sessionId)
    })

    it('reads the same part again when the reply could not be stored', async () => {
      append(publish('a1'))
      const write = files.writeWorklogJson
      const failing = jest.spyOn(files, 'writeWorklogJson').mockImplementation((file, data) => {
        if (path.dirname(file) === spoolIncomingDir(configDir) && !path.basename(file).startsWith('transcript-gap')) throw new Error('disk full')
        write(file, data)
      })
      expect(await stop()).toBeUndefined()
      failing.mockRestore()
      expect(evidence.hasTranscriptEvidenceGap('claude_code', sessionId, configDir)).toBe(false)
      expect((await stop())?.artifactLinks).toEqual([link('a1')])
    })

    it.each([['off', false], ['ask', true], ['auto', true], ['other', false]])('follows artifacts.markdown: %s', async (markdown, used) => {
      configure({ artifacts: { markdown } })
      append(publish('a1'))
      expect('artifactLinks' in (await stop())!).toBe(used)
      expect(fs.existsSync(stateFile())).toBe(used)
    })

    it('stores links with a held reply', async () => {
      configure({ default: undefined })
      await prompt()
      append(publish('a1'))
      expect(await stop()).toMatchObject({ pendingReason: 'no_matching_rule', artifactLinks: [link('a1')] })
    })

    it('forgets the reading position with the unsent records or --no-record', async () => {
      discardUnsentRecords(configDir, sessionId)
      expect(fs.existsSync(stateFile())).toBe(false)
      await prompt()
      expect(fs.existsSync(stateFile())).toBe(true)
      await runWorklogTarget({ session: sessionId, record: false }, { cwd: work, configDir, out: () => undefined, confirm: async () => false })
      expect(fs.existsSync(stateFile())).toBe(false)
    })

    it('removes old reading positions', () => {
      pruneArtifactState(configDir, Date.now())
      expect(fs.existsSync(stateFile())).toBe(true)
      pruneArtifactState(configDir, Date.now() + 31 * 24 * 60 * 60_000)
      expect(fs.existsSync(stateFile())).toBe(false)
    })

    it('does nothing for Codex, whose results are not known', async () => {
      const directory = path.dirname(stateFile())
      const before = fs.readdirSync(directory)
      await prompt({ turn_id: 'turn-1' })
      expect(await stop({ turn_id: 'turn-1' })).not.toHaveProperty('artifactLinks')
      expect(fs.readdirSync(directory)).toEqual(before)
    })
  })

  it('ships the table of tools', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'))
    expect(pkg.scripts.build).toContain('cp src/worklog/artifact-tools.json dist/worklog/artifact-tools.json')
  })
})
