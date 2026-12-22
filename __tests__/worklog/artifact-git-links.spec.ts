import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { getConfigDir } from '../../src/config-manager'
import * as gitLink from '../../src/worklog/artifact-git-link'
import {
  addSkippedGitLinks, buildGitFileUrl, countSkippedGitLinks, FIXED_TEMPORARY_FOLDERS, gitFileLink, isInKnownRepository, matchTrackedPath, mayNameDocument,
  parseGitRemote,
} from '../../src/worklog/artifact-git-link'
import { isGitLinkUrl, wireArtifactLinks } from '../../src/worklog/artifact-links'
import { countDroppedArtifactLinks } from '../../src/worklog/artifact-transcript'
import type { DestinationDecision } from '../../src/worklog/destination'
import { normalizeGitRemote } from '../../src/worklog/git-remote'
import * as gitRepository from '../../src/worklog/git-repository'
import { runWorklogHook } from '../../src/worklog/hook-command'
import * as redaction from '../../src/worklog/redaction'
import { setSessionTarget } from '../../src/worklog/session-targets'
import { runWorklogStatus } from '../../src/worklog/setup-command'
import { spoolIncomingDir, userConfigPath, worklogDir, writeWorklogJson } from '../../src/worklog/worklog-files'

// Node reads the folder for temporary files from the environment it started with, so the tests replace it.
jest.mock('node:os', () => {
  const actual = jest.requireActual<typeof import('node:os')>('node:os')
  return { ...actual, tmpdir: jest.fn(actual.tmpdir), homedir: jest.fn(actual.homedir) }
})
jest.mock('../../src/config-manager', () => ({ ...jest.requireActual('../../src/config-manager'), getConfigDir: jest.fn() }))
const realTmpdir = jest.requireActual<typeof import('node:os')>('node:os').tmpdir
const realHomedir = jest.requireActual<typeof import('node:os')>('node:os').homedir

/** Taken before the tests replace it. */
const realCollectGitLinks = gitLink.collectGitLinks

const parse = (remote: string) => parseGitRemote(normalizeGitRemote(remote) as string)

