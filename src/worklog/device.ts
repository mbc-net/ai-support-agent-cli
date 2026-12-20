import { randomUUID } from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

import { sanitizeDeviceLabel } from './redaction'
import {
  devicePath, ensureWorklogDir, isPlainObject, readSmallJsonFile,
  WORKLOG_FILE_MODE,
} from './worklog-files'

const DEVICE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

export interface WorklogDevice {
  deviceId: string
  deviceLabel: string
}

function readDevice(filePath: string): WorklogDevice | undefined {
  const result = readSmallJsonFile(filePath)
  if (result.status === 'missing') return undefined
  if (result.status === 'ok' && isPlainObject(result.value)) {
    const { deviceId, deviceLabel } = result.value
    if (typeof deviceId === 'string' && DEVICE_ID_PATTERN.test(deviceId) && typeof deviceLabel === 'string') {
      return { deviceId, deviceLabel: sanitizeDeviceLabel(deviceLabel) }
    }
  }
  throw new Error('Invalid worklog device identity')
}

function publishDevice(filePath: string, device: WorklogDevice, publish: typeof fs.renameSync): void {
  ensureWorklogDir(path.dirname(filePath))
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`
  const fd = fs.openSync(temporaryPath, 'wx', WORKLOG_FILE_MODE)
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(device))
    } finally {
      fs.closeSync(fd)
    }
    publish(temporaryPath, filePath)
  } finally {
    fs.rmSync(temporaryPath, { force: true })
  }
}

function createDevice(filePath: string): WorklogDevice {
  const device = {
    deviceId: randomUUID(),
    deviceLabel: sanitizeDeviceLabel(os.hostname().split('.')[0]),
  }
  try {
    publishDevice(filePath, device, fs.linkSync)
    return device
  } catch (error) {
    if (!isPlainObject(error) || error.code !== 'EEXIST') throw error
    const existing = readDevice(filePath)
    if (existing) return existing
    throw error
  }
}

export function getWorklogDevice(configDir: string, label?: string): WorklogDevice {
  const filePath = devicePath(configDir)
  const device = readDevice(filePath) ?? createDevice(filePath)
  if (label === undefined) return device
  const deviceLabel = sanitizeDeviceLabel(label)
  if (deviceLabel === device.deviceLabel) return device
  const updated = { ...device, deviceLabel }
  publishDevice(filePath, updated, fs.renameSync)
  return updated
}
