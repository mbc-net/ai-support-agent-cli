import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { readProfile } from '../src/cli/vault-commands'

describe('readProfile (vault manifest YAML)', () => {
  let directory: string

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'vault-manifest-'))
  })

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true })
  })

  function manifest(lines: string[]): string {
    const file = join(directory, 'env.yaml')
    writeFileSync(file, lines.join('\n'))
    return file
  }

  const header = ['version: 1', 'apiUrl: https://api.example/', 'tenant: tenant', 'project: project']

  it('reads the selected profile from a YAML manifest', () => {
    const file = manifest([...header, 'profiles:', '  local:', '    service: api', '    environment: local', '    required: [DATABASE_URL]'])
    expect(readProfile(file, 'local')).toEqual({
      apiUrl: 'https://api.example',
      scope: { tenantCode: 'tenant', projectCode: 'project', serviceCode: 'api', environment: 'local' },
      required: ['DATABASE_URL'],
    })
  })

  it('defaults required to an empty list', () => {
    const file = manifest([...header, 'profiles:', '  local:', '    service: api', '    environment: local'])
    expect(readProfile(file, 'local').required).toEqual([])
  })

  it('resolves anchors and merge keys shared between profiles', () => {
    const file = manifest([
      ...header,
      'profiles:',
      '  local: &base',
      '    service: api',
      '    environment: local',
      '    required: [DATABASE_URL]',
      '  staging:',
      '    <<: *base',
      '    environment: staging',
    ])
    expect(readProfile(file, 'staging')).toEqual({
      apiUrl: 'https://api.example',
      scope: { tenantCode: 'tenant', projectCode: 'project', serviceCode: 'api', environment: 'staging' },
      required: ['DATABASE_URL'],
    })
  })

  it('rejects a duplicated mapping key', () => {
    const file = manifest([...header, 'tenant: other', 'profiles:', '  local:', '    service: api', '    environment: local'])
    expect(() => readProfile(file, 'local')).toThrow(/duplicated mapping key/)
  })

  it('rejects JavaScript-specific tags instead of evaluating them', () => {
    const file = manifest([...header, 'profiles:', '  local:', '    service: !!js/function "function () {}"', '    environment: local'])
    expect(() => readProfile(file, 'local')).toThrow(/unknown tag/)
  })

  it('rejects an empty manifest', () => {
    const file = manifest([''])
    expect(() => readProfile(file, 'local')).toThrow('Invalid vault manifest or profile')
  })

  it('rejects an unsupported version', () => {
    const file = manifest(['version: 2', ...header.slice(1), 'profiles:', '  local:', '    service: api', '    environment: local'])
    expect(() => readProfile(file, 'local')).toThrow('Invalid vault manifest or profile')
  })

  it('rejects a missing profile', () => {
    const file = manifest([...header, 'profiles:', '  local:', '    service: api', '    environment: local'])
    expect(() => readProfile(file, 'production')).toThrow('Invalid vault manifest or profile')
  })

  it('rejects a non-loopback HTTP API URL', () => {
    const file = manifest(['version: 1', 'apiUrl: http://api.example', 'tenant: tenant', 'project: project', 'profiles:', '  local:', '    service: api', '    environment: local'])
    expect(() => readProfile(file, 'local')).toThrow('Vault URL requires HTTPS or loopback HTTP')
  })
})
