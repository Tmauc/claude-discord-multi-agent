import { describe, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { ChannelType, type Attachment } from 'discord.js'
import {
  assertSendable,
  chunk,
  formatPermissionSummary,
  PERMISSION_REPLY_RE,
  pruneExpired,
  safeAttName,
  type Access,
} from '../server.ts'
import { runIsolated, withTempDir } from './_helpers.ts'

async function runAccessScenario(
  access: Partial<Access> | null,
  script: string,
  extraEnv: Record<string, string> = {},
): Promise<{ stdout: string; stderr: string; exitCode: number; saved: string | null }> {
  return withTempDir(async home => {
    const stateDir = join(home, 'state')
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    const accessPath = join(stateDir, 'access.json')
    if (access !== null) {
      writeFileSync(accessPath, JSON.stringify(access), { mode: 0o600 })
    }
    const res = await runIsolated(['-e', script], { home, stateDir, env: extraEnv, timeoutMs: 5000 })
    let saved: string | null = null
    try { saved = readFileSync(accessPath, 'utf8') } catch {}
    return { ...res, saved }
  })
}

const MSG_HELPER = `
import { ChannelType } from 'discord.js'
import { gate, noteSent, loadAccess, assertSendable } from './server.ts'
const dmMsg = (userId, channelId = 'dm-1') => ({
  author: { id: userId, bot: false },
  channelId,
  content: 'hi',
  channel: { type: ChannelType.DM, isThread: () => false },
  mentions: { has: () => false },
  reference: null,
})
const guildMsg = (userId, channelId, opts = {}) => ({
  author: { id: userId, bot: false },
  channelId: opts.thread ? opts.threadId : channelId,
  content: opts.content ?? 'hello',
  channel: {
    type: ChannelType.GuildText,
    isThread: () => Boolean(opts.thread),
    parentId: opts.thread ? channelId : null,
  },
  mentions: { has: () => Boolean(opts.mentioned) },
  reference: opts.replyTo ? { messageId: opts.replyTo } : null,
  fetchReference: async () => { throw new Error('no network') },
})
`

describe('pure helpers from server.ts', () => {
  test('chunk respects limit and newline mode', () => {
    expect(chunk('short', 10, 'length')).toEqual(['short'])
    expect(chunk('abcdefghij', 4, 'length')).toEqual(['abcd', 'efgh', 'ij'])
    const parts = chunk('paragraph one\n\nparagraph two\n\nend', 20, 'newline')
    expect(parts.length).toBeGreaterThanOrEqual(2)
    expect(parts.every(p => p.length <= 20)).toBe(true)
    expect(parts[0]).toBe('paragraph one')
  })

  test('safeAttName strips frame delimiters', () => {
    const att = { id: '42', name: 'evil[1];\r\nname.png' } as unknown as Attachment
    expect(safeAttName(att)).toBe('evil_1____name.png')
    expect(safeAttName({ id: '99', name: null } as unknown as Attachment)).toBe('99')
  })

  test('PERMISSION_REPLY_RE accepts valid codes and rejects chatter or letter l', () => {
    expect(PERMISSION_REPLY_RE.test('yes abcde')).toBe(true)
    expect(PERMISSION_REPLY_RE.test('N kmzpq')).toBe(true)
    expect(PERMISSION_REPLY_RE.test('yes')).toBe(false)
    expect(PERMISSION_REPLY_RE.test('yes abcle')).toBe(false)
    expect(PERMISSION_REPLY_RE.test('ok yes abcde')).toBe(false)
  })

  test('formatPermissionSummary summarizes Bash, file tools, and invalid JSON', () => {
    expect(formatPermissionSummary('Bash', JSON.stringify({ command: 'echo ok' }))).toContain('echo ok')
    expect(formatPermissionSummary('Read', JSON.stringify({ file_path: '/tmp/a.txt' }))).toContain('/tmp/a.txt')
    expect(formatPermissionSummary('Custom', 'raw-preview')).toContain('raw-preview')
  })

  test('pruneExpired removes only expired pending entries', () => {
    const now = Date.now()
    const a: Access = {
      dmPolicy: 'pairing',
      allowFrom: [],
      groups: {},
      pending: {
        old: { senderId: '1', chatId: 'c1', createdAt: now - 10_000, expiresAt: now - 1, replies: 1 },
        fresh: { senderId: '2', chatId: 'c2', createdAt: now, expiresAt: now + 60_000, replies: 1 },
      },
    }
    expect(pruneExpired(a)).toBe(true)
    expect(Object.keys(a.pending)).toEqual(['fresh'])
    expect(pruneExpired(a)).toBe(false)
  })
})

describe('ACCESS.md rules enforced by gate() and assertSendable()', () => {
  test('pairing mode issues code, resends once, drops third, caps pending at 3', async () => {
    const res = await runAccessScenario(null, `
      ${MSG_HELPER}
      const r1 = await gate(dmMsg('u1', 'dm1'))
      const r2 = await gate(dmMsg('u1', 'dm1'))
      const r3 = await gate(dmMsg('u1', 'dm1'))
      const r4 = await gate(dmMsg('u2', 'dm2'))
      const r5 = await gate(dmMsg('u3', 'dm3'))
      const r6 = await gate(dmMsg('u4', 'dm4'))
      console.log(JSON.stringify({ r1, r2, r3, r4, r5, r6, pendingCount: Object.keys(loadAccess().pending).length }))
    `)
    expect(res.exitCode).toBe(0)
    const out = JSON.parse(res.stdout)
    expect(out.r1.action).toBe('pair')
    expect(out.r1.isResend).toBe(false)
    expect(out.r2.action).toBe('pair')
    expect(out.r2.isResend).toBe(true)
    expect(out.r2.code).toBe(out.r1.code)
    expect(out.r3.action).toBe('drop')
    expect(out.r4.action).toBe('pair')
    expect(out.r5.action).toBe('pair')
    expect(out.r6.action).toBe('drop')
    expect(out.pendingCount).toBe(3)
  })

  test('allowlist and disabled DM policies', async () => {
    const allowlist = await runAccessScenario(
      { dmPolicy: 'allowlist', allowFrom: ['allowed-u'], groups: {}, pending: {} },
      `
        ${MSG_HELPER}
        console.log(JSON.stringify({
          ok: (await gate(dmMsg('allowed-u'))).action,
          bad: (await gate(dmMsg('stranger'))).action,
        }))
      `,
    )
    expect(JSON.parse(allowlist.stdout)).toEqual({ ok: 'deliver', bad: 'drop' })

    const disabled = await runAccessScenario(
      {
        dmPolicy: 'disabled',
        allowFrom: ['allowed-u'],
        groups: { g1: { requireMention: false, allowFrom: [] } },
        pending: {},
      },
      `
        ${MSG_HELPER}
        console.log(JSON.stringify({
          dm: (await gate(dmMsg('allowed-u'))).action,
          group: (await gate(guildMsg('allowed-u', 'g1'))).action,
        }))
      `,
    )
    expect(JSON.parse(disabled.stdout)).toEqual({ dm: 'drop', group: 'drop' })
  })

  test('guild channel requireMention, mentionPatterns, reply-to-bot, allowFrom, and thread inheritance', async () => {
    const res = await runAccessScenario(
      {
        dmPolicy: 'allowlist',
        allowFrom: ['u1'],
        mentionPatterns: ['^hey claude\\b'],
        groups: {
          gMention: { requireMention: true, allowFrom: [] },
          gOpen: { requireMention: false, allowFrom: ['u-ok'] },
        },
        pending: {},
      },
      `
        ${MSG_HELPER}
        noteSent('bot-msg-1')
        console.log(JSON.stringify({
          unlisted: (await gate(guildMsg('u1', 'gOther'))).action,
          noMention: (await gate(guildMsg('u1', 'gMention', { content: 'just chatting' }))).action,
          pattern: (await gate(guildMsg('u1', 'gMention', { content: 'hey claude help' }))).action,
          replyToBot: (await gate(guildMsg('u1', 'gMention', { replyTo: 'bot-msg-1' }))).action,
          threadPattern: (await gate(guildMsg('u1', 'gMention', { thread: true, threadId: 't1', content: 'hey claude' }))).action,
          stranger: (await gate(guildMsg('u2', 'gMention', { content: 'hey claude help' }))).action,
          openAllowed: (await gate(guildMsg('u-ok', 'gOpen'))).action,
          openDenied: (await gate(guildMsg('u-no', 'gOpen'))).action,
        }))
      `,
    )
    expect(res.exitCode).toBe(0)
    expect(JSON.parse(res.stdout)).toEqual({
      unlisted: 'drop',
      noMention: 'drop',
      pattern: 'deliver',
      replyToBot: 'deliver',
      threadPattern: 'deliver',
      stranger: 'drop',
      openAllowed: 'deliver',
      openDenied: 'drop',
    })
  })

  test('a channel the orchestrator registered obeys the global allowlist only, and nobody when it is empty', async () => {
    const groups = { spawned: { requireMention: false, allowFrom: [] } }
    const script = `
      ${MSG_HELPER}
      console.log(JSON.stringify({ owner: (await gate(guildMsg('owner', 'spawned'))).action, member: (await gate(guildMsg('member', 'spawned'))).action }))
    `
    const paired = await runAccessScenario({ dmPolicy: 'pairing', allowFrom: ['owner'], groups, pending: {} }, script)
    expect(JSON.parse(paired.stdout)).toEqual({ owner: 'deliver', member: 'drop' })
    const nobody = await runAccessScenario({ dmPolicy: 'pairing', allowFrom: [], groups, pending: {} }, script)
    expect(JSON.parse(nobody.stdout)).toEqual({ owner: 'drop', member: 'drop' })
  })

  test('DISCORD_CHANNEL_FILTER isolates channels and static mode downgrades pairing', async () => {
    const filtered = await runAccessScenario(
      {
        dmPolicy: 'allowlist',
        allowFrom: ['u1'],
        groups: {
          c1: { requireMention: false, allowFrom: [] },
          c2: { requireMention: false, allowFrom: [] },
        },
        pending: {},
      },
      `
        ${MSG_HELPER}
        console.log(JSON.stringify({
          c1: (await gate(guildMsg('u1', 'c1'))).action,
          c2: (await gate(guildMsg('u1', 'c2'))).action,
          t1: (await gate(guildMsg('u1', 'c1', { thread: true, threadId: 'thread-9' }))).action,
        }))
      `,
      { DISCORD_CHANNEL_FILTER: 'c1' },
    )
    expect(JSON.parse(filtered.stdout)).toEqual({ c1: 'deliver', c2: 'drop', t1: 'deliver' })

    const stat = await runAccessScenario(
      { dmPolicy: 'pairing', allowFrom: [], groups: {}, pending: {} },
      `
        ${MSG_HELPER}
        console.log(JSON.stringify({
          policy: loadAccess().dmPolicy,
          dm: (await gate(dmMsg('stranger'))).action,
        }))
      `,
      { DISCORD_ACCESS_MODE: 'static' },
    )
    expect(stat.stderr).toContain('downgraded to "allowlist"')
    expect(JSON.parse(stat.stdout)).toEqual({ policy: 'allowlist', dm: 'drop' })
    expect(JSON.parse(stat.saved!).dmPolicy).toBe('pairing')
  })

  test('assertSendable blocks channel state files except inbox/', async () => {
    const res = await runAccessScenario(
      { dmPolicy: 'allowlist', allowFrom: [], groups: {}, pending: {} },
      `
        import { mkdirSync, writeFileSync } from 'fs'
        import { join } from 'path'
        import { assertSendable } from './server.ts'
        const stateDir = process.env.DISCORD_STATE_DIR
        const envFile = join(stateDir, '.env')
        const inboxDir = join(stateDir, 'inbox')
        const inboxFile = join(inboxDir, 'ok.png')
        mkdirSync(inboxDir, { recursive: true })
        writeFileSync(envFile, 'DISCORD_BOT_TOKEN=fake\\n')
        writeFileSync(inboxFile, 'ok')
        let blockedEnv = false
        try { assertSendable(envFile) } catch { blockedEnv = true }
        let blockedAccess = false
        try { assertSendable(join(stateDir, 'access.json')) } catch { blockedAccess = true }
        assertSendable(inboxFile)
        console.log(JSON.stringify({ blockedEnv, blockedAccess }))
      `,
    )
    expect(res.exitCode).toBe(0)
    expect(JSON.parse(res.stdout)).toEqual({ blockedEnv: true, blockedAccess: true })
    // Silence unused import warning if ChannelType is only used inside subprocess strings
    expect(ChannelType.DM).toBe(1)
    expect(typeof assertSendable).toBe('function')
  })
})
