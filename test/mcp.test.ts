import { describe, expect, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { buildBwrapArgs, BUN_BIN, REPO_ROOT, runIsolated, withTempDir } from './_helpers.ts'

// Child bootstrap that starts the real exported mcp server over StdioServerTransport
// while pointing discord.js REST at a loopback fake server inside --unshare-net.
const MCP_CHILD_SCRIPT = `
import { ClientUser } from 'discord.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { mcp, client } from './server.ts'

const ALLOWED_DM = '100000000000000001'
const DENIED_DM  = '200000000000000001'
const ALLOWED_USER = '111111111111111111'
const DENIED_USER  = '222222222222222222'
const BOT_USER     = '999999999999999999'

const fakeDiscord = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch(req) {
    const url = new URL(req.url)
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

    if (url.pathname === \`/api/v10/channels/\${ALLOWED_DM}\` && req.method === 'GET') {
      return json({ id: ALLOWED_DM, type: 1, recipients: [{ id: ALLOWED_USER, username: 'alice', discriminator: '0' }] })
    }
    if (url.pathname === \`/api/v10/channels/\${DENIED_DM}\` && req.method === 'GET') {
      return json({ id: DENIED_DM, type: 1, recipients: [{ id: DENIED_USER, username: 'mallory', discriminator: '0' }] })
    }
    if (url.pathname.startsWith('/api/v10/channels/') && req.method === 'GET') {
      return json({ message: 'Unknown Channel', code: 10003 }, 404)
    }
    return json({ message: 'Not mocked', code: 0 }, 404)
  },
})

// discord.js >=14.28 DMChannel.recipientId reads client.user.id, so populate a bot user as READY does.
;(client as unknown as { user: ClientUser }).user = new ClientUser(client, {
  id: BOT_USER,
  username: 'test-bot',
  discriminator: '0',
  bot: true,
})
client.rest.options.api = \`http://127.0.0.1:\${fakeDiscord.port}/api\`
client.rest.options.version = '10'
client.rest.setToken('fake.token.value')

const shutdown = () => {
  fakeDiscord.stop(true)
  process.exit(0)
}
process.stdin.on('end', shutdown)
process.stdin.on('close', shutdown)
process.on('SIGTERM', shutdown)

await mcp.connect(new StdioServerTransport())
`

async function withMcpClient(fn: (client: Client, stateDir: string) => Promise<void>): Promise<void> {
  await withTempDir(async home => {
    const stateDir = join(home, 'state')
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    writeFileSync(join(stateDir, '.env'), 'DISCORD_BOT_TOKEN=fake.token.value\n', { mode: 0o600 })
    writeFileSync(
      join(stateDir, 'access.json'),
      JSON.stringify({
        dmPolicy: 'allowlist',
        allowFrom: ['111111111111111111'],
        groups: {},
        pending: {},
      }),
      { mode: 0o600 },
    )

    const bwrapArgs = buildBwrapArgs([BUN_BIN, '-e', MCP_CHILD_SCRIPT], {
      home,
      stateDir,
      env: { DISCORD_BOT_TOKEN: 'fake.token.value' },
    })

    const transport = new StdioClientTransport({
      command: bwrapArgs[0]!,
      args: bwrapArgs.slice(1),
      cwd: REPO_ROOT,
      stderr: 'pipe',
    })
    const client = new Client({ name: 'niwa-test-client', version: '0.0.1' })
    await client.connect(transport)
    try {
      await fn(client, stateDir)
    } finally {
      await client.close()
    }
  })
}

describe('server.ts MCP server over real stdio transport', () => {
  test('answers initialize and tools/list with expected contract', async () => {
    await withMcpClient(async client => {
      const serverVersion = client.getServerVersion()
      expect(serverVersion?.name).toBe('discord')
      expect(serverVersion?.version).toBe('1.0.0')

      const caps = client.getServerCapabilities()
      expect(caps?.tools).toBeDefined()
      expect(caps?.experimental?.['claude/channel']).toBeDefined()
      expect(caps?.experimental?.['claude/channel/permission']).toBeDefined()

      const { tools } = await client.listTools()
      const byName = new Map(tools.map(t => [t.name, t]))
      expect([...byName.keys()].sort()).toEqual([
        'download_attachment',
        'edit_message',
        'fetch_messages',
        'react',
        'reply',
      ])
      expect(byName.get('reply')?.inputSchema.required).toEqual(['chat_id', 'text'])
      expect(byName.get('react')?.inputSchema.required).toEqual(['chat_id', 'message_id', 'emoji'])
      expect(byName.get('edit_message')?.inputSchema.required).toEqual(['chat_id', 'message_id', 'text'])
      expect(byName.get('download_attachment')?.inputSchema.required).toEqual(['chat_id', 'message_id'])
      expect(byName.get('fetch_messages')?.inputSchema.required).toEqual(['channel'])
    })
  })

  test('every tool refuses missing input and unallowed channels', async () => {
    await withMcpClient(async (client, stateDir) => {
      const unknown = await client.callTool({ name: 'does_not_exist', arguments: {} })
      expect(unknown.isError).toBe(true)
      expect((unknown.content as Array<{ text: string }>)[0]?.text).toContain('unknown tool: does_not_exist')

      const missingCases: Array<[string, Record<string, unknown>]> = [
        ['reply', {}],
        ['react', {}],
        ['edit_message', {}],
        ['download_attachment', {}],
        ['fetch_messages', {}],
      ]
      for (const [name, args] of missingCases) {
        const res = await client.callTool({ name, arguments: args })
        expect(res.isError).toBe(true)
        expect((res.content as Array<{ text: string }>)[0]?.text).toContain(`${name} failed:`)
      }

      const deniedDm = '200000000000000001'
      const deniedCases: Array<[string, Record<string, unknown>]> = [
        ['reply', { chat_id: deniedDm, text: 'hello' }],
        ['react', { chat_id: deniedDm, message_id: '300', emoji: '👍' }],
        ['edit_message', { chat_id: deniedDm, message_id: '300', text: 'edit' }],
        ['download_attachment', { chat_id: deniedDm, message_id: '300' }],
        ['fetch_messages', { channel: deniedDm }],
      ]
      for (const [name, args] of deniedCases) {
        const res = await client.callTool({ name, arguments: args })
        expect(res.isError).toBe(true)
        expect((res.content as Array<{ text: string }>)[0]?.text).toContain('not allowlisted')
      }

      const allowedDm = '100000000000000001'
      const sendEnv = await client.callTool({
        name: 'reply',
        arguments: { chat_id: allowedDm, text: 'secret', files: [join(stateDir, '.env')] },
      })
      expect(sendEnv.isError).toBe(true)
      expect((sendEnv.content as Array<{ text: string }>)[0]?.text).toContain('refusing to send channel state')

      const outsideFile = join(stateDir, '..', 'ok.txt')
      writeFileSync(outsideFile, 'ok')
      const tooManyFiles = await client.callTool({
        name: 'reply',
        arguments: {
          chat_id: allowedDm,
          text: 'many',
          files: Array.from({ length: 11 }, () => outsideFile),
        },
      })
      expect(tooManyFiles.isError).toBe(true)
      expect((tooManyFiles.content as Array<{ text: string }>)[0]?.text).toContain('max 10 attachments')
    })
  })

  test('server.ts entrypoint enforces token presence and fails closed without network', async () => {
    const noToken = await runIsolated(['server.ts'], { timeoutMs: 5000 })
    expect(noToken.exitCode).toBe(1)
    expect(noToken.stderr).toContain('DISCORD_BOT_TOKEN required')

    // With stdin kept open, login fails under --unshare-net and exits 1.
    const noNet = await withTempDir(async home => {
      const stateDir = join(home, 'state')
      const bwrapArgs = buildBwrapArgs([BUN_BIN, 'server.ts'], {
        home,
        stateDir,
        env: { DISCORD_BOT_TOKEN: 'fake.token.value' },
      })
      const proc = Bun.spawn(bwrapArgs, { cwd: REPO_ROOT, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
      const timer = setTimeout(() => { try { proc.kill() } catch {} }, 5000)
      const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited])
      clearTimeout(timer)
      return { stderr, exitCode }
    })
    expect(noNet.exitCode).toBe(1)
    expect(noNet.stderr).toContain('login failed')
  })
})
