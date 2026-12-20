import fs = require('fs')
import * as os from 'os'
import * as path from 'path'

import { getWorklogDevice, type WorklogDevice } from '../../src/worklog/device'
import { devicePath, writeWorklogJson } from '../../src/worklog/worklog-files'

describe('worklog device identity', () => {
  let configDir: string

  beforeEach(() => {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'worklog-device-'))
  })

  afterEach(() => {
    fs.rmSync(configDir, { recursive: true, force: true })
  })

  it('keeps the same UUID when the device label changes', () => {
    const initial = getWorklogDevice(configDir)
    expect(initial.deviceId).toMatch(/^[0-9a-f-]+$/)
    expect(getWorklogDevice(configDir, 'Mac Studio')).toEqual({
      deviceId: initial.deviceId,
      deviceLabel: 'Mac Studio',
    })
    expect(getWorklogDevice(configDir).deviceId).toBe(initial.deviceId)
    expect(fs.statSync(devicePath(configDir)).mode & 0o777).toBe(0o600)
  })

  it('fails when a saved identity is malformed', () => {
    writeWorklogJson(devicePath(configDir), { deviceId: 'invalid', deviceLabel: 'Test' })
    expect(() => getWorklogDevice(configDir)).toThrow('Invalid worklog device identity')
  })

  it('keeps both updates valid when a second writer arrives before rename', () => {
    const initial = getWorklogDevice(configDir)
    const rename = fs.renameSync
    const interleave = jest.spyOn(fs, 'renameSync').mockImplementationOnce((source, destination) => {
      expect(getWorklogDevice(configDir, 'Second writer').deviceId).toBe(initial.deviceId)
      rename(source, destination)
    })
    try {
      expect(getWorklogDevice(configDir, 'First writer').deviceId).toBe(initial.deviceId)
      expect(getWorklogDevice(configDir)).toEqual({ ...initial, deviceLabel: 'First writer' })
      expect(fs.readdirSync(path.dirname(devicePath(configDir)))).toEqual(['device.json'])
    } finally {
      interleave.mockRestore()
    }
  })

  it('uses the identity published by a concurrent initializer', () => {
    const link = fs.linkSync
    let winner: WorklogDevice | undefined
    const interleave = jest.spyOn(fs, 'linkSync').mockImplementationOnce((source, destination) => {
      winner = getWorklogDevice(configDir)
      link(source, destination)
    })
    try {
      const device = getWorklogDevice(configDir)
      expect(winner).toBeDefined()
      expect(device).toEqual(winner)
      expect(fs.readdirSync(path.dirname(devicePath(configDir)))).toEqual(['device.json'])
    } finally {
      interleave.mockRestore()
    }
  })
})
