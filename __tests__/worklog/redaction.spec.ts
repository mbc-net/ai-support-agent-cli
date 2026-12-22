import * as fs from 'fs'
import * as path from 'path'

import {
  compileRedactionTable,
  createLineRedactor,
  redactEventFields,
  redactGitRemote,
  redactLines,
  redactLinkTitle,
  redactText,
  REDACTION_TABLE,
  RedactionTable,
  sanitizeDeviceLabel,
} from '../../src/worklog/redaction'

interface FieldCase { name: string; field: 'text' | 'gitRemote' | 'gitBranch' | 'cwdLabel' | 'deviceLabel'; input: string; expected: string | null }
interface LineCase { name: string; input: string[]; expected: string[] }
interface EventCase { name: string; input: Record<string, string>; expected: Record<string, string> }
interface Fixture { version: number; cases: FieldCase[]; lineCases: LineCase[]; eventCases: EventCase[] }

const fixture = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures', 'redaction-cases.json'), 'utf-8'),
) as Fixture
// Generate a fake credential for the format test. The fixture contains no GitLab PAT.
const fieldCases: FieldCase[] = [...fixture.cases, {
  name: 'synthetic GitLab token',
  field: 'text',
  input: `GL glpat-${'0'.repeat(20)} end`,
  expected: 'GL [REDACTED:gitlab_token] end',
}]
const rulesJson = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'worklog', 'redaction-rules.json'), 'utf-8'),
) as RedactionTable

function applyField(testCase: FieldCase): string | null {
  switch (testCase.field) {
    case 'text':
      return redactText(testCase.input)
    case 'gitRemote':
      return redactGitRemote(testCase.input) ?? null
    case 'deviceLabel':
      return sanitizeDeviceLabel(testCase.input)
    default:
      return redactEventFields({ [testCase.field]: testCase.input })[testCase.field] ?? null
  }
}

describe('redaction (shared test data)', () => {
  it.each(fieldCases.map((c) => [`${c.field}: ${c.name}`, c] as const))('%s', (_name, testCase) => {
    expect(applyField(testCase)).toBe(testCase.expected)
  })

  it.each(fixture.lineCases.map((c) => [c.name, c] as const))('lines: %s', (_name, testCase) => {
    expect(redactLines(testCase.input)).toEqual(testCase.expected)
  })

  it.each(fixture.eventCases.map((c) => [c.name, c] as const))('event: %s', (_name, testCase) => {
    expect(redactEventFields(testCase.input)).toEqual(testCase.expected)
  })

  it('covers every rule type at least once', () => {
    const expectedText = fieldCases.map((c) => c.expected ?? '').join('\n') +
      fixture.lineCases.flatMap((c) => c.expected).join('\n')
    for (const rule of rulesJson.rules) {
      expect(expectedText).toContain(`[REDACTED:${rule.type}]`)
    }
  })
})

describe('redaction of adversarial input', () => {
  // A rule that backtracks over the whole input would make the server worker quadratic in the size of a
  // record; every rule must stay roughly linear.
  it.each([
    ['scheme-like runs', 'a.'.repeat(512 * 1024)],
    ['unterminated private keys', '-----BEGIN PRIVATE KEY-----!'.repeat(40000)],
    ['assignments', 'password='.repeat(120000)],
  ])('runs in linear time on %s', (_label, input) => {
    const start = performance.now()
    redactText(input)
    expect(performance.now() - start).toBeLessThan(2000)
  })

  it('still redacts a long scheme and a private key longer than the bounded body', () => {
    expect(redactText(`${'x'.repeat(40)}+postgres://user:hunter2@db`)).not.toContain('hunter2')
    const body = 'A'.repeat(9000)
    const out = redactText(`-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----`)
    expect(out).not.toContain(body.slice(0, 64))
  })
})

