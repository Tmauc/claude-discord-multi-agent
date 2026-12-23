import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

export const REPO_ROOT = join(import.meta.dir, '..')

/** Resolve the real bun binary so bwrap with a temporary HOME bypasses mise shims. */
export function resolveBunBinary(): string {
  const fromPath = Bun.which('bun')
  if (fromPath && !fromPath.includes('/mise/shims/')) return fromPath
  const mise = Bun.spawnSync(['mise', 'which', 'bun'], { stdout: 'pipe', stderr: 'ignore' })
  if (mise.exitCode === 0) {
    const resolved = mise.stdout.toString().trim()
    if (resolved) return resolved
  }
  return process.execPath
}

export const BUN_BIN = resolveBunBinary()

export function withTempDir<T>(fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'discord-agent-test-'))
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }))
}

export type RunResult = {
  exitCode: number
  stdout: string
  stderr: string
}

export type RunOptions = {
  env?: Record<string, string | undefined>
  cwd?: string
  home?: string
  stateDir?: string
  stdin?: string
  timeoutMs?: number
}

/** Build a bwrap invocation with --unshare-net and isolated HOME / DISCORD_STATE_DIR. */
export function buildBwrapArgs(cmd: string[], opts: { home: string; stateDir: string; env?: Record<string, string | undefined> }): string[] {
  const args = [
    'bwrap',
    '--unshare-net',
    '--die-with-parent',
    '--ro-bind', '/', '/',
    '--bind', opts.home, opts.home,
    '--dev', '/dev',
    '--proc', '/proc',
    '--clearenv',
    '--setenv', 'HOME', opts.home,
    '--setenv', 'TMPDIR', opts.home,
    '--setenv', 'DISCORD_STATE_DIR', opts.stateDir,
    '--setenv', 'PATH', '/usr/local/bin:/usr/bin:/bin',
  ]
  if (opts.stateDir !== opts.home && !opts.stateDir.startsWith(opts.home + '/')) {
    args.push('--bind', opts.stateDir, opts.stateDir)
  }
  for (const [k, v] of Object.entries(opts.env ?? {})) {
    if (v !== undefined) args.push('--setenv', k, v)
  }
  args.push(...cmd)
  return args
}

export async function runIsolated(cmd: string[], opts: RunOptions = {}): Promise<RunResult> {
  const ownTemp = !opts.home
  const home = opts.home ?? mkdtempSync(join(tmpdir(), 'discord-agent-home-'))
  const stateDir = opts.stateDir ?? join(home, 'state')
  const argv = buildBwrapArgs([BUN_BIN, ...cmd], { home, stateDir, env: opts.env })
  try {
    const proc = Bun.spawn(argv, {
      cwd: opts.cwd ?? REPO_ROOT,
      stdin: opts.stdin !== undefined ? new TextEncoder().encode(opts.stdin) : 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const timer = opts.timeoutMs
      ? setTimeout(() => { try { proc.kill() } catch {} }, opts.timeoutMs)
      : undefined
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    if (timer) clearTimeout(timer)
    return { exitCode, stdout, stderr }
  } finally {
    if (ownTemp) rmSync(home, { recursive: true, force: true })
  }
}
