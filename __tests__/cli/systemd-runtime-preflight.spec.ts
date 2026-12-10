import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { collectRuntimeFileManifest } from '../../src/cli/runtime-file-manifest'
import { verifySystemdRuntime } from '../../src/cli/systemd-runtime-preflight'

it.each(['systemd-executable', 'systemd-deployment-files'] as const)(
  'measures the current process contents with %s and rejects changes, restarts, expired or unavailable evidence',
  async (method) => {
    const root = await mkdtemp(join(tmpdir(), 'runtime-probe-'))
    try {
      const work = join(root, 'release')
      const processDir = join(root, '3456')
      await Promise.all([mkdir(processDir), mkdir(work)])
      await writeFile(join(work, 'app'), 'version A')
      await symlink(join(work, 'app'), join(processDir, 'exe'))
      await symlink(work, join(processDir, 'cwd'))
      const expectedDigest =
        method === 'systemd-executable'
          ? 'sha256:' + createHash('sha256').update('version A').digest('hex')
          : (await collectRuntimeFileManifest(work, ['app'], [])).artifactDigest
      const bootGeneration = 'a'.repeat(32)
      const service = jest
        .fn()
        .mockResolvedValue({ pid: '3456', invocation: bootGeneration })
      const proof = {
        measurement: {
          method,
          unit: 'app.service',
          ...(method === 'systemd-deployment-files'
            ? { include: ['app'], exclude: [] }
            : {}),
        },
        bootGeneration,
        expectedDigest,
        expiresAtMs: Date.now() + 120000,
      }
      await expect(
        verifySystemdRuntime(proof, service, root),
      ).resolves.toBeUndefined()
      expect(service).toHaveBeenCalledWith('app.service')
      service
        .mockResolvedValueOnce({ pid: '3456', invocation: bootGeneration })
        .mockResolvedValueOnce({ pid: '6789', invocation: 'f'.repeat(32) })
      await expect(verifySystemdRuntime(proof, service, root)).rejects.toThrow()
      await expect(
        verifySystemdRuntime(
          { ...proof, expiresAtMs: Date.now() },
          service,
          root,
        ),
      ).rejects.toThrow()
      await writeFile(join(work, 'app'), 'version B')
      await expect(verifySystemdRuntime(proof, service, root)).rejects.toThrow()
      await rm(join(work, 'app'))
      await expect(verifySystemdRuntime(proof, service, root)).rejects.toThrow()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
)