describe('the address of a file that Git tracks', () => {
  it.each<[string, ReturnType<typeof parseGitRemote>]>([
    ['git@gitlab.com:example/group/repo.git', { host: 'gitlab.com', names: ['example', 'group', 'repo'] }],
    ['git@GitHub.com:owner/repo.git', { host: 'github.com', names: ['owner', 'repo'] }],
    ['gitlab.com:example/repo', { host: 'gitlab.com', names: ['example', 'repo'] }],
    ['https://user:secret@GitLab.com/example/repo.git', { host: 'gitlab.com', names: ['example', 'repo'] }],
    ['https://github.com/owner/repo/', { host: 'github.com', names: ['owner', 'repo'] }],
    ['ssh://git@github.com/owner/repo.git', { host: 'github.com', names: ['owner', 'repo'] }],
    ['git+ssh://github.com/owner/repo', { host: 'github.com', names: ['owner', 'repo'] }],
    ['https://git.example.com/example/repo.git', { host: 'git.example.com' }],
    ['https://gitlab.com.example.com/example/repo.git', { host: 'gitlab.com.example.com' }],
    ['ssh://[::1]/example/repo.git', { host: '[::1]' }],
    ['git@[::1]:example/repo.git', { host: '[::1]' }],
    ['https://github.com/owner/group/repo.git', { host: 'github.com' }],
    ['https://gitlab.com/example.git', { host: 'gitlab.com' }],
    ['https://gitlab.com/example/../repo.git', { host: 'gitlab.com' }],
    ['https://gitlab.com/example/-/repo.git', { host: 'gitlab.com' }],
    ['https://gitlab.com/exa mple/repo.git', { host: 'gitlab.com' }],
    ['https://gitlab.com/example/re%70o.git', { host: 'gitlab.com' }],
    ['ssh://gitlab.com:2222/example/repo.git', undefined],
    ['https://github.com:443/owner/repo.git', undefined],
    ['http://github.com/owner/repo.git', undefined],
    ['git://github.com/owner/repo.git', undefined],
    ['file:///srv/repo.git', undefined],
    ['/srv/repo.git', undefined],
    ['git@git.example.com:example/repo.git', { host: 'git.example.com' }],
    // Only scp-like: a Windows path, or a single-label host that is not bracketed, is not a host.
    ['C:/repo', undefined],
    ['c:/Users/me/repo', undefined],
    ['myhost:example/repo.git', undefined],
    ['git@myhost:example/repo.git', undefined],
    ['git@localhost:example/repo.git', undefined],
  ])('reads %s', (remote, expected) => {
    expect(remote.includes(' ') ? parseGitRemote(remote) : parse(remote)).toEqual(expected)
  })

  it('reads a host without a path', () => {
    expect(parseGitRemote('https://github.com')).toEqual({ host: 'github.com' })
    expect(parseGitRemote('https://')).toBeUndefined()
  })

  const gitlab = { host: 'gitlab.com', names: ['example', 'group', 'repo'] }
  const github = { host: 'github.com', names: ['owner', 'repo'] }

  it('builds the address on the branch, part by part', () => {
    expect(buildGitFileUrl(gitlab, 'main', 'docs/plan.md')).toBe('https://gitlab.com/example/group/repo/-/blob/main/docs/plan.md')
    expect(buildGitFileUrl(github, 'release/1.0', 'docs/計画 #1.md'))
      .toBe('https://github.com/owner/repo/blob/release/1.0/docs/%E8%A8%88%E7%94%BB%20%231.md')
  })

  it('builds no address for a path or branch with `%`, which the server rejects (a `%` left after decoding)', () => {
    expect(buildGitFileUrl(github, 'main', 'docs/100%.md')).toBeUndefined()
    expect(buildGitFileUrl(github, 'release%2F1', 'docs/plan.md')).toBeUndefined()
  })

  it.each([
    ['a branch with a dot segment', '../main', 'plan.md'],
    ['a branch with an empty segment', 'a//b', 'plan.md'],
    ['a path with a dot segment', 'main', 'docs/../plan.md'],
    ['a path with a control character', 'main', 'docs/pl\u0001an.md'],
    ['a very long path', 'main', `${'a'.repeat(2100)}.md`],
  ])('builds no address for %s', (_label, branch, relative) => {
    expect(buildGitFileUrl(gitlab, branch, relative)).toBeUndefined()
  })

  it.each([
    'https://gitlab.com/example/repo/-/blob/main/docs/plan.md',
    'https://gitlab.com/a/b/c/-/blob/feature/x/plan.md',
    'https://github.com/owner/repo/blob/main/docs/plan.md',
    "https://github.com/owner/repo/blob/main/a~!$&'()*+,;=:@-_.b.md",
    'https://github.com/owner/blob/blob/main/plan.md',
    `https://github.com/owner/repo/blob/main/${'a/'.repeat(60)}plan.md`,
    `https://gitlab.com/${'g/'.repeat(9)}repo/-/blob/main/${'a/'.repeat(52)}plan.md`,
  ])('accepts %s', (url) => {
    expect(isGitLinkUrl(url)).toBe(true)
  })

  it.each([
    ['another host', 'https://gitlab.example.com/example/repo/-/blob/main/plan.md'],
    ['a host with a suffix', 'https://evilgithub.com/owner/repo/blob/main/plan.md'],
    ['a host with a prefix', 'https://github.com.example.com/owner/repo/blob/main/plan.md'],
    ['http', 'http://github.com/owner/repo/blob/main/plan.md'],
    ['a port', 'https://github.com:443/owner/repo/blob/main/plan.md'],
    ['user information', 'https://user@github.com/owner/repo/blob/main/plan.md'],
    ['a query', 'https://github.com/owner/repo/blob/main/plan.md?x=1'],
    ['a fragment', 'https://github.com/owner/repo/blob/main/plan.md#top'],
    ['three names on GitHub', 'https://github.com/owner/group/repo/blob/main/plan.md'],
    ['one name on GitLab', 'https://gitlab.com/repo/-/blob/main/plan.md'],
    ['the GitHub form on GitLab', 'https://gitlab.com/example/repo/blob/main/plan.md'],
    ['a dot name', 'https://gitlab.com/example/../-/blob/main/plan.md'],
    ['no file', 'https://github.com/owner/repo/blob/main'],
    ['a dot segment', 'https://github.com/owner/repo/blob/main/../plan.md'],
    ['an encoded dot segment', 'https://github.com/owner/repo/blob/main/%2e%2e/plan.md'],
    ['an encoded slash', 'https://github.com/owner/repo/blob/main/docs%2Fplan.md'],
    ['an encoded backslash', 'https://github.com/owner/repo/blob/main/docs%5Cplan.md'],
    ['a broken escape', 'https://github.com/owner/repo/blob/main/plan%zz.md'],
    ['a trailing escape', 'https://github.com/owner/repo/blob/main/plan.md%'],
    ['an encoded NUL', 'https://github.com/owner/repo/blob/main/plan%00.md'],
    ['an encoded right-to-left override', 'https://github.com/owner/repo/blob/main/pl%E2%80%AEan.md'],
    ['an encoded Arabic letter mark', 'https://github.com/owner/repo/blob/main/pl%D8%9Can.md'],
    ['an encoded left-to-right mark', 'https://github.com/owner/repo/blob/main/pl%E2%80%8Ean.md'],
    ['an encoded right-to-left mark', 'https://github.com/owner/repo/blob/main/pl%E2%80%8Fan.md'],
    ['an encoded left-to-right isolate', 'https://github.com/owner/repo/blob/main/pl%E2%81%A6an.md'],
    ['an encoded pop directional isolate', 'https://github.com/owner/repo/blob/main/pl%E2%81%A9an.md'],
    ['an encoded C1 control', 'https://github.com/owner/repo/blob/main/pl%C2%85an.md'],
    ['an empty segment', 'https://github.com/owner/repo/blob/main//plan.md'],
    ['a space', 'https://github.com/owner/repo/blob/main/my plan.md'],
    ['a long address', `https://github.com/owner/repo/blob/main/${'a'.repeat(2048)}.md`],
    ['a double encoded hyphen', 'https://github.com/o/r/blob/main/glpat%252DAAAAAAAAAAAAAAAAAAAAAAAA.md'],
    ['an encoded percent sign', 'https://gitlab.com/example/repo/-/blob/main/100%25.md'],
    // 64 parts in all at most (names, repository and the rest), as the server counts them.
    ['65 parts on GitHub', `https://github.com/owner/repo/blob/main/${'a/'.repeat(61)}plan.md`],
    ['65 parts on GitLab', `https://gitlab.com/${'g/'.repeat(9)}repo/-/blob/main/${'a/'.repeat(53)}plan.md`],
  ])('rejects %s', (_label, url) => {
    expect(isGitLinkUrl(url)).toBe(false)
  })

  it('drops a link whose path or address would lose something to the redaction', () => {
    const url = 'https://gitlab.com/example/repo/-/blob/main/docs/plan.md'
    expect(gitFileLink(url, 'docs/plan.md')).toEqual({ provider: 'git', kind: 'file', action: 'upsert', title: 'docs/plan.md', url })
    const key = 'AKIAABCDEFGHIJKLMNOP'
    expect(gitFileLink(`https://gitlab.com/example/repo/-/blob/main/docs/${key}.md`, `docs/${key}.md`)).toBeUndefined()
    expect(gitFileLink(`https://gitlab.com/example/repo/-/blob/${key}/docs/plan.md`, 'docs/plan.md')).toBeUndefined()
    // Encoded in the address, it is found after decoding.
    expect(gitFileLink(`https://gitlab.com/example/repo/-/blob/${encodeURIComponent(`x ${key}`)}/plan.md`, 'plan.md')).toBeUndefined()
  })

  it('redacts the address as it is, besides the decoded one', () => {
    const text = jest.spyOn(redaction, 'redactText')
    try {
      const url = 'https://gitlab.com/example/repo/-/blob/main/docs/%E8%A8%88.md'
      expect(gitFileLink(url, 'docs/計.md')).toBeDefined()
      expect(text).toHaveBeenCalledWith(url)
      expect(text).toHaveBeenCalledWith('https://gitlab.com/example/repo/-/blob/main/docs/計.md')
    } finally {
      text.mockRestore()
    }
  })

  it.each(['\u061c', '\u200e', '\u200f', '\u202a', '\u202e', '\u2066', '\u2069', '\u0007'])('drops a link whose path has the control character %j', (character) => {
    const url = 'https://gitlab.com/example/repo/-/blob/main/docs/plan.md'
    expect(gitFileLink(url, `docs/pl${character}an.md`)).toBeUndefined()
  })

  it('redacts the address without the bidirectional control characters, so that they cannot split a secret', () => {
    // An address that would not pass isGitLinkUrl, given to the redaction directly.
    expect(gitFileLink('https://gitlab.com/example/repo/-/blob/AKIA%E2%80%8EABCDEFGHIJKLMNOP/plan.md', 'plan.md')).toBeUndefined()
    expect(gitFileLink('https://gitlab.com/example/repo/-/blob/main%E2%80%AE/plan.md', 'plan.md')).toBeUndefined()
  })

  it('redacts each value as one string without state, like redactText of the server', () => {
    const text = jest.spyOn(redaction, 'redactText')
    const lines = jest.spyOn(redaction, 'redactLines')
    const url = 'https://gitlab.com/example/repo/-/blob/main/docs/plan.md'
    try {
      expect(gitFileLink(url, 'docs/plan.md')).toBeDefined()
      expect(text).toHaveBeenCalledWith('docs/plan.md')
      expect(text).toHaveBeenCalledWith('https://gitlab.com/example/repo/-/blob/main/docs/plan.md')
      expect(lines).not.toHaveBeenCalled()
      // A key marker without its end is redacted as one string too.
      expect(gitFileLink(url, 'docs/-----BEGIN PRIVATE KEY-----.md')).toBeUndefined()
    } finally {
      jest.restoreAllMocks()
    }
  })

  it.each<[string, string[], string | undefined]>([
    ['the same spelling', ['docs/Plan.md', 'docs/PLAN.md'], 'docs/PLAN.md'],
    ['the same spelling among others', ['docs/plan.md', 'docs/PLAN.md', 'docs/Plan.md'], 'docs/PLAN.md'],
    ['one other spelling', ['docs/Plan.md'], 'docs/Plan.md'],
    ['two other spellings', ['docs/Plan.md', 'docs/plan.md'], undefined],
    ['nothing that matches', ['docs/other.md'], undefined],
  ])('matches the output of ls-files with %s', (_label, entries, expected) => {
    expect(matchTrackedPath('docs/PLAN.md', entries)).toBe(expected)
  })

  const nfc = 'docs/ガイド.md'
  const nfd = nfc.normalize('NFD')
  it.each<[string, string, string[], string | undefined]>([
    ['an NFD path and the NFC spelling of Git', nfd, [nfc], nfc],
    ['an NFC path and an NFD spelling', nfc, [nfd], nfd],
    ['the same bytes among both forms', nfd, [nfc, nfd], nfd],
    ['both forms of another spelling', 'docs/other.md', [nfc, nfd], undefined],
    ['an NFD path and an NFC spelling that differs in case', 'DOCS/ガイド.md'.normalize('NFD'), [nfc], nfc],
    ['an NFD path and two NFC spellings that differ in case', 'DOCS/ガイド.md'.normalize('NFD'), [nfc, 'Docs/ガイド.md'], undefined],
  ])('matches the Unicode normalization forms with %s', (_label, relative, entries, expected) => {
    expect(matchTrackedPath(relative, entries)).toBe(expected)
  })

  it.each([
    ['a lone high surrogate in the path', 'main', 'docs/pl\ud800an.md'],
    ['a lone low surrogate in the path', 'main', 'docs/pl\udc00an.md'],
    ['a lone surrogate in the branch', 'ma\ud800in', 'plan.md'],
  ])('builds no address, and throws nothing, for %s', (_label, branch, relative) => {
    expect(() => buildGitFileUrl(gitlab, branch, relative)).not.toThrow()
    expect(buildGitFileUrl(gitlab, branch, relative)).toBeUndefined()
  })

  it('builds the address of a path with a pair of surrogates', () => {
    expect(buildGitFileUrl(gitlab, 'main', 'docs/\u{1F4C4}.md')).toBe('https://gitlab.com/example/group/repo/-/blob/main/docs/%F0%9F%93%84.md')
  })

  it.each([
    ['a zero width space', '%E2%80%8B'],
    ['a zero width non-joiner', '%E2%80%8C'],
    ['a zero width joiner', '%E2%80%8D'],
    ['a word joiner', '%E2%81%A0'],
    ['a byte order mark', '%EF%BB%BF'],
    ['a soft hyphen', '%C2%AD'],
    ['an invisible separator', '%E2%81%A3'],
  ])('rejects an address with the encoded format character of %s', (_label, encoded) => {
    expect(isGitLinkUrl(`https://github.com/owner/repo/blob/main/pl${encoded}an.md`)).toBe(false)
    expect(isGitLinkUrl(`https://github.com/owner/repo/blob/ma${encoded}in/plan.md`)).toBe(false)
  })

  it.each(['\u200b', '\u200c', '\u200d', '\u2060', '\u2064', '\ufeff', '\u00ad', '\u061c'])('drops a link whose path has the format character %j', (character) => {
    const url = 'https://gitlab.com/example/repo/-/blob/main/docs/plan.md'
    expect(gitFileLink(url, `docs/pl${character}an.md`)).toBeUndefined()
  })

  it('drops a link whose address has a format character, which redactText alone would not catch', () => {
    // Given directly, without isGitLinkUrl in between.
    expect(gitFileLink('https://gitlab.com/example/repo/-/blob/main/pl%E2%80%8Ban.md', 'plan.md')).toBeUndefined()
  })

  it.each([
    ['a combining grapheme joiner', '%CD%8F', '\u034f'],
    ['a variation selector', '%EF%B8%8F', '\ufe0f'],
    ['the first variation selector', '%EF%B8%80', '\ufe00'],
    ['a Mongolian free variation selector', '%E1%A0%8B', '\u180b'],
    ['a Hangul choseong filler', '%E1%85%9F', '\u115f'],
    ['a Hangul jungseong filler', '%E1%85%A0', '\u1160'],
    ['a Hangul filler', '%E3%85%A4', '\u3164'],
    ['a halfwidth Hangul filler', '%EF%BE%A0', '\uffa0'],
  ])('rejects an address and drops a link with the invisible character of %s', (_label, encoded, character) => {
    expect(isGitLinkUrl(`https://github.com/owner/repo/blob/main/pl${encoded}an.md`)).toBe(false)
    expect(isGitLinkUrl(`https://github.com/owner/repo/blob/ma${encoded}in/plan.md`)).toBe(false)
    const url = 'https://gitlab.com/example/repo/-/blob/main/docs/plan.md'
    expect(gitFileLink(url, `docs/pl${character}an.md`)).toBeUndefined()
    expect(gitFileLink(`https://gitlab.com/example/repo/-/blob/main/pl${encoded}an.md`, 'plan.md')).toBeUndefined()
  })

  it('drops a GitHub token that a variation selector splits', () => {
    const left = `ghp_${'A'.repeat(18)}`
    const right = 'B'.repeat(18)
    const url = `https://github.com/owner/repo/blob/main/${left}%EF%B8%8F${right}.md`
    expect(isGitLinkUrl(url)).toBe(false)
    expect(gitFileLink(url, 'plan.md')).toBeUndefined()
    expect(gitFileLink('https://github.com/owner/repo/blob/main/plan.md', `${left}\ufe0f${right}.md`)).toBeUndefined()
    // Without the selector, the token is found anyway.
    expect(gitFileLink(`https://github.com/owner/repo/blob/main/${left}${right}.md`, `${left}${right}.md`)).toBeUndefined()
  })

  it.each([
    ['{"file_path":"/w/docs/a.md"}', true], ['{"file_path":"/w/a.MDX"}', true], ['{"file_path":"/w/a.Csv"}', true], ['{"file_path":"/w/a.tsv"}', true],
    ['{"file_path":"/w/a.XLSX"}', true], ['{"file_path":"/w/a.docx"}', true], ['{"file_path":"/w/a.pptx"}', true], ['{"file_path":"/w/a.pdf"}', true],
    ['{"file_path":"/w/src/a.ts"}', false], ['{"file_path":"/w/a.md.ts"}', false], ['{"file_path":"/w/a.mdz"}', false], ['{"name":"Write"}', false],
  ])('tells whether %s may name a document', (line, expected) => {
    expect(mayNameDocument(Buffer.from(line))).toBe(expected)
  })

  it('accepts a secret that folders split, as a residual risk (§9)', () => {
    const relative = 'glpat-AAAAAAAAAA/BBBBBBBBBBBB.md'
    // Each part alone is too short for the rule, and the separators are not taken out.
    expect(redaction.redactText('glpat-AAAAAAAAAA')).toBe('glpat-AAAAAAAAAA')
    const url = `https://gitlab.com/example/repo/-/blob/main/${relative}`
    expect(gitFileLink(url, relative)).toEqual({ provider: 'git', kind: 'file', action: 'upsert', title: relative, url })
    // A secret whole in one segment is still dropped.
    const whole = `glpat-${'A'.repeat(20)}.md`
    expect(redaction.redactText(whole)).not.toBe(whole)
    expect(gitFileLink(`https://gitlab.com/example/repo/-/blob/main/${whole}`, whole)).toBeUndefined()
  })

  it('leaves out a title that is too long to redact', () => {
    const relative = `${'a'.repeat(5000)}.md`
    expect(gitFileLink(`https://gitlab.com/example/repo/-/blob/main/${relative}`, relative)).not.toHaveProperty('title')
  })

  it('shortens a long title', () => {
    const relative = `${'a/'.repeat(150)}plan.md`
    const link = gitFileLink(`https://gitlab.com/example/repo/-/blob/main/${relative}`, relative)
    expect(Array.from(link?.title ?? '')).toHaveLength(200)
  })

  it('sends links of the providers that the server accepts only', () => {
    const page = { provider: 'claude', kind: 'artifact', action: 'upsert', url: 'https://claude.ai/artifact/a1' }
    const file = { provider: 'git', kind: 'file', action: 'upsert', title: 'plan.md', url: 'https://github.com/owner/repo/blob/main/plan.md' }
    const stored = [page, file, { ...file, action: 'remove' }, { ...file, kind: 'doc' }, { ...file, url: 'https://github.com/o/r/blob/main/%2e%2e/x' },
      { ...page, provider: 'git' }, { ...file, provider: 'claude' }, { ...file, title: 1 }]
    expect(wireArtifactLinks(stored)).toEqual([page])
    expect(wireArtifactLinks(stored, new Set(['git']))).toEqual([file])
    expect(wireArtifactLinks(stored, new Set(['claude', 'git']))).toEqual([page, file])
    expect(wireArtifactLinks(stored, new Set())).toEqual([])
  })
})

