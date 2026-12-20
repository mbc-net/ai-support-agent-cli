import { MAX_GIT_REMOTE_LENGTH, normalizeGitRemote } from '../../src/worklog/git-remote'

describe('normalizeGitRemote', () => {
  it.each([
    ['https://user:EXAMPLEtoken@git.example.com/o/r.git?x=1#y', 'https://git.example.com/o/r.git'],
    ['https://a@b@git.example.com/o/r.git', 'https://git.example.com/o/r.git'],
    ['ssh://git.example.com/o/r.git', 'ssh://git.example.com/o/r.git'],
    ['git+ssh://git@GIT.example.com/o/r.git', 'git+ssh://git.example.com/o/r.git'],
    ['file:///srv/git/r.git', 'file:///srv/git/r.git'],
    ['git.example.com:o/r.git', 'git.example.com:o/r.git'],
    ['git@git.example.com:o/r.git#frag', 'git@git.example.com:o/r.git'],
    ['../relative/repo?x', '../relative/repo'],
  ])('normalizes %s', (input, expected) => {
    expect(normalizeGitRemote(input)).toBe(expected)
  })

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['blank', '   '],
    ['control character', 'https://git.example.com/o/\u001b[31m.git'],
    ['inner space', 'git@git.example.com:o/r name.git'],
    ['too long', `https://git.example.com/${'a'.repeat(MAX_GIT_REMOTE_LENGTH)}`],
  ])('rejects %s', (_name, input) => {
    expect(normalizeGitRemote(input)).toBeUndefined()
  })

  it('is idempotent', () => {
    const once = normalizeGitRemote('ssh://git@Git.Example.com:22/o/r.git?q')
    expect(normalizeGitRemote(once)).toBe(once)
  })
})
