import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { CredentialStore } from '../../src/vault/credential-store'
import { loadWorklogCredential, saveWorklogCredential } from '../../src/worklog/credentials'

it('isolates credentials for profiles sharing an API origin and recognizes profile aliases', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worklog-credential-test-'))
  const origin = 'https://example.test'
  const credentials = new Map([[origin, 'legacy']])
  const save = jest.spyOn(CredentialStore.prototype, 'saveSecret').mockImplementation(async (key, secret) => {
    credentials.set(key, secret)
  })
  jest.spyOn(CredentialStore.prototype, 'loadSecret').mockImplementation(async key => credentials.get(key) ?? '')
  try {
    const first = path.join(dir, 'first')
    const second = path.join(dir, 'second')
    const alias = path.join(dir, 'alias')
    fs.mkdirSync(first)
    fs.mkdirSync(second)
    fs.symlinkSync(first, alias, 'dir')
    await expect(loadWorklogCredential(origin, first)).rejects.toThrow('run worklog login')
    await saveWorklogCredential(origin, first, 'synthetic-first')
    await saveWorklogCredential(origin, second, 'synthetic-second')
    expect(save.mock.calls[0][0]).not.toBe(save.mock.calls[1][0])
    await expect(loadWorklogCredential(origin, alias)).resolves.toBe('synthetic-first')
    await expect(loadWorklogCredential(origin, second)).resolves.toBe('synthetic-second')
    expect(credentials.get(origin)).toBe('legacy')
  } finally {
    jest.restoreAllMocks()
    fs.rmSync(dir, { force: true, recursive: true })
  }
})
