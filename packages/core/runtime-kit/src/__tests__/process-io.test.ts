import { describe, expect, mock, test } from 'bun:test'
import { BunSpawnError, spawnFileWithBun } from '../process-io.js'

describe('spawnFileWithBun timeout handling', () => {
  test('kills the spawned process and rejects with BunSpawnError when timeout fires', async () => {
    const kill = mock()
    let rejectOrResolve!: (code: number) => void
    const exited = new Promise<number>((resolve) => {
      rejectOrResolve = resolve
    })

    const promise = spawnFileWithBun('ffmpeg', ['-i', 'in.mp4'], { timeout: 25 }, {
      spawn() {
        return {
          stdout: { text: () => new Promise(() => {}) },
          stderr: { text: () => new Promise(() => {}) },
          exited,
          kill,
        }
      },
    })

    await expect(promise).rejects.toBeInstanceOf(BunSpawnError)
    expect(kill).toHaveBeenCalledTimes(1)
    rejectOrResolve(137)
  })
})