describe('redaction rules table', () => {
  it('compiles the shipped table with the g flag on every rule', () => {
    expect(REDACTION_TABLE.version).toBe(1)
    expect(REDACTION_TABLE.rules.length).toBe(rulesJson.rules.length)
    for (const rule of REDACTION_TABLE.rules) expect(rule.regex.flags).toContain('g')
    expect(REDACTION_TABLE.deviceLabelMaxCodePoints).toBe(64)
  })

  const base = (): RedactionTable => JSON.parse(JSON.stringify(rulesJson)) as RedactionTable

  it('adds the g flag when missing', () => {
    const table = base()
    table.rules = [{ id: 'x', type: 'x', pattern: 'SECRETX', flags: 'i' }]
    table.deviceLabel.removeFlags = 'u'
    const compiled = compileRedactionTable(table)
    expect(redactText('a secretx b secretx', compiled)).toBe('a [REDACTED:x] b [REDACTED:x]')
    expect(compiled.deviceLabelRemove.flags).toContain('g')
  })

  it.each([
    ['unsupported version', (t: RedactionTable) => { t.version = 2 }, 'unsupported version'],
    ['placeholder without {type}', (t: RedactionTable) => { t.placeholder = '[REDACTED]' }, 'placeholder'],
    ['invalid id', (t: RedactionTable) => { t.rules[0].id = 'Bad-Id' }, 'invalid id'],
    ['invalid type', (t: RedactionTable) => { t.rules[0].type = 'Bad Type' }, 'invalid id or type'],
    ['duplicate id', (t: RedactionTable) => { t.rules[1].id = t.rules[0].id }, 'duplicate id'],
    ['invalid flags', (t: RedactionTable) => { t.rules[0].flags = 'gy' }, 'invalid flags'],
    ['invalid deviceLabel flags', (t: RedactionTable) => { t.deviceLabel.removeFlags = 'y' }, 'deviceLabel flags'],
    ['invalid maxCodePoints', (t: RedactionTable) => { t.deviceLabel.maxCodePoints = 0 }, 'maxCodePoints'],
    ['non-integer maxCodePoints', (t: RedactionTable) => { t.deviceLabel.maxCodePoints = 1.5 }, 'maxCodePoints'],
  ])('rejects %s', (_name, mutate, message) => {
    const table = base()
    mutate(table)
    expect(() => compileRedactionTable(table)).toThrow(message)
  })

  it('keeps the rest of a partial match when pre/post are absent', () => {
    const table = base()
    table.rules = [{ id: 'only_secret', type: 'only_secret', pattern: '(?<secret>S3CR3T)', flags: 'g' }]
    expect(redactText('x S3CR3T y', compileRedactionTable(table))).toBe('x [REDACTED:only_secret] y')
  })

  it('is stable when called repeatedly (no lastIndex leak)', () => {
    const input = 'key AKIAIOSFODNN7EXAMPLE'
    expect(redactText(input)).toBe(redactText(input))
    expect(sanitizeDeviceLabel('a\u0000b')).toBe(sanitizeDeviceLabel('a\u0000b'))
  })

  it('ships the rules file byte for byte (tsc would reformat the imported JSON)', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf-8')) as { scripts: { build: string } }
    expect(pkg.scripts.build).toContain('cp src/worklog/redaction-rules.json dist/worklog/redaction-rules.json')
  })

  it('handles a long identifier run in linear time', () => {
    const input = 'a'.repeat(256 * 1024)
    const started = Date.now()
    expect(redactText(input)).toBe(input)
    expect(Date.now() - started).toBeLessThan(5000)
  })
})

describe('createLineRedactor', () => {
  it('closes a block on the END line and redacts what follows', () => {
    const redact = createLineRedactor()
    expect(redact('-----BEGIN EC PRIVATE KEY-----')).toBe('[REDACTED:private_key]')
    expect(redact('-----END EC PRIVATE KEY----- token=EXAMPLE0000')).toBe('[REDACTED:private_key] token=[REDACTED:assignment]')
    expect(redact('plain')).toBe('plain')
  })

  it('handles a BEGIN line whose END is on the same line', () => {
    const redact = createLineRedactor()
    expect(redact('-----BEGIN PRIVATE KEY-----AAAA-----END PRIVATE KEY----- x')).toBe('[REDACTED:private_key] x')
    expect(redact('next')).toBe('next')
  })

  it('opens a new block after an END on the same line', () => {
    const redact = createLineRedactor()
    expect(redact('-----BEGIN PRIVATE KEY-----')).toBe('[REDACTED:private_key]')
    expect(redact('-----END PRIVATE KEY----- -----BEGIN PRIVATE KEY-----')).toBe('[REDACTED:private_key] [REDACTED:private_key]')
    expect(redact('AAAA')).toBe('[REDACTED:private_key]')
  })
})

describe('redactEventFields', () => {
  it('returns a copy and leaves missing fields alone', () => {
    const input = { text: 'hello', other: 'AKIAIOSFODNN7EXAMPLE' }
    const output = redactEventFields(input)
    expect(output).toEqual({ text: 'hello', other: 'AKIAIOSFODNN7EXAMPLE' })
    expect(output).not.toBe(input)
    expect(redactEventFields({})).toEqual({})
  })

  describe('titles of links', () => {
    const words = (length: number) => 'word '.repeat(length).slice(0, length - 1) + 'x'

    it('shortens a title up to the limit and drops a longer one', () => {
      expect(redactLinkTitle(words(4096))).toBe('word '.repeat(40).trim())
      expect(redactLinkTitle(words(4097))).toBe('')
    })

    it('counts code points, without the removed control characters', () => {
      expect(Array.from(redactLinkTitle('\u{1F600}'.repeat(4096)))).toHaveLength(200)
      expect(redactLinkTitle('\u{1F600}'.repeat(4097))).toBe('')
      expect(redactLinkTitle(`${words(4096)}\u0000\u0007`)).toBe('word '.repeat(40).trim())
    })

    it.each(['\u200b', '\u2060', '\ufeff', '\u00ad', '\u034f', '\ufe0f', '\u180b', '\u3164'])(
      'removes the invisible character %j before the redaction, so that it cannot split a secret',
      (character) => {
        const title = redactLinkTitle(`Plan sk-ant-${'A'.repeat(12)}${character}${'B'.repeat(12)}`)
        expect(title).toBe('Plan [REDACTED:api_key]')
      },
    )

    it('removes invisible characters from a title without a secret', () => {
      expect(redactLinkTitle('Pl\u200ban\ufe0f')).toBe('Plan')
    })

    it('shows nothing of a token that is longer than the limit', () => {
      const jwt = (length: number) => `eyJ${'a'.repeat(20)}.eyJ${'b'.repeat(length)}.${'c'.repeat(40)}`
      expect(redactLinkTitle(jwt(5000))).toBe('')
      expect(redactLinkTitle(`Plan ${jwt(5000)}`)).toBe('')
      expect(redactLinkTitle(`Plan ${jwt(3000)}`)).toBe('Plan [REDACTED:jwt]')
    })
  })
})
