export interface BunSpawnProcess {
  stdout?: { text(): Promise<string> } | null
  stderr?: { text(): Promise<string> } | null
  exited: Promise<number>
  kill?: (signal?: number | NodeJS.Signals) => void
}

export interface BunSpawnRuntime {
  spawn(argv: string[], options?: {
    cwd?: string
    env?: Record<string, string | undefined>
    signal?: AbortSignal
    timeout?: number
    stdout?: 'pipe' | 'ignore' | 'inherit'
    stderr?: 'pipe' | 'ignore' | 'inherit'
  }): BunSpawnProcess
}

export interface BunSpawnResult {
  command: string[]
  stdout: string
  stderr: string
  exitCode: number
}

export class BunSpawnError extends Error {
  constructor(
    message: string,
    readonly result: BunSpawnResult,
  ) {
    super(message)
    this.name = 'BunSpawnError'
  }
}

function detectRuntime(): BunSpawnRuntime {
  const runtime = (globalThis as typeof globalThis & { Bun?: BunSpawnRuntime }).Bun
  if (!runtime) {
    throw new Error('Bun.spawn is unavailable; run this adapter under Bun')
  }
  return runtime
}

async function readOutput(stream: { text(): Promise<string> } | null | undefined): Promise<string> {
  return stream ? await stream.text() : ''
}

export async function spawnFileWithBun(
  command: string,
  args: string[] = [],
  options: {
    cwd?: string
    env?: Record<string, string | undefined>
    signal?: AbortSignal
    timeout?: number
  } = {},
  runtime: BunSpawnRuntime = detectRuntime(),
): Promise<BunSpawnResult> {
  const argv = [command, ...args]
  const proc = runtime.spawn(argv, {
    ...options,
    stdout: 'pipe',
    stderr: 'pipe',
  })

  const timeoutMs = typeof options.timeout === 'number' && Number.isFinite(options.timeout) && options.timeout > 0
    ? options.timeout
    : undefined

  let timedOut = false
  let timeoutId: ReturnType<typeof setTimeout> | undefined

  const runPromise = Promise.all([
    readOutput(proc.stdout),
    readOutput(proc.stderr),
    proc.exited,
  ])

  let stdout: string
  let stderr: string
  let exitCode: number

  try {
    if (timeoutMs !== undefined) {
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timeoutId = setTimeout(() => {
          timedOut = true
          try {
            proc.kill?.()
          }
          catch {
            // ignore kill errors
          }
          reject(new BunSpawnError(
            `Command timed out after ${timeoutMs}ms: ${command}`,
            { command: argv, stdout: '', stderr: '', exitCode: -1 },
          ))
        }, timeoutMs)
      })
      ;[stdout, stderr, exitCode] = await Promise.race([runPromise, timeoutPromise])
    }
    else {
      ;[stdout, stderr, exitCode] = await runPromise
    }
  }
  finally {
    if (timeoutId !== undefined)
      clearTimeout(timeoutId)
  }

  const result = { command: argv, stdout, stderr, exitCode }

  if (timedOut) {
    throw new BunSpawnError(`Command timed out after ${timeoutMs}ms: ${command}`, result)
  }

  if (exitCode !== 0) {
    const detail = stderr.trim() || `exit code ${exitCode}`
    throw new BunSpawnError(`Command failed: ${command}: ${detail}`, result)
  }

  return result
}
