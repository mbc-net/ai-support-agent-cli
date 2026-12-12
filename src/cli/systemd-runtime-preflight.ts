import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { open, realpath, stat } from 'node:fs/promises'
import { promisify } from 'node:util'
import { collectRuntimeFileManifest } from './runtime-file-manifest'
import { readPreflightProof } from '../server-setup/runtime-preflight'

async function readService(unit: string) {
  const { stdout } = await promisify(execFile)(
    '/usr/bin/systemctl',
    ['show', '--property=Id,MainPID,InvocationID,ActiveState', '--', unit],
    { timeout: 5000, maxBuffer: 8192 },
  )
  const fields = Object.fromEntries(
    stdout
      .trim()
      .split('\n')
      .map((line) => line.split('=')),
  )
  if (
    fields.Id !== unit ||
    fields.ActiveState !== 'active' ||
    !/^[1-9][0-9]{0,9}$/.test(fields.MainPID) ||
    !/^[a-f0-9]{32}$/.test(fields.InvocationID)
  )
    throw new Error('Approved systemd service is not active')
  return { pid: fields.MainPID, invocation: fields.InvocationID }
}

/** Measure the selected service on the SSH destination, then confirm it did not restart. */
export async function verifySystemdRuntime(
  input: unknown,
  service = readService,
  procRoot = '/proc',
) {
  const proof = readPreflightProof(input)
  const { measurement } = proof
  const before = await service(measurement.unit)
  if (before.invocation !== proof.bootGeneration)
    throw new Error('Runtime invocation changed')
  const proc = procRoot + '/' + before.pid
  const link =
    proc + (measurement.method === 'systemd-executable' ? '/exe' : '/cwd')
  const identity = await stat(link, { bigint: true })
  let actualDigest: string
  if (measurement.method === 'systemd-executable') {
    const file = await open(link, 'r')
    try {
      const opened = await file.stat({ bigint: true })
      if (
        !opened.isFile() ||
        opened.dev !== identity.dev ||
        opened.ino !== identity.ino
      )
        throw new Error('Runtime executable changed')
      const hash = createHash('sha256')
      for await (const part of file.createReadStream({ autoClose: false }))
        hash.update(part)
      actualDigest = 'sha256:' + hash.digest('hex')
    } finally {
      await file.close()
    }
  } else {
    const root = await realpath(link)
    const resolved = await stat(root, { bigint: true })
    if (
      !identity.isDirectory() ||
      identity.dev !== resolved.dev ||
      identity.ino !== resolved.ino
    )
      throw new Error('Runtime working directory cannot be established')
    actualDigest = (
      await collectRuntimeFileManifest(
        root,
        measurement.include,
        measurement.exclude,
      )
    ).artifactDigest
  }
  const after = await service(measurement.unit)
  const final = await stat(link, { bigint: true })
  if (
    proof.expiresAtMs <= Date.now() ||
    before.pid !== after.pid ||
    before.invocation !== after.invocation ||
    identity.dev !== final.dev ||
    identity.ino !== final.ino ||
    identity.ctimeNs !== final.ctimeNs ||
    actualDigest !== proof.expectedDigest
  )
    throw new Error(
      'Live runtime differs from the approved preflight or the proof expired',
    )
}
