import * as fs from 'fs'
import * as net from 'net'
import * as os from 'os'
import * as path from 'path'

import { _setTmuxSocketDirForTests } from '../../src/terminal/tmux-socket'

/**
 * Redirect terminal tmux sockets and identifier files (normally
 * `/tmp/ais-<uid>`, see src/terminal/tmux-socket.ts) to a temporary directory
 * for the whole test file. Call at the top level of a spec that creates
 * terminal sessions, so a machine with tmux installed never gets test
 * identifiers in the real directory (they would show up in the terminal list).
 */
export function useTmuxSocketSandbox(): void {
  let parent: string | null = null

  beforeAll(() => {
    parent = fs.mkdtempSync(path.join(os.tmpdir(), 'tmux-sandbox-'))
    _setTmuxSocketDirForTests(path.join(parent, 'sockets'))
  })

  afterAll(() => {
    _setTmuxSocketDirForTests(null)
    if (parent) fs.rmSync(parent, { recursive: true, force: true })
  })
}

/**
 * Put a real Unix socket at `socketPath` (standing in for a tmux server's
 * socket). Close the returned server in the test; closing removes the file.
 */
export function listenOnSocket(socketPath: string): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(socketPath, () => resolve(server))
  })
}

export function closeSocket(server: net.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()))
}
