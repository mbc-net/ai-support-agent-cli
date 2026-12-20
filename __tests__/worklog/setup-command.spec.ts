import { buildWorklogLaunchAgent } from '../../src/worklog/setup-command'
import { worklogApiOrigin } from '../../src/worklog/sync-command'

describe('worklog setup', () => {
  it('normalizes HTTPS origins and rejects URLs that cannot be used as a credential scope', () => {
    expect(worklogApiOrigin('https://api.example.com/')).toBe('https://api.example.com')
    for (const value of ['http://api.example.com', 'https://user@api.example.com', 'https://api.example.com/path', 'https://api.example.com/?query']) {
      expect(() => worklogApiOrigin(value)).toThrow()
    }
  })

  it('runs the CLI with fixed configuration directories and a five-minute interval', () => {
    const plist = buildWorklogLaunchAgent(['/bin/node', '/cli & tools/index.js'], {
      AI_SUPPORT_AGENT_CONFIG_DIR: '/config',
      CLAUDE_CONFIG_DIR: '/claude',
      CODEX_HOME: '/codex',
    })
    expect(plist).toContain('<string>/cli &amp; tools/index.js</string>')
    expect(plist).toContain('<string>worklog</string><string>sync</string>')
    expect(plist).toContain('<key>StartInterval</key><integer>300</integer>')
    expect(plist).toContain('<key>CODEX_HOME</key><string>/codex</string>')
  })
})