describe('links to files that Git tracks', () => {
  const sessionId = '11111111-2222-4333-8444-555555555555'
  const previousEnv = process.env
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
  let root: string
  let configDir: string
  let work: string
  let transcript: string
  let ids = 0
  let promptId = ''
  const fixedTemporaryFolders = [...FIXED_TEMPORARY_FOLDERS]

  const git = (cwd: string, ...args: string[]) => execFileSync(realGit, ['-C', cwd, ...args], { encoding: 'utf8', env: process.env })
  function repository(directory: string, remote: string | undefined, head: string | undefined = 'main') {
    fs.mkdirSync(directory, { recursive: true })
    git(directory, 'init', '-q', '-b', 'main')
    if (remote) git(directory, 'remote', 'add', 'origin', remote)
    if (head) git(directory, 'symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${head}`)
  }
  /** Write files and let Git track them. */
  function track(directory: string, ...names: string[]) {
    for (const name of names) write(path.join(directory, name))
    git(directory, '--literal-pathspecs', 'add', '--', ...names)
  }
  function write(file: string, content = '# plan\n') {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content)
  }

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(realTmpdir(), 'worklog-git-links-')))
    configDir = path.join(root, 'config')
    work = path.join(root, 'work')
    const project = path.join(root, 'claude', 'projects', 'example')
    fs.mkdirSync(project, { recursive: true })
    fs.mkdirSync(path.join(root, 'tmp'))
    // The Git settings of the machine must not matter, and the test folder must not count as one for temporary files.
    process.env = {
      ...previousEnv, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull, CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
      CODEX_HOME: path.join(root, 'codex'),
    }
    jest.mocked(os.tmpdir).mockReturnValue(path.join(root, 'tmp'))
    // The test folder may be in /tmp (Linux). The test of those folders puts them back.
    FIXED_TEMPORARY_FOLDERS.splice(0)
    jest.mocked(getConfigDir).mockReturnValue(configDir)
    // A busy machine must not hit the deadline of the hook. The deadline itself is tested below.
    const collect = gitLink.collectGitLinks
    jest.spyOn(gitLink, 'collectGitLinks').mockImplementation((files, options) => collect(files, { ...options, deadline: options.deadline + 60_000 }))
    transcript = path.join(project, `${sessionId}.jsonl`)
    repository(work, 'git@gitlab.com:example/repo.git')
    configure()
  })
  afterEach(() => {
    jest.restoreAllMocks()
    FIXED_TEMPORARY_FOLDERS.splice(0, Infinity, ...fixedTemporaryFolders)
    jest.mocked(os.homedir).mockImplementation(realHomedir)
    process.env = previousEnv
    fs.rmSync(root, { recursive: true, force: true })
  })

  const destination = (project: string) => ({ visibility: 'internal' as const, subjectTenantCode: 'example', subjectProjectCode: project })
  function configure(extra: object = {}) {
    writeWorklogJson(userConfigPath(configDir), { version: 1, rules: [], default: destination('ONE'), hookSource: { claude_code: 'mbc', codex: 'mbc' }, ...extra })
  }
  const base = (cwd = work) => ({ session_id: sessionId, cwd, transcript_path: transcript })
  async function begin(cwd = work) {
    await runWorklogHook('mbc', { ...base(cwd), hook_event_name: 'SessionStart', source: 'startup' }, configDir)
    promptId = `prompt-${++ids}`
    await runWorklogHook('mbc', { ...base(cwd), hook_event_name: 'UserPromptSubmit', prompt: 'go', prompt_id: promptId }, configDir)
  }
  async function stop(cwd = work): Promise<Record<string, any> | undefined> {
    const directory = spoolIncomingDir(configDir)
    const names = () => fs.existsSync(directory) ? fs.readdirSync(directory).filter(name => !name.startsWith('transcript-gap')) : []
    const before = new Set(names())
    await runWorklogHook('mbc', { ...base(cwd), hook_event_name: 'Stop', last_assistant_message: 'done', prompt_id: promptId }, configDir)
    const [added] = names().filter(name => !before.has(name))
    return added && JSON.parse(fs.readFileSync(path.join(directory, added), 'utf8'))
  }

  type Row = Record<string, unknown>
  function append(rows: Row[]) {
    fs.appendFileSync(transcript, rows.map(row => `${JSON.stringify({ timestamp: new Date().toISOString(), sessionId, cwd: work, ...(row.type === 'user' ? { promptId } : {}), ...row })}\n`).join(''))
  }
  function use(name: string, input: Row): [string, Row] {
    const id = `toolu_${++ids}`
    return [id, { type: 'tool_use', id, name, input }]
  }
  const result = (id: string, block: Row = {}) => ({ type: 'tool_result', tool_use_id: id, content: 'ok', ...block })
  /** A write tool call and its result, as Claude Code writes them. */
  function written(file: string, { name = 'Write', block = {} }: { name?: string; block?: Row } = {}): Row[] {
    const [id, call] = use(name, { file_path: file, content: 'x' })
    return [
      { type: 'assistant', message: { role: 'assistant', content: [call] } },
      { type: 'user', message: { role: 'user', content: [result(id, block)] }, toolUseResult: { type: 'update', filePath: file, content: '# plan\n', originalFile: '' } },
    ]
  }
  const gitlabLink = (relative: string, branch = 'main', repo = 'example/repo') => ({
    provider: 'git', kind: 'file', action: 'upsert', title: relative, url: `https://gitlab.com/${repo}/-/blob/${branch}/${relative}`,
  })
  async function linksFor(...files: string[]) {
    await begin()
    append(files.flatMap(file => written(path.join(work, file))))
    return (await stop())?.artifactLinks
  }

  it('links a tracked document that the AI wrote, edited or edited in several places', async () => {
    track(work, 'docs/plan.md', 'docs/table.csv', 'docs/notes.mdx')
    await begin()
    append([
      ...written(path.join(work, 'docs/plan.md')),
      ...written(path.join(work, 'docs/table.csv'), { name: 'Edit' }),
      ...written(path.join(work, 'docs/notes.mdx'), { name: 'MultiEdit' }),
      ...written(path.join(work, 'docs/plan.md'), { name: 'Edit' }),
    ])
    expect((await stop())?.artifactLinks).toEqual([gitlabLink('docs/plan.md'), gitlabLink('docs/table.csv'), gitlabLink('docs/notes.mdx')])
  })

  it.each([
    ['a file that is not tracked', () => write(path.join(work, 'docs/plan.md')), 'docs/plan.md'],
    ['a plain text file', () => track(work, 'docs/plan.txt'), 'docs/plan.txt'],
    ['a JSON file', () => track(work, 'docs/plan.json'), 'docs/plan.json'],
    ['a README', () => track(work, 'docs/Readme.md'), 'docs/Readme.md'],
    ['a CHANGELOG', () => track(work, 'CHANGELOG.md'), 'CHANGELOG.md'],
    ['CLAUDE.md', () => track(work, 'sub/claude.md'), 'sub/claude.md'],
    ['AGENTS.md', () => track(work, 'AGENTS.md'), 'AGENTS.md'],
    ['a table of test data', () => track(work, 'src/Tests/data.csv'), 'src/Tests/data.csv'],
    ['a table of seed data', () => track(work, 'db/seeders/users.tsv'), 'db/seeders/users.tsv'],
    ['a document of a by-product folder', () => track(work, 'dist/plan.md'), 'dist/plan.md'],
    ['a document with a secret-like name', () => track(work, 'docs/token-plan.md'), 'docs/token-plan.md'],
    ['a link', () => { track(work, 'docs/plan.md'); fs.symlinkSync('plan.md', path.join(work, 'docs/link.md')); git(work, 'add', 'docs/link.md') }, 'docs/link.md'],
    ['a hard link', () => { track(work, 'docs/plan.md'); fs.linkSync(path.join(work, 'docs/plan.md'), path.join(work, 'docs/other.md')); git(work, 'add', 'docs/other.md') }, 'docs/other.md'],
    ['a file that is gone', () => { track(work, 'docs/plan.md'); fs.rmSync(path.join(work, 'docs/plan.md')) }, 'docs/plan.md'],
    ['a folder', () => { track(work, 'docs.md/plan.md') }, 'docs.md'],
    ['a path that has a secret', () => track(work, 'docs/AKIAABCDEFGHIJKLMNOP.md'), 'docs/AKIAABCDEFGHIJKLMNOP.md'],
  ])('does not link %s', async (_label, prepare, file) => {
    prepare()
    expect(await linksFor(file)).toBeUndefined()
  })

  it('links a table outside test folders, and a document in them', async () => {
    track(work, 'reports/sales.tsv', 'tests/plan.md', 'testing/data.csv')
    expect(await linksFor('reports/sales.tsv', 'tests/plan.md', 'testing/data.csv'))
      .toEqual([gitlabLink('reports/sales.tsv'), gitlabLink('tests/plan.md'), gitlabLink('testing/data.csv')])
  })

  it('links a file that is only staged, but not one whose write failed or has no result', async () => {
    track(work, 'a.md', 'b.md', 'c.md')
    await begin()
    const [id] = use('Write', {})
    append([
      ...written(path.join(work, 'a.md'), { block: { is_error: true } }),
      written(path.join(work, 'b.md'))[0],
      { type: 'user', message: { role: 'user', content: [result(id)] } },
      ...written(path.join(work, 'c.md')),
    ])
    expect((await stop())?.artifactLinks).toEqual([gitlabLink('c.md')])
  })

  it.each([
    ['a relative path', { file_path: 'a.md' }],
    ['no path', { content: 'x' }],
    ['a path with NUL', { file_path: '/a\u0000.md' }],
  ])('ignores a call with %s', async (_label, input) => {
    track(work, 'a.md')
    await begin()
    const [id, call] = use('Write', input)
    append([{ type: 'assistant', message: { role: 'assistant', content: [call] } }, { type: 'user', message: { role: 'user', content: [result(id)] } }])
    expect((await stop())?.artifactLinks).toBeUndefined()
  })

  it('uses only results of the current prompt', async () => {
    track(work, 'a.md')
    await begin()
    const [first, second] = written(path.join(work, 'a.md'))
    append([first, { ...second, promptId: 'prompt-other' }])
    expect((await stop())?.artifactLinks).toBeUndefined()
  })

  it('reads many write calls that are open at the same time', async () => {
    track(work, 'last.md')
    await begin()
    const calls = Array.from({ length: 30 }, (_value, index) => use('Write', { file_path: path.join(work, index === 29 ? 'last.md' : `f${index}.md`) }))
    append([
      { type: 'assistant', message: { role: 'assistant', content: calls.map(([, call]) => call) } },
      { type: 'user', message: { role: 'user', content: calls.map(([id]) => result(id)) } },
    ])
    expect((await stop())?.artifactLinks).toEqual([gitlabLink('last.md')])
  })

  it('treats the spelling of a pathspec literally', async () => {
    track(work, 'docs/[draft] plan*.md', 'docs/:(top)x.md')
    expect(await linksFor('docs/[draft] plan*.md', 'docs/:(top)x.md')).toEqual([
      { ...gitlabLink('docs/[draft] plan*.md'), url: 'https://gitlab.com/example/repo/-/blob/main/docs/%5Bdraft%5D%20plan*.md' },
      { ...gitlabLink('docs/:(top)x.md'), url: 'https://gitlab.com/example/repo/-/blob/main/docs/%3A(top)x.md' },
    ])
  })

  it('treats names with wildcard and magic characters literally, also with the case ignored', async () => {
    const names = ['docs/a?b.md', 'docs/*.md', 'docs/x:y.md', ':top.md', ':(glob)z.md', 'docs/[ab].md']
    track(work, ...names, 'docs/aXb.md', 'docs/a.md', 'z.md')
    const run = jest.spyOn(gitRepository, 'runGit')
    expect(await linksFor(...names)).toEqual(names.map(name => ({
      ...gitlabLink(name), url: `https://gitlab.com/example/repo/-/blob/main/${name.split('/').map(encodeURIComponent).join('/')}`,
    })))
    const lsFiles = run.mock.calls.findIndex(([, args]) => args.includes('ls-files'))
    // Git names only the files themselves, and no file that a pattern would match.
    const output = (await run.mock.results[lsFiles].value).stdout.split('\0').filter(Boolean).sort()
    expect(output).toEqual([...names].sort())
  })

  it('passes each path with literal and icase magic, and no global --literal-pathspecs', async () => {
    track(work, 'docs/plan.md')
    const run = jest.spyOn(gitRepository, 'runGit')
    expect(await linksFor('docs/plan.md')).toEqual([gitlabLink('docs/plan.md')])
    const [, args] = run.mock.calls.find(([, list]) => list.includes('ls-files')) ?? []
    expect(args).toEqual(['ls-files', '-z', '--full-name', '--', ':(literal,icase)docs/plan.md'])
  })

  it('uses the spelling of the file system and of Git when the AI wrote another one', async () => {
    track(work, 'docs/Plan.md')
    if (!fs.existsSync(path.join(work, 'docs/PLAN.md'))) return // The file system tells the cases apart.
    expect(await linksFor('docs/PLAN.md')).toEqual([gitlabLink('docs/Plan.md')])
  })

  it('links a file whose case was changed on disk only, by the spelling of Git', async () => {
    track(work, 'docs/Plan.md')
    fs.renameSync(path.join(work, 'docs/Plan.md'), path.join(work, 'docs/tmp.md'))
    fs.renameSync(path.join(work, 'docs/tmp.md'), path.join(work, 'docs/plan.md'))
    const sensitive = !fs.existsSync(path.join(work, 'docs/Plan.md'))
    // A file system that tells the cases apart has two files: the tracked one is gone, and plan.md is another one.
    expect(await linksFor('docs/plan.md')).toEqual(sensitive ? undefined : [gitlabLink('docs/Plan.md')])
  })

  it.each([
    ['is another file', () => path.join(work, 'docs/Other.md')],
    ['is gone', () => { throw new Error('ENOENT') }],
  ])('makes no link to another spelling of Git that %s', async (_label, other) => {
    track(work, 'docs/Plan.md')
    const realpath = fs.realpathSync.native
    // As on a file system that tells the cases apart: docs/PLAN.md, which Git names, is not docs/Plan.md.
    jest.spyOn(fs.realpathSync, 'native').mockImplementation(((file: fs.PathLike) =>
      String(file).endsWith('docs/PLAN.md') ? other() : realpath(file)) as typeof realpath)
    const run = gitRepository.runGit
    jest.spyOn(gitRepository, 'runGit').mockImplementation(async (cwd, args) => {
      const result = await run(cwd, args)
      return args.includes('ls-files') ? { ...result, stdout: 'docs/PLAN.md\0' } : result
    })
    expect(await linksFor('docs/Plan.md')).toBeUndefined()
  })

  it('links a document whose name the file system keeps in NFD, by the NFC spelling of Git', async () => {
    const nfd = 'docs/ガイド.md'.normalize('NFD')
    track(work, nfd)
    const stored = fs.readdirSync(path.join(work, 'docs'))[0]
    const real = fs.realpathSync.native(path.join(work, nfd))
    const gitName = git(work, 'ls-files', '-z').split('\0')[0]
    await begin()
    append(written(path.join(work, nfd)))
    const links = (await stop())?.artifactLinks
    // The URL and title follow the spelling of Git, whatever form the file system keeps.
    expect(links).toEqual([{ ...gitlabLink(gitName), url: `https://gitlab.com/example/repo/-/blob/main/docs/${encodeURIComponent(gitName.slice(5))}` }])
    if (stored === nfd.slice(5) && real.endsWith(nfd) && gitName === 'docs/ガイド.md') {
      // macOS: the stored name and the real path are NFD, Git says NFC.
      expect(links[0].url).toBe('https://gitlab.com/example/repo/-/blob/main/docs/%E3%82%AC%E3%82%A4%E3%83%89.md')
    }
  })

  describe('a document in a merge conflict, which ls-files names once for each stage', () => {
    const record = (...args: string[]) => git(work, '-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args)
    function conflict(name: string) {
      track(work, name)
      record('commit', '-q', '-m', 'base')
      git(work, 'checkout', '-q', '-b', 'other')
      write(path.join(work, name), '# other\n')
      record('commit', '-q', '-am', 'other')
      git(work, 'checkout', '-q', 'main')
      write(path.join(work, name), '# main\n')
      record('commit', '-q', '-am', 'main')
      expect(() => record('merge', '-q', 'other')).toThrow()
    }

    it('links it by the NFC spelling of Git, though the file system keeps NFD', async () => {
      const nfd = 'docs/ガイド.md'.normalize('NFD')
      conflict(nfd)
      const entries = git(work, 'ls-files', '-z').split('\0').filter(entry => entry)
      // Stages 1, 2 and 3.
      expect(entries).toHaveLength(3)
      expect(new Set(entries).size).toBe(1)
      const gitName = entries[0]
      // Git wrote the file again on checkout, in its own form. Store it in NFD again, as an editor on macOS may.
      fs.renameSync(path.join(work, gitName), path.join(work, nfd))
      const nfdOnly = fs.realpathSync.native(path.join(work, nfd)).endsWith(nfd) && gitName !== nfd && fs.existsSync(path.join(work, gitName))
      const links = await linksFor(nfd)
      if (gitName === nfd) {
        // Git keeps the name as written (Linux, or core.precomposeunicode off): the path is the name of Git.
        expect(links).toEqual([{ ...gitlabLink(gitName), url: `https://gitlab.com/example/repo/-/blob/main/docs/${encodeURIComponent(gitName.slice(5))}` }])
        return
      }
      if (!nfdOnly) {
        // A file system that tells the forms apart: the name of Git is another file now.
        expect(links).toBeUndefined()
        return
      }
      // macOS: the real path is NFD, Git names it in NFC three times.
      expect(links).toEqual([{ ...gitlabLink(gitName), url: 'https://gitlab.com/example/repo/-/blob/main/docs/%E3%82%AC%E3%82%A4%E3%83%89.md' }])
    })

    it('links it by the spelling of Git in another case', async () => {
      conflict('docs/Plan.md')
      const realpath = fs.realpathSync.native
      // As on a file system that ignores the case: docs/PLAN.md, which Git names, is docs/Plan.md.
      jest.spyOn(fs.realpathSync, 'native').mockImplementation(((file: fs.PathLike) =>
        realpath(String(file).endsWith('docs/PLAN.md') ? path.join(work, 'docs/Plan.md') : file)) as typeof realpath)
      const run = gitRepository.runGit
      jest.spyOn(gitRepository, 'runGit').mockImplementation(async (cwd, args) => {
        const result = await run(cwd, args)
        return args.includes('ls-files') ? { ...result, stdout: 'docs/PLAN.md\0'.repeat(3) } : result
      })
      expect(await linksFor('docs/Plan.md')).toEqual([gitlabLink('docs/PLAN.md')])
    })
  })

  it('makes no link for a path whose format character splits a secret', async () => {
    const name = 'docs/ghp_ABCDEFGHIJKLMNOPQR\u200bSTUVWXYZ0123456789.md'
    track(work, name)
    expect(await linksFor(name)).toBeUndefined()
    // Without the character the name is redacted, so it gets no link either.
    expect(redaction.redactText(name.replace('\u200b', ''))).not.toBe(name.replace('\u200b', ''))
  })

  it('links a file in a folder that is reached through a link, by its real path', async () => {
    track(work, 'docs/plan.md')
    fs.symlinkSync(path.join(work, 'docs'), path.join(root, 'docs-link'))
    await begin()
    append(written(path.join(root, 'docs-link', 'plan.md')))
    expect((await stop())?.artifactLinks).toEqual([gitlabLink('docs/plan.md')])
  })

  it('uses the innermost repository, such as a submodule', async () => {
    const inner = path.join(work, 'inner')
    repository(inner, 'https://github.com/owner/inner.git', 'trunk')
    track(inner, 'plan.md')
    expect(await linksFor('inner/plan.md')).toEqual([
      { provider: 'git', kind: 'file', action: 'upsert', title: 'plan.md', url: 'https://github.com/owner/inner/blob/trunk/plan.md' },
    ])
  })

  it('encodes a branch with a slash part by part', async () => {
    git(work, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/release/2026+q4')
    track(work, 'plan.md')
    expect(await linksFor('plan.md')).toEqual([gitlabLink('plan.md', 'release/2026%2Bq4')])
  })

  describe('without a usable remote', () => {
    const status = () => {
      const output: string[] = []
      jest.spyOn(process.stdout, 'write').mockImplementation(chunk => { output.push(String(chunk)); return true })
      runWorklogStatus()
      return JSON.parse(output.join(''))
    }

    it('counts documents without a default branch and shows how to set it', async () => {
      git(work, 'symbolic-ref', '--delete', 'refs/remotes/origin/HEAD')
      track(work, 'a.md', 'b.md')
      expect(await linksFor('a.md', 'b.md', 'untracked.md')).toBeUndefined()
      expect(countSkippedGitLinks(configDir)).toEqual({ noDefaultBranch: 2, otherHost: 0, limit: 0 })
      expect(status()).toMatchObject({ gitLinksSkipped: { noDefaultBranch: 2, otherHost: 0 }, gitLinksHint: expect.stringContaining('git remote set-head origin --auto') })
    })

    it('counts documents whose default branch is not one of origin', async () => {
      git(work, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/heads/main')
      track(work, 'a.md')
      expect(await linksFor('a.md')).toBeUndefined()
      expect(countSkippedGitLinks(configDir)).toEqual({ noDefaultBranch: 1, otherHost: 0, limit: 0 })
    })

    it.each(['C:/repo', 'git@myhost:example/repo.git'])('does not count documents of a remote %s that only looks scp-like', async (remote) => {
      git(work, 'remote', 'set-url', 'origin', remote)
      track(work, 'a.md')
      expect(await linksFor('a.md')).toBeUndefined()
      expect(countSkippedGitLinks(configDir)).toEqual({ noDefaultBranch: 0, otherHost: 0, limit: 0 })
    })

    it('counts documents of another host', async () => {
      git(work, 'remote', 'set-url', 'origin', 'https://gitlab.example.com/example/repo.git')
      track(work, 'a.md')
      expect(await linksFor('a.md')).toBeUndefined()
      expect(countSkippedGitLinks(configDir)).toEqual({ noDefaultBranch: 0, otherHost: 1, limit: 0 })
      expect(status()).not.toHaveProperty('gitLinksHint')
    })

    it('counts the documents of the last 7 days (UTC) only, and removes older counts when it adds', () => {
      const day = 24 * 60 * 60 * 1000
      const now = Date.parse('2026-12-22T00:30:00Z')
      addSkippedGitLinks(configDir, { noDefaultBranch: 4, otherHost: 1 }, now - 8 * day)
      addSkippedGitLinks(configDir, { noDefaultBranch: 2, otherHost: 0 }, now - 7 * day)
      addSkippedGitLinks(configDir, { noDefaultBranch: 1, otherHost: 3 }, now - 6 * day)
      addSkippedGitLinks(configDir, { noDefaultBranch: 5, otherHost: 0 }, now - 31 * 60_000) // 23:59 of the day before
      expect(countSkippedGitLinks(configDir, now)).toEqual({ noDefaultBranch: 6, otherHost: 3, limit: 0 })
      expect(countSkippedGitLinks(configDir, now + 7 * day)).toEqual({ noDefaultBranch: 0, otherHost: 0, limit: 0 })
      addSkippedGitLinks(configDir, { noDefaultBranch: 1, otherHost: 0 }, now)
      expect(fs.readdirSync(worklogDir(configDir)).filter(name => name.startsWith('artifact-git-links-')).sort()).toEqual([
        'artifact-git-links-2026-12-16-no-default-branch', 'artifact-git-links-2026-12-16-other-host',
        'artifact-git-links-2026-12-21-no-default-branch', 'artifact-git-links-2026-12-22-no-default-branch',
      ])
      expect(countSkippedGitLinks(configDir, now)).toEqual({ noDefaultBranch: 7, otherHost: 3, limit: 0 })
      // Nothing is added and nothing is removed for no documents.
      addSkippedGitLinks(configDir, { noDefaultBranch: 0, otherHost: 0 }, now + 30 * day)
      expect(countSkippedGitLinks(configDir, now)).toEqual({ noDefaultBranch: 7, otherHost: 3, limit: 0 })
    })

    it('hides the hint once the documents without a default branch are older than 7 days', async () => {
      addSkippedGitLinks(configDir, { noDefaultBranch: 2, otherHost: 0 }, Date.now() - 8 * 24 * 60 * 60 * 1000)
      expect(status()).toMatchObject({ gitLinksSkipped: { noDefaultBranch: 0, otherHost: 0 } })
      expect(status()).not.toHaveProperty('gitLinksHint')
    })

    it.each([
      ['no origin', () => git(work, 'remote', 'remove', 'origin')],
      ['a port', () => git(work, 'remote', 'set-url', 'origin', 'ssh://git@gitlab.com:2222/example/repo.git')],
      ['plain http', () => git(work, 'remote', 'set-url', 'origin', 'http://gitlab.com/example/repo.git')],
      ['a path that does not fit', () => git(work, 'remote', 'set-url', 'origin', 'https://github.com/owner/group/repo.git')],
    ])('makes no link and counts nothing with %s', async (_label, change) => {
      track(work, 'a.md')
      change()
      expect(await linksFor('a.md')).toBeUndefined()
      expect(countSkippedGitLinks(configDir)).toEqual({ noDefaultBranch: 0, otherHost: 0, limit: 0 })
    })
  })

  describe('where the repository folder records go', () => {
    const other = () => path.join(root, 'other')
    beforeEach(() => {
      repository(other(), 'https://github.com/owner/other.git')
      track(other(), 'plan.md')
      track(work, 'plan.md')
    })
    const otherLink = { provider: 'git', kind: 'file', action: 'upsert', title: 'plan.md', url: 'https://github.com/owner/other/blob/main/plan.md' }
    async function links() {
      await begin()
      append([...written(path.join(other(), 'plan.md')), ...written(path.join(work, 'plan.md'))])
      return (await stop())?.artifactLinks
    }

    it('links files of another repository with the same destination', async () => {
      expect(await links()).toEqual([otherLink, gitlabLink('plan.md')])
    })

    it.each([
      ['has another destination', { match: { path: path.join('ROOT', 'other') }, ...destination('TWO') }],
      ['is not recorded', { match: { path: path.join('ROOT', 'other') }, record: false }],
      ['is matched by its remote to another destination', { match: { gitRemote: 'https://github.com/owner/other.git' }, ...destination('TWO') }],
    ])('leaves out a repository whose folder %s', async (_label, rule) => {
      configure({ rules: [JSON.parse(JSON.stringify(rule).replace('ROOT', root))] })
      expect(await links()).toEqual([gitlabLink('plan.md')])
    })

    it('asks Git about the tracked files and the default branch only in repositories with the same destination', async () => {
      configure({ rules: [{ match: { path: other() }, ...destination('TWO') }] })
      const run = jest.spyOn(gitRepository, 'runGit')
      expect(await links()).toEqual([gitlabLink('plan.md')])
      const asked = (cwd: string, name: string) => run.mock.calls.some(([directory, args]) => directory === cwd && args.includes(name))
      expect(asked(other(), 'ls-files')).toBe(false)
      expect(asked(other(), 'symbolic-ref')).toBe(false)
      expect(asked(work, 'ls-files')).toBe(true)
      expect(asked(work, 'symbolic-ref')).toBe(true)
    })

    it('does not apply the destination of the conversation to the folder of a repository', async () => {
      configure({ rules: [{ match: { path: work }, ...destination('TWO') }] })
      await begin()
      setSessionTarget(sessionId, destination('ONE'), { configDir })
      append([...written(path.join(other(), 'plan.md')), ...written(path.join(work, 'plan.md'))])
      // The reply goes to ONE, but the folder of the reply itself would go to TWO.
      expect((await stop())?.artifactLinks).toEqual([otherLink])
    })

    it('makes no link for a held reply', async () => {
      configure({ default: undefined })
      await begin()
      append(written(path.join(work, 'plan.md')))
      expect(await stop()).toMatchObject({ pendingReason: 'no_matching_rule' })
      expect((await stop())?.artifactLinks).toBeUndefined()
    })

    it('leaves out a repository whose remote cannot be read', async () => {
      fs.writeFileSync(path.join(other(), '.git', 'config'), '[')
      expect(await links()).toEqual([gitlabLink('plan.md')])
    })

    it('leaves out a repository that is not decided for certain', async () => {
      fs.mkdirSync(path.join(other(), '.ai-support-agent'))
      fs.writeFileSync(path.join(other(), '.ai-support-agent', 'worklog.json'), '{')
      expect(await links()).toEqual([gitlabLink('plan.md')])
    })
  })

  describe('where the folder of each file records go', () => {
    it('leaves out a file in a folder of the repository that is not recorded', async () => {
      configure({ rules: [{ match: { path: work }, ...destination('ONE') }, { match: { path: path.join(work, 'private-notes') }, record: false }] })
      track(work, 'private-notes/plan.md', 'docs/a.md')
      const run = jest.spyOn(gitRepository, 'runGit')
      expect(await linksFor('private-notes/plan.md', 'docs/a.md')).toEqual([gitlabLink('docs/a.md')])
      // Git is not asked about the file at all.
      const lists = run.mock.calls.filter(([, args]) => args.includes('ls-files')).flatMap(([, args]) => args.slice(args.indexOf('--') + 1))
      expect(lists).toEqual([':(literal,icase)docs/a.md'])
    })

    it('leaves out a file in a folder of the repository that goes to another project', async () => {
      configure({ rules: [{ match: { path: path.join(work, 'sub') }, ...destination('TWO') }, { match: { path: work }, ...destination('ONE') }] })
      track(work, 'sub/plan.md', 'sub/deeper/plan.md', 'docs/a.md')
      expect(await linksFor('sub/plan.md', 'sub/deeper/plan.md', 'docs/a.md')).toEqual([gitlabLink('docs/a.md')])
    })

    it('leaves out a file in a folder whose destination cannot be decided', async () => {
      track(work, 'sub/plan.md', 'docs/a.md')
      // The repository is not certain from the folder of one file only.
      const certain = gitRepository.isRepositoryCertain
      jest.spyOn(gitRepository, 'isRepositoryCertain').mockImplementation((cwd, repository) => cwd !== path.join(work, 'sub') && certain(cwd, repository))
      expect(await linksFor('sub/plan.md', 'docs/a.md')).toEqual([gitlabLink('docs/a.md')])
    })

    it('decides each folder once in a run', async () => {
      track(work, 'docs/a.md', 'docs/b.md', 'docs/c.md', 'plan.md')
      const certain = jest.spyOn(gitRepository, 'isRepositoryCertain')
      expect(await linksFor('docs/a.md', 'docs/b.md', 'docs/c.md', 'plan.md')).toHaveLength(4)
      const folders = certain.mock.calls.map(([cwd]) => cwd).filter(cwd => cwd === path.join(work, 'docs'))
      expect(folders).toHaveLength(1)
    })
  })

  describe('places that are never looked at', () => {
    it.each([
      ['the settings of Claude Code', () => path.join(root, 'claude')],
      ['the settings of Codex', () => path.join(root, 'codex')],
      ['the folder for temporary files', () => path.join(root, 'tmp')],
    ])('leaves out %s', async (_label, place) => {
      const directory = path.join(place(), 'repo')
      repository(directory, 'git@gitlab.com:example/repo.git')
      track(directory, 'plan.md')
      await begin()
      append(written(path.join(directory, 'plan.md')))
      expect((await stop())?.artifactLinks).toBeUndefined()
    })

    it.each(['/tmp', '/private/tmp'])('leaves out %s and its real path', async (folder) => {
      if (!fs.existsSync(folder)) return // Not on this system.
      FIXED_TEMPORARY_FOLDERS.splice(0, Infinity, ...fixedTemporaryFolders)
      const directory = fs.mkdtempSync(path.join(folder, 'worklog-git-links-'))
      try {
        repository(directory, 'git@gitlab.com:example/repo.git')
        track(directory, 'plan.md')
        await begin()
        append(written(path.join(directory, 'plan.md')))
        expect((await stop())?.artifactLinks).toBeUndefined()
      } finally {
        fs.rmSync(directory, { recursive: true, force: true })
      }
    })

    it.each([
      ['~/.claude besides CLAUDE_CONFIG_DIR', '.claude/projects'],
      ['~/.codex besides CODEX_HOME', '.codex'],
      ['~/Downloads', 'Downloads'],
    ])('leaves out %s', async (_label, place) => {
      jest.mocked(os.homedir).mockReturnValue(path.join(root, 'home'))
      const directory = path.join(root, 'home', place, 'repo')
      repository(directory, 'git@gitlab.com:example/repo.git')
      track(directory, 'plan.md')
      await begin()
      append(written(path.join(directory, 'plan.md')))
      expect((await stop())?.artifactLinks).toBeUndefined()
    })

    it('links plans in ~/.claude besides CLAUDE_CONFIG_DIR', async () => {
      jest.mocked(os.homedir).mockReturnValue(path.join(root, 'home'))
      const directory = path.join(root, 'home', '.claude', 'plans')
      repository(directory, 'git@gitlab.com:example/plans.git')
      track(directory, 'plan.md')
      await begin()
      append(written(path.join(directory, 'plan.md')))
      expect((await stop())?.artifactLinks).toEqual([gitlabLink('plan.md', 'main', 'example/plans')])
    })

    it('links plans of Claude Code', async () => {
      const directory = path.join(root, 'claude', 'plans')
      repository(directory, 'git@gitlab.com:example/plans.git')
      track(directory, 'plan.md')
      await begin()
      append(written(path.join(directory, 'plan.md')))
      expect((await stop())?.artifactLinks).toEqual([gitlabLink('plan.md', 'main', 'example/plans')])
    })
  })

  describe('limits', () => {
    const page = (id: string) => `https://claude.ai/artifact/${id}`
    function publish(id: string): Row[] {
      const [callId, call] = use('Artifact', { action: 'publish' })
      return [
        { type: 'assistant', message: { role: 'assistant', content: [call] } },
        { type: 'user', message: { role: 'user', content: [result(callId)] }, toolUseResult: { url: page(id), title: id } },
      ]
    }

    it('puts pages first and files into the room that is left, and counts the others', async () => {
      const names = Array.from({ length: 5 }, (_value, index) => `f${index}.md`)
      track(work, ...names)
      await begin()
      append([...names.flatMap(name => written(path.join(work, name))), ...Array.from({ length: 7 }, (_value, index) => publish(`p${index}`)).flat()])
      const links = (await stop())?.artifactLinks
      expect(links.map((link: { provider: string }) => link.provider)).toEqual([...Array(7).fill('claude'), 'git', 'git', 'git'])
      expect(countDroppedArtifactLinks(configDir)).toBe(2)
    })

    it('asks Git about at most 50 paths at a time', async () => {
      const names = Array.from({ length: 60 }, (_value, index) => `f${index}.md`)
      track(work, ...names)
      const run = jest.spyOn(gitRepository, 'runGit')
      expect(await linksFor(...names)).toHaveLength(10)
      const lists = run.mock.calls.filter(([, args]) => args.includes('ls-files')).map(([, args]) => args.slice(args.indexOf('--') + 1).length)
      expect(lists).toEqual([50, 10])
    })

    it('splits the paths by their bytes, so that the output of Git fits its buffer', async () => {
      // About 250 bytes each. Git may name each three times (the stages of a merge conflict): 50 of them would be more than 16 KiB.
      const names = Array.from({ length: 60 }, (_value, index) => `${'a'.repeat(240)}${String(index).padStart(2, '0')}.md`)
      track(work, ...names)
      const run = jest.spyOn(gitRepository, 'runGit')
      expect(await linksFor(...names)).toHaveLength(10)
      const lists = run.mock.calls.filter(([, args]) => args.includes('ls-files')).map(([, args]) => args.slice(args.indexOf('--') + 1))
      // 246 bytes each with the NUL, three times: 738. 20 fit into 15 KiB.
      expect(lists.map(list => list.length)).toEqual([20, 20, 20])
      for (const list of lists) {
        expect(list.length).toBeLessThanOrEqual(50)
        expect(list.every(name => name.startsWith(':(literal,icase)'))).toBe(true)
        const output = list.reduce((sum, name) => sum + 3 * (Buffer.byteLength(name.slice(':(literal,icase)'.length)) + 1), 0)
        expect(output).toBeLessThanOrEqual(15 * 1024)
      }
    })

    it('asks for the repository of at most 8 folders, and counts the documents of the others', async () => {
      const folders = Array.from({ length: 10 }, (_value, index) => path.join(root, `r${index}`))
      folders.forEach((folder, index) => {
        repository(folder, `git@gitlab.com:example/r${index}.git`)
        track(folder, 'plan.md', 'other.md')
      })
      await begin()
      append(folders.flatMap(folder => [...written(path.join(folder, 'plan.md')), ...written(path.join(folder, 'other.md'))]))
      const links = (await stop())?.artifactLinks
      expect(links).toEqual(Array.from({ length: 8 }, (_value, index) => gitlabLink('plan.md', 'main', `example/r${index}`)).flatMap(link =>
        [link, { ...link, title: 'other.md', url: link.url.replace('plan.md', 'other.md') }]).slice(0, 10))
      expect(countSkippedGitLinks(configDir)).toEqual({ noDefaultBranch: 0, otherHost: 0, limit: 4 })
    })

    it('does not ask again for the repository of a folder inside one that is known, without a repository between', async () => {
      const names = Array.from({ length: 10 }, (_value, index) => `d${index}/plan.md`)
      track(work, ...names)
      const run = jest.spyOn(gitRepository, 'runGit')
      expect(await linksFor(...names)).toEqual(names.map(name => gitlabLink(name)))
      const topLevel = run.mock.calls.filter(([directory, args]) => args.includes('--show-toplevel') && directory.startsWith(`${work}${path.sep}d`))
      expect(topLevel.map(([directory]) => directory)).toEqual([path.join(work, 'd0')])
      expect(countSkippedGitLinks(configDir)).toEqual({ noDefaultBranch: 0, otherHost: 0, limit: 0 })
    })

    it('asks again for the repository of a folder with a repository between', async () => {
      track(work, 'plan.md')
      const inner = path.join(work, 'inner')
      repository(inner, 'https://github.com/owner/inner.git', 'trunk')
      track(inner, 'docs/plan.md')
      expect(await linksFor('plan.md', 'inner/docs/plan.md')).toEqual([
        gitlabLink('plan.md'),
        { provider: 'git', kind: 'file', action: 'upsert', title: 'docs/plan.md', url: 'https://github.com/owner/inner/blob/trunk/docs/plan.md' },
      ])
    })

    it('uses the first 200 documents that were written, and counts the others once each', async () => {
      track(work, 'last.md')
      await begin()
      append([
        ...Array.from({ length: 200 }, (_value, index) => written(path.join(work, `missing${index}.md`))).flat(),
        ...written(path.join(work, 'last.md')), ...written(path.join(work, 'last.md'), { name: 'Edit' }), ...written(path.join(work, 'later.md')),
        // Already among the first 200.
        ...written(path.join(work, 'missing0.md'), { name: 'Edit' }),
      ])
      expect((await stop())?.artifactLinks).toBeUndefined()
      expect(countSkippedGitLinks(configDir)).toEqual({ noDefaultBranch: 0, otherHost: 0, limit: 2 })
    })

    it('counts nothing beyond 200 for a reply that is not decided', async () => {
      configure({ default: undefined })
      await begin()
      append(Array.from({ length: 201 }, (_value, index) => written(path.join(work, `missing${index}.md`))).flat())
      await stop()
      expect(countSkippedGitLinks(configDir)).toEqual({ noDefaultBranch: 0, otherHost: 0, limit: 0 })
    })

    it('leaves files that are not documents out before the limit of 200', async () => {
      track(work, 'docs/spec.md')
      await begin()
      append([...Array.from({ length: 250 }, (_value, index) => written(path.join(work, `src/f${index}.ts`))).flat(), ...written(path.join(work, 'docs/spec.md'))])
      expect((await stop())?.artifactLinks).toEqual([gitlabLink('docs/spec.md')])
      expect(countSkippedGitLinks(configDir)).toEqual({ noDefaultBranch: 0, otherHost: 0, limit: 0 })
    })

    it('shows the documents left out by a limit in worklog status', async () => {
      addSkippedGitLinks(configDir, { noDefaultBranch: 0, otherHost: 0, limit: 3 })
      const output: string[] = []
      jest.spyOn(process.stdout, 'write').mockImplementation(chunk => { output.push(String(chunk)); return true })
      runWorklogStatus()
      expect(JSON.parse(output.join(''))).toMatchObject({ gitLinksSkipped: { noDefaultBranch: 0, otherHost: 0, limit: 3 } })
      expect(JSON.parse(output.join(''))).not.toHaveProperty('gitLinksHint')
    })

    it('counts the documents left out by a limit of the last 7 days (UTC) only', () => {
      const day = 24 * 60 * 60 * 1000
      const now = Date.parse('2026-12-22T00:30:00Z')
      addSkippedGitLinks(configDir, { noDefaultBranch: 0, otherHost: 0, limit: 4 }, now - 8 * day)
      addSkippedGitLinks(configDir, { noDefaultBranch: 0, otherHost: 0, limit: 2 }, now - day)
      addSkippedGitLinks(configDir, { noDefaultBranch: 0, otherHost: 0, limit: 1 }, now)
      expect(countSkippedGitLinks(configDir, now)).toEqual({ noDefaultBranch: 0, otherHost: 0, limit: 3 })
      expect(fs.readdirSync(worklogDir(configDir)).filter(name => name.startsWith('artifact-git-links-')).sort()).toEqual([
        'artifact-git-links-2026-12-21-limit', 'artifact-git-links-2026-12-22-limit',
      ])
    })

    it('links a document after many large write results of files that are not documents', async () => {
      track(work, 'docs/spec.md')
      await begin()
      append([
        // About 9.6 MiB of results: more than the 8 MiB for write lines, if they were read.
        ...Array.from({ length: 80 }, (_value, index) => large(path.join(work, `src/f${index}.ts`), 120 * 1024)).flat(),
        ...large(path.join(work, 'docs/spec.md'), 1024),
      ])
      expect((await stop())?.artifactLinks).toEqual([gitlabLink('docs/spec.md')])
    })

    it('does not parse large write calls of files that are not documents, nor use the limits of write lines for them', async () => {
      track(work, 'docs/a.md')
      await begin()
      // About 9.6 MiB of calls: more than the 8 MiB for write lines, if they were parsed.
      const calls = Array.from({ length: 80 }, (_value, index) => {
        const [, call] = use('Write', { file_path: path.join(work, `src/f${index}.ts`), content: 'x'.repeat(120 * 1024) })
        return { type: 'assistant', message: { role: 'assistant', content: [call] } }
      })
      append([...calls, ...written(path.join(work, 'docs/a.md'))])
      const parse = JSON.parse
      let large = 0
      jest.spyOn(JSON, 'parse').mockImplementation((text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
        if (typeof text === 'string' && text.length > 100 * 1024) large++
        return parse(text, reviver)
      })
      const links = (await stop())?.artifactLinks
      jest.mocked(JSON.parse).mockRestore()
      expect(large).toBe(0)
      expect(links).toEqual([gitlabLink('docs/a.md')])
    })

    it.each(['docs/SPEC.MD', 'docs/plan.Docx', 'docs/data.TSV'])('treats the extension of %s as a document in any case', async (name) => {
      track(work, name)
      expect(await linksFor(name)).toEqual([gitlabLink(name)])
    })

    /** A write whose result repeats a large file, as the results of Edit do. */
    const large = (file: string, size: number) => written(file, { name: 'Edit', block: {} }).map(row => row.type === 'user'
      ? { ...row, toolUseResult: { filePath: file, originalFile: 'x'.repeat(size) } } : row)

    it('records a page after many large write results within the time of the reply', async () => {
      track(work, 'first.md')
      await begin()
      append([
        ...large(path.join(work, 'first.md'), 200 * 1024),
        ...Array.from({ length: 30 }, (_value, index) => large(path.join(work, `other${index}.md`), 200 * 1024)).flat(),
        ...publish('p1'),
      ])
      // Each large line takes 50 ms to parse: all of them would take more than the 800 ms of the reply.
      const realNow = performance.now.bind(performance)
      let spent = 0
      jest.spyOn(performance, 'now').mockImplementation(() => realNow() + spent)
      const parse = JSON.parse
      jest.spyOn(JSON, 'parse').mockImplementation((text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
        if (typeof text === 'string' && text.length > 100 * 1024) spent += 50
        return parse(text, reviver)
      })
      const links = (await stop())?.artifactLinks
      jest.mocked(JSON.parse).mockRestore()
      expect(links).toEqual([{ provider: 'claude', kind: 'artifact', action: 'upsert', url: page('p1'), title: 'p1' }, gitlabLink('first.md')])
    })

    it('does not read a write result that is larger than 256 KiB', async () => {
      track(work, 'big.md', 'small.md')
      await begin()
      append([...large(path.join(work, 'big.md'), 300 * 1024), ...large(path.join(work, 'small.md'), 200 * 1024), ...publish('p1')])
      expect((await stop())?.artifactLinks).toEqual([
        { provider: 'claude', kind: 'artifact', action: 'upsert', url: page('p1'), title: 'p1' }, gitlabLink('small.md'),
      ])
    })

    /**
     * Make each search of the given call IDs made after `after` returns true take `cost` ms,
     * and count those searches. The IDs of open writes are searched for in
     * every line, so IDs that stay open make each later line slower.
     */
    function costOfOpenIds(searched: Set<string>, cost: number, after: () => boolean) {
      const realNow = performance.now.bind(performance)
      let spent = 0
      const counter = { later: 0, spend: (ms: number) => { spent += ms } }
      jest.spyOn(performance, 'now').mockImplementation(() => realNow() + spent)
      const includes = Buffer.prototype.includes
      jest.spyOn(Buffer.prototype, 'includes').mockImplementation(function (this: Buffer, value, ...rest) {
        if (typeof value === 'string' && searched.has(value) && after()) {
          spent += cost
          counter.later++
        }
        return includes.call(this, value, ...rest)
      })
      return counter
    }

    it('forgets the writes whose results are larger than 256 KiB, and records the page after them in time', async () => {
      await begin()
      const skipped = new Set<string>()
      const rows = Array.from({ length: 40 }, (_value, index) => {
        const pair = large(path.join(work, `big${index}.md`), 300 * 1024)
        skipped.add((pair[0].message as { content: { id: string }[] }).content[0].id)
        return pair
      }).flat()
      append([...rows, ...Array.from({ length: 50 }, (_value, index) => written(path.join(work, `fill${index}.md`))).flat(), ...publish('p1')])
      let filling = false
      const parse = JSON.parse
      jest.spyOn(JSON, 'parse').mockImplementation((text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
        if (typeof text === 'string' && text.includes('fill0.md')) filling = true
        return parse(text, reviver)
      })
      const counter = costOfOpenIds(skipped, 1, () => filling)
      const links = (await stop())?.artifactLinks
      jest.mocked(JSON.parse).mockRestore()
      expect(links).toEqual([{ provider: 'claude', kind: 'artifact', action: 'upsert', url: page('p1'), title: 'p1' }])
      // The IDs of the skipped results are no longer open: no later line is searched for them.
      expect(filling).toBe(true)
      expect(counter.later).toBe(0)
    })

    it('forgets all open writes when the time for write lines is over, and records the page after them in time', async () => {
      await begin()
      // 150 writes of documents in one message whose results do not come.
      const calls = Array.from({ length: 150 }, (_value, index) => use('Write', { file_path: path.join(work, `open${index}.md`), content: 'x' }))
      const open = new Set(calls.map(([id]) => id))
      append([
        { type: 'assistant', message: { role: 'assistant', content: calls.map(([, call]) => call) } },
        ...Array.from({ length: 10 }, (_value, index) => large(path.join(work, `other${index}.md`), 200 * 1024)).flat(),
        ...Array.from({ length: 50 }, (_value, index) => written(path.join(work, `src/f${index}.ts`))).flat(),
        ...publish('p1'),
      ])
      // Each large line takes 50 ms to parse: the 300 ms for write lines are over after 6 of them.
      let largeLines = 0
      const parse = JSON.parse
      const counter = costOfOpenIds(open, 1, () => largeLines >= 6)
      jest.spyOn(JSON, 'parse').mockImplementation((text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
        if (typeof text === 'string' && text.length > 100 * 1024) {
          largeLines++
          counter.spend(50)
        }
        return parse(text, reviver)
      })
      const links = (await stop())?.artifactLinks
      jest.mocked(JSON.parse).mockRestore()
      expect(links).toEqual([{ provider: 'claude', kind: 'artifact', action: 'upsert', url: page('p1'), title: 'p1' }])
      expect(largeLines).toBe(6)
      // No line after the time was over is searched for the open writes.
      expect(counter.later).toBe(0)
    })

    it('reads at most 8 MiB of write lines in a run, and the pages after them', async () => {
      track(work, 'first.md', 'last.md')
      await begin()
      append([
        ...large(path.join(work, 'first.md'), 250 * 1024),
        ...Array.from({ length: 40 }, (_value, index) => large(path.join(work, `other${index}.md`), 250 * 1024)).flat(),
        ...written(path.join(work, 'last.md')),
        ...publish('p1'),
      ])
      expect((await stop())?.artifactLinks).toEqual([
        { provider: 'claude', kind: 'artifact', action: 'upsert', url: page('p1'), title: 'p1' }, gitlabLink('first.md'),
      ])
    })

    it('starts the deadline when the hook starts', async () => {
      track(work, 'plan.md')
      const collect = jest.mocked(gitLink.collectGitLinks)
      const before = Date.now()
      expect(await linksFor('plan.md')).toEqual([gitlabLink('plan.md')])
      const deadline = collect.mock.calls[0][1].deadline
      expect(deadline).toBeGreaterThanOrEqual(before + 2000)
      expect(deadline).toBeLessThanOrEqual(Date.now() + 2000)
    })
  })

  describe('failures', () => {
    const useGit = (script: string) => {
      fs.writeFileSync(path.join(root, 'git'), `#!/bin/sh\n${script}\nexec ${realGit} "$@"\n`, { mode: 0o755 })
      process.env.PATH = `${root}${path.delimiter}${previousEnv.PATH}`
    }

    it.each([
      ['ls-files fails', 'case "$*" in *ls-files*) exit 128;; esac'],
      ['ls-files takes too long', 'case "$*" in *ls-files*) exec sleep 5;; esac'],
      ['the repository cannot be found', 'case "$*" in *--show-toplevel*) case "$PWD" in */docs) exit 128;; esac;; esac'],
      ['the default branch cannot be read', 'case "$*" in *origin/HEAD*) exec sleep 5;; esac'],
      ['the output of ls-files is too long', 'case "$*" in *ls-files*) head -c 20000 /dev/zero | tr "\\000" a; exit 0;; esac'],
    ])('makes no link when %s, and still stores the reply', async (_label, script) => {
      track(work, 'docs/plan.md')
      useGit(script)
      await begin()
      append(written(path.join(work, 'docs/plan.md')))
      expect(await stop()).toMatchObject({ text: 'done' })
      // A failure is not a missing setting.
      expect(countSkippedGitLinks(configDir)).toEqual({ noDefaultBranch: 0, otherHost: 0, limit: 0 })
    })

    it('tells a failure of ls-files from no match', async () => {
      track(work, 'plan.md')
      const run = jest.spyOn(gitRepository, 'runGit')
      write(path.join(work, 'untracked.md'))
      expect(await linksFor('untracked.md')).toBeUndefined()
      const lsFiles = run.mock.results.find((_result, index) => run.mock.calls[index][1].includes('ls-files'))
      await expect(lsFiles?.value).resolves.toEqual({ stdout: '', exitCode: 0 })
    })

    it('stores the reply when the links cannot be made', async () => {
      track(work, 'plan.md')
      jest.spyOn(gitLink, 'collectGitLinks').mockRejectedValue(new Error('broken'))
      await begin()
      append(written(path.join(work, 'plan.md')))
      const event = await stop()
      expect(event).toMatchObject({ text: 'done' })
      expect(event).not.toHaveProperty('artifactLinks')
    })

    it('makes no link when artifacts are turned off', async () => {
      configure({ artifacts: { markdown: 'off' } })
      track(work, 'plan.md')
      expect(await linksFor('plan.md')).toBeUndefined()
    })

    it('makes no link for Codex', async () => {
      track(work, 'plan.md')
      writeWorklogJson(userConfigPath(configDir), { version: 1, rules: [], default: destination('ONE'), hookSource: { claude_code: 'other', codex: 'mbc' } })
      const run = jest.mocked(gitLink.collectGitLinks)
      await runWorklogHook('mbc', { session_id: sessionId, cwd: work, transcript_path: path.join(root, 'rollout-x.jsonl'), hook_event_name: 'Stop', turn_id: 't', last_assistant_message: 'done' }, configDir)
      expect(run).not.toHaveBeenCalled()
    })
  })

  describe('collectGitLinks', () => {
    const resolved: DestinationDecision = { status: 'resolved', destination: destination('ONE') as never, source: 'default', resolvedResumedElsewhere: false }
    // Far enough for a busy machine. The tests of the deadline set their own.
    const options = (extra: object = {}) => ({ configDir, sessionId, resumedElsewhere: false, decision: resolved, deadline: Date.now() + 60_000, ...extra })

    it('makes nothing after the deadline', async () => {
      track(work, 'plan.md')
      expect(await realCollectGitLinks([path.join(work, 'plan.md')], options())).toMatchObject({ links: [gitlabLink('plan.md')] })
      expect(await realCollectGitLinks([path.join(work, 'plan.md')], options({ deadline: Date.now() - 1 }))).toEqual({ links: [], noDefaultBranch: 0, otherHost: 0, limit: 0 })
    })

    it('makes nothing when the time ends while Git runs', async () => {
      track(work, 'plan.md')
      let calls = 0
      const now = Date.now()
      jest.spyOn(Date, 'now').mockImplementation(() => now + (++calls > 2 ? 5000 : 0))
      expect(await realCollectGitLinks([path.join(work, 'plan.md')], options({ deadline: now + 2000 }))).toEqual({ links: [], noDefaultBranch: 0, otherHost: 0, limit: 0 })
    })

    it('makes nothing when the time ends between the batches of paths', async () => {
      const names = Array.from({ length: 51 }, (_value, index) => `f${index}.md`)
      track(work, ...names)
      const now = Date.now()
      let lsFiles = 0
      const run = gitRepository.runGit
      jest.spyOn(gitRepository, 'runGit').mockImplementation(async (cwd, args) => {
        if (args.includes('ls-files') && ++lsFiles === 1) jest.spyOn(Date, 'now').mockReturnValue(now + 5000)
        return run(cwd, args)
      })
      expect(await realCollectGitLinks(names.map(name => path.join(work, name)), options({ deadline: now + 2000 }))).toEqual({ links: [], noDefaultBranch: 0, otherHost: 0, limit: 0 })
    })

    it('stops a call of Git at the deadline and keeps the links that were made before', async () => {
      const other = path.join(root, 'other')
      repository(other, 'https://github.com/owner/other.git')
      track(work, 'plan.md')
      track(other, 'plan.md')
      fs.writeFileSync(path.join(root, 'git'), `#!/bin/sh\ncase "$PWD:$*" in *other*ls-files*) exec sleep 5;; esac\nexec ${realGit} "$@"\n`, { mode: 0o755 })
      process.env.PATH = `${root}${path.delimiter}${previousEnv.PATH}`
      const now = Date.now()
      const deadline = now + 60_000
      const timeouts: (number | undefined)[] = []
      let slowTimeout: number | undefined
      const run = gitRepository.runGit
      jest.spyOn(gitRepository, 'runGit').mockImplementation(async (cwd, args, timeout) => {
        const slow = cwd === other && args.includes('ls-files')
        timeouts.push(timeout)
        if (slow) slowTimeout = timeout
        const result = await run(cwd, args, timeout)
        // The time is nearly over once the first repository is done, and over after the slow call.
        if (cwd === work && args.includes('symbolic-ref')) jest.spyOn(Date, 'now').mockReturnValue(deadline - 100)
        if (slow) jest.spyOn(Date, 'now').mockReturnValue(deadline + 1)
        return result
      })
      const started = performance.now()
      const result = await realCollectGitLinks([path.join(work, 'plan.md'), path.join(other, 'plan.md')], options({ deadline }))
      expect(performance.now() - started).toBeLessThan(3000)
      expect(result).toEqual({ links: [gitlabLink('plan.md')], noDefaultBranch: 0, otherHost: 0, limit: 0 })
      expect(timeouts.every(timeout => timeout !== undefined && timeout > 0 && timeout <= 400)).toBe(true)
      expect(slowTimeout).toBe(100)
    })

    it('does not start Git when no time is left', async () => {
      track(work, 'plan.md')
      const now = Date.now()
      jest.spyOn(Date, 'now').mockReturnValue(now)
      const run = jest.spyOn(gitRepository, 'runGit')
      expect(await realCollectGitLinks([path.join(work, 'plan.md')], options({ deadline: now }))).toEqual({ links: [], noDefaultBranch: 0, otherHost: 0, limit: 0 })
      expect(run).not.toHaveBeenCalled()
    })

    it('makes nothing for a held or skipped reply, or without files', async () => {
      track(work, 'plan.md')
      const file = path.join(work, 'plan.md')
      expect((await realCollectGitLinks([file], options({ decision: { status: 'pending', pendingReason: 'no_matching_rule' } }))).links).toEqual([])
      expect((await realCollectGitLinks([file], options({ decision: { status: 'skipped', source: 'user' } }))).links).toEqual([])
      expect((await realCollectGitLinks([], options())).links).toEqual([])
    })

    it('makes nothing for a resumed conversation, whose folders are not decided', async () => {
      track(work, 'plan.md')
      expect((await realCollectGitLinks([path.join(work, 'plan.md')], options({ resumedElsewhere: true }))).links).toEqual([])
    })

    it('uses the default places of the AI tools when they are not set', async () => {
      delete process.env.CLAUDE_CONFIG_DIR
      delete process.env.CODEX_HOME
      track(work, 'plan.md')
      expect((await realCollectGitLinks([path.join(work, 'plan.md')], options())).links).toEqual([gitlabLink('plan.md')])
    })

    it('counts the documents beyond the first 200, and those the transcript counted', async () => {
      track(work, 'plan.md')
      const beyond = [...Array.from({ length: 199 }, (_value, index) => path.join(work, `missing${index}.md`)), path.join(work, 'plan.md')]
      const written = [...beyond, path.join(work, 'a.md'), path.join(work, 'a.md'), path.join(work, 'b.ts'), path.join(work, 'plan.md')]
      expect(await realCollectGitLinks(written, options({ writtenBeyondLimit: 3 }))).toEqual({ links: [gitlabLink('plan.md')], noDefaultBranch: 0, otherHost: 0, limit: 4 })
    })

    it('makes nothing for a file outside every repository', async () => {
      const outside = path.join(root, 'outside')
      write(path.join(outside, 'plan.md'))
      expect((await realCollectGitLinks([path.join(outside, 'plan.md')], options())).links).toEqual([])
    })

    it('checks the owner where the system has one', async () => {
      track(work, 'plan.md')
      const getuid = process.getuid
      Object.defineProperty(process, 'getuid', { value: undefined, configurable: true })
      try {
        expect((await realCollectGitLinks([path.join(work, 'plan.md')], options())).links).toHaveLength(1)
      } finally {
        Object.defineProperty(process, 'getuid', { value: getuid, configurable: true })
      }
      jest.spyOn(process, 'getuid').mockReturnValue(-1)
      expect((await realCollectGitLinks([path.join(work, 'plan.md')], options())).links).toEqual([])
    })
  })
})

describe('isInKnownRepository', () => {
  let root: string
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(realTmpdir(), 'worklog-known-repository-')))
    fs.mkdirSync(path.join(root, 'work', 'docs'), { recursive: true })
  })
  afterEach(() => {
    jest.restoreAllMocks()
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('belongs to the top when no folder up to it has a .git', () => {
    expect(isInKnownRepository(path.join(root, 'work', 'docs'), path.join(root, 'work'))).toBe(true)
  })

  it('does not belong to the top when a folder below it has a .git', () => {
    fs.mkdirSync(path.join(root, 'work', 'docs', '.git'))
    expect(isInKnownRepository(path.join(root, 'work', 'docs'), path.join(root, 'work'))).toBe(false)
  })

  it('stops at the root of the file system for a top that it never meets, so that Git is asked', () => {
    // As on Windows, where a top from Git may differ in case from the folder, and the folder is not the same string.
    expect(isInKnownRepository(path.join(root, 'work', 'docs'), path.join(root, 'work').toUpperCase())).toBe(false)
  })

  it('reaches a top that the comparison of isInside takes as the same folder, such as one in another case on Windows', () => {
    const actual = jest.requireActual<typeof import('node:path')>('node:path')
    jest.isolateModules(() => {
      // path.win32 compares without the case.
      jest.doMock('node:path', () => ({ ...actual, relative: (from: string, to: string) => actual.relative(from.toLowerCase(), to.toLowerCase()) }))
      const isolated = jest.requireActual<typeof import('../../src/worklog/artifact-git-link')>('../../src/worklog/artifact-git-link')
      expect(isolated.isInKnownRepository(path.join(root, 'work', 'docs'), path.join(root, 'work').toUpperCase())).toBe(true)
    })
    jest.dontMock('node:path')
  })

  const asRoot = process.getuid?.() === 0
  ;(asRoot ? it.skip : it)('does not belong when a folder cannot be read', () => {
    fs.chmodSync(path.join(root, 'work', 'docs'), 0o000)
    try {
      expect(isInKnownRepository(path.join(root, 'work', 'docs'), path.join(root, 'work'))).toBe(false)
    } finally {
      fs.chmodSync(path.join(root, 'work', 'docs'), 0o755)
    }
  })
})
