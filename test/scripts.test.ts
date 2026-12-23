import { describe, expect, test } from 'bun:test'
import { join } from 'path'
import { runIsolated, withTempDir } from './_helpers.ts'

describe('scripts/ and orchestrator.ts load and print usage', () => {
  test('argument-requiring scripts print usage and exit 1 without args', async () => {
    const cases: Array<[string, string]> = [
      ['scripts/add-user.ts', 'Usage: bun scripts/add-user.ts <user-id> [channel-id]'],
      ['scripts/remove-user.ts', 'Usage: bun scripts/remove-user.ts <user-id> [channel-id]'],
      ['scripts/stop-session.ts', 'Usage: bun scripts/stop-session.ts <channel-id>'],
      ['scripts/restart-session.ts', 'Usage: bun scripts/restart-session.ts <channel-id>'],
      ['scripts/cleanup-session.ts', 'Usage: bun scripts/cleanup-session.ts <channel-id>'],
      ['scripts/create-channel.ts', 'Usage: bun scripts/create-channel.ts <name> [guild-id]'],
    ]
    const results = await Promise.all(cases.map(([script]) => runIsolated([script], { timeoutMs: 5000 })))
    cases.forEach(([, expected], i) => {
      expect(results[i]!.exitCode).toBe(1)
      expect(results[i]!.stderr).toContain(expected)
    })
  })

  test('a channel id that is not a number is refused before any session or folder is touched', async () => {
    for (const script of ['cleanup-session', 'stop-session', 'restart-session']) {
      const r = await runIsolated([`scripts/${script}.ts`, '../../precious'], { timeoutMs: 5000 })
      expect([r.exitCode, r.stderr.includes('Usage:')]).toEqual([1, true])
    }
  })

  test('discord-client scripts and orchestrator fail cleanly without token', async () => {
    const cases: Array<[string, string]> = [
      ['scripts/check-permissions.ts', 'DISCORD_BOT_TOKEN required'],
      ['scripts/invite-url.ts', 'DISCORD_BOT_TOKEN required'],
      ['scripts/setup-server.ts', 'DISCORD_BOT_TOKEN required'],
      ['orchestrator.ts', 'DISCORD_BOT_TOKEN required'],
    ]
    const results = await Promise.all(cases.map(([script]) => runIsolated([script], { timeoutMs: 5000 })))
    cases.forEach(([, expected], i) => {
      expect(results[i]!.exitCode).toBe(1)
      expect(results[i]!.stderr).toContain(expected)
    })
  })

  test('local state scripts run cleanly against an empty temp state dir', async () => {
    const [access, sessions, backup, dashboard] = await Promise.all([
      runIsolated(['scripts/list-access.ts'], { timeoutMs: 5000 }),
      runIsolated(['scripts/list-sessions.ts'], { timeoutMs: 5000 }),
      runIsolated(['scripts/backup-workspaces.ts'], { timeoutMs: 5000 }),
      runIsolated(['scripts/update-dashboard.ts'], { timeoutMs: 5000 }),
    ])
    expect(access.exitCode).toBe(0)
    expect(access.stdout).toContain('DM policy: pairing')

    expect(sessions.exitCode).toBe(0)
    expect(sessions.stdout).toContain('No sessions found.')

    expect(backup.exitCode).toBe(1)
    expect(backup.stderr).toContain('No workspaces directory found')

    expect(dashboard.exitCode).toBe(1)
    expect(dashboard.stderr).toContain('DISCORD_DASHBOARD_CHANNEL or DISCORD_ORCHESTRATOR_CHANNEL must be set')
  })

  test('add-user, list-access, and remove-user round-trip on isolated state', async () => {
    await withTempDir(async home => {
      const stateDir = join(home, 'state')
      const addGlobal = await runIsolated(['scripts/add-user.ts', '111111'], { home, stateDir, timeoutMs: 5000 })
      expect(addGlobal.exitCode).toBe(0)

      const addChan = await runIsolated(['scripts/add-user.ts', '222222', '999999'], { home, stateDir, timeoutMs: 5000 })
      expect(addChan.exitCode).toBe(0)

      const listed = await runIsolated(['scripts/list-access.ts'], { home, stateDir, timeoutMs: 5000 })
      expect(listed.exitCode).toBe(0)
      expect(listed.stdout).toContain('111111')
      expect(listed.stdout).toContain('#999999')
      expect(listed.stdout).toContain('222222')

      const rmGlobal = await runIsolated(['scripts/remove-user.ts', '111111'], { home, stateDir, timeoutMs: 5000 })
      expect(rmGlobal.exitCode).toBe(0)

      const rmChan = await runIsolated(['scripts/remove-user.ts', '222222', '999999'], { home, stateDir, timeoutMs: 5000 })
      expect(rmChan.exitCode).toBe(0)

      const after = await runIsolated(['scripts/list-access.ts'], { home, stateDir, timeoutMs: 5000 })
      expect(after.stdout).toContain('Global DM allowlist: (empty)')
      expect(after.stdout).not.toContain('222222')
    })
  })
})
