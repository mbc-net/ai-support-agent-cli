import type { AddressInfo } from 'net'

import WebSocket, { WebSocketServer } from 'ws'

import { AppSyncSubscriber, type AppSyncNotification } from '../src/appsync-subscriber'
import { createAgentWebSocket } from '../src/base-websocket'
import { VsCodeWsProxy } from '../src/vscode/vscode-ws-proxy'

jest.mock('../src/logger')

/**
 * The other tests replace `ws` with a mock. These connect the agent's own
 * entry points to a real WebSocket server on the loopback interface, so a new
 * `ws` version is checked against the handshake and framing the agent uses.
 */
describe('agent WebSocket clients over a real connection', () => {
  let server: WebSocketServer
  let port: number
  // Disconnected before the server closes, so a failed test does not leave it reconnecting.
  let subscriber: AppSyncSubscriber | undefined

  const startServer = (options: ConstructorParameters<typeof WebSocketServer>[0] = {}) =>
    new Promise<void>(resolve => {
      server = new WebSocketServer({ host: '127.0.0.1', port: 0, ...options }, () => {
        port = (server.address() as AddressInfo).port
        resolve()
      })
    })

  const nextConnection = () =>
    new Promise<{ socket: WebSocket; url: string; headers: Record<string, string | string[] | undefined> }>(resolve => {
      server.once('connection', (socket, request) => {
        resolve({ socket, url: request.url ?? '', headers: request.headers })
      })
    })

  const nextMessage = (socket: WebSocket) =>
    new Promise<{ data: Buffer; isBinary: boolean }>(resolve => {
      socket.once('message', (data, isBinary) => resolve({ data: data as Buffer, isBinary }))
    })

  afterEach(async () => {
    subscriber?.disconnect()
    subscriber = undefined
    for (const client of server.clients) client.terminate()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })

  describe('createAgentWebSocket', () => {
    it('sends the agent headers and exchanges compressed messages', async () => {
      await startServer({ perMessageDeflate: { threshold: 0 } })
      const connected = nextConnection()
      const client = createAgentWebSocket(`ws://127.0.0.1:${port}/ws/agent-terminal`, 'token-1', 'agent-1', 'AWSALB=sticky')
      const opened = new Promise<void>(resolve => client.once('open', () => resolve()))
      const { socket, url, headers } = await connected
      await opened

      expect(url).toBe('/ws/agent-terminal')
      expect(headers.authorization).toBe('Bearer token-1')
      expect(headers['x-agent-id']).toBe('agent-1')
      expect(headers['x-agent-instance-id']).toEqual(expect.any(String))
      expect(headers.cookie).toBe('AWSALB=sticky')
      // The agent offers permessage-deflate by default and the server accepted it.
      expect(client.extensions).toContain('permessage-deflate')

      const payload = JSON.stringify({ type: 'output', data: 'x'.repeat(256 * 1024) })
      const fromServer = new Promise<string>(resolve => client.once('message', data => resolve(data.toString())))
      socket.send(payload)
      expect(await fromServer).toBe(payload)

      const fromClient = nextMessage(socket)
      client.send(JSON.stringify({ type: 'input', data: 'ls\n' }))
      const received = await fromClient
      expect(received.isBinary).toBe(false)
      expect(JSON.parse(received.data.toString())).toEqual({ type: 'input', data: 'ls\n' })

      const closed = new Promise<number>(resolve => client.once('close', code => resolve(code)))
      socket.close(1000)
      expect(await closed).toBe(1000)
    })

    it('reports an error and no open event when the server rejects the handshake', async () => {
      await startServer({ verifyClient: (_info, callback) => callback(false, 401, 'Unauthorized') })
      const client = createAgentWebSocket(`ws://127.0.0.1:${port}/ws/agent-terminal`, 'bad-token', 'agent-1')
      const onOpen = jest.fn()
      client.on('open', onOpen)
      // 'close' follows 'error' right away, so listen for both before either arrives.
      const failed = new Promise<Error>(resolve => client.once('error', resolve))
      const closed = new Promise<number>(resolve => client.once('close', code => resolve(code)))
      expect((await failed).message).toContain('401')
      expect(await closed).toBe(1006)
      expect(onOpen).not.toHaveBeenCalled()
    })
  })

  describe('AppSyncSubscriber', () => {
    it('completes the graphql-ws handshake and delivers a notification', async () => {
      await startServer({ perMessageDeflate: true })
      const connected = nextConnection()
      const client = new AppSyncSubscriber(`http://127.0.0.1:${port}/graphql`, 'tenant-a:tok-1:raw')
      subscriber = client
      const connecting = client.connect()
      const { socket, url } = await connected

      expect(socket.protocol).toBe('graphql-ws')
      const connectionUrl = new URL(url, 'ws://127.0.0.1')
      expect(connectionUrl.pathname).toBe('/graphql/realtime')
      expect(JSON.parse(Buffer.from(connectionUrl.searchParams.get('header') ?? '', 'base64').toString())).toMatchObject({
        host: `127.0.0.1:${port}`, Authorization: 'tenant-a:tok-1:raw',
      })

      expect(JSON.parse((await nextMessage(socket)).data.toString())).toEqual({ type: 'connection_init' })
      const started = nextMessage(socket)
      socket.send(JSON.stringify({ type: 'connection_ack', payload: { connectionTimeoutMs: 300_000 } }))
      await connecting

      const notifications: AppSyncNotification[] = []
      const delivered = new Promise<void>(resolve => {
        client.subscribe('tenant-a', notification => {
          notifications.push(notification)
          resolve()
        })
      })
      const start = JSON.parse((await started).data.toString()) as { id: string; type: string; payload: { data: string } }
      expect(start.type).toBe('start')
      expect(JSON.parse(start.payload.data).variables).toEqual({ tenantCode: 'tenant-a' })

      const notification: AppSyncNotification = {
        id: 'n-1', table: 'jobs', pk: 'tenant-a#job', sk: 'job-1', tenantCode: 'tenant-a', action: 'update', content: { status: 'done' },
      }
      socket.send(JSON.stringify({ id: start.id, type: 'data', payload: { data: { onMessage: notification } } }))
      await delivered
      expect(notifications).toEqual([notification])
    })
  })

  describe('VsCodeWsProxy', () => {
    it('relays binary frames both ways and reports the close', async () => {
      await startServer()
      const connected = nextConnection()
      const proxy = new VsCodeWsProxy(port)
      const received: string[] = []
      let onData: () => void = () => undefined
      const opened = new Promise<void>(resolve => {
        proxy.openConnection('sub-1', '/stable-abc?reconnectionToken=t1', resolve, data => {
          received.push(data)
          onData()
        }, () => undefined)
      })
      const { socket, url } = await connected
      await opened
      expect(url).toBe('/stable-abc?reconnectionToken=t1')

      const frame = Buffer.from([0, 1, 2, 250, 251, 252])
      const fromProxy = nextMessage(socket)
      proxy.sendFrame('sub-1', frame.toString('base64'))
      const sent = await fromProxy
      expect(sent.isBinary).toBe(true)
      expect(Buffer.compare(sent.data, frame)).toBe(0)

      const arrived = new Promise<void>(resolve => { onData = resolve })
      socket.send(Buffer.from([9, 8, 7]))
      await arrived
      expect(received).toEqual([Buffer.from([9, 8, 7]).toString('base64')])

      const serverSaw = new Promise<void>(resolve => socket.once('close', () => resolve()))
      proxy.closeConnection('sub-1')
      await serverSaw
    })

    it('calls onClose when code-server closes the connection', async () => {
      await startServer()
      const connected = nextConnection()
      const proxy = new VsCodeWsProxy(port)
      let onClosed: () => void = () => undefined
      const closed = new Promise<void>(resolve => { onClosed = resolve })
      const opened = new Promise<void>(resolve => {
        proxy.openConnection('sub-2', '/', resolve, () => undefined, () => onClosed())
      })
      const { socket } = await connected
      await opened
      socket.close()
      await closed
    })
  })
})
