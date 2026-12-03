import { getLogger } from '../shared-runtime.js'
import { runtimeFileIO } from '../bun-file-io.js'
import { runFfmpegGated } from './ffmpeg-gate.js'

const logger = getLogger('convertWithFfmpeg')

export default async function (sourcePath: string, targetPath: string, format: string, srcFormat?: string, videoFilter?: string) {
  const stagingPath = `${targetPath}.part-${process.pid}-${Math.random().toString(36).slice(2)}`
  try {
    const args: string[] = ['-y']
    if (srcFormat) {
      args.push('-c:v', srcFormat)
    }
    args.push('-i', sourcePath)
    if (format === 'gif') {
      if (videoFilter) {
        args.push('-filter_complex', `[0:v]${videoFilter},palettegen=reserve_transparent=on [p]; [0:v]${videoFilter}[scaled]; [scaled][p]paletteuse=dither=floyd_steinberg`)
      }
      else {
        args.push('-filter_complex', '[0:v] palettegen=reserve_transparent=on [p]; [0:v][p] paletteuse=dither=floyd_steinberg')
      }
    }
    if (format === 'webm') {
      args.push('-c:v', 'libvpx-vp9')
    }
    if (format === 'png') {
      args.push('-frames:v', '1', '-c:v', 'png', '-f', 'image2', stagingPath)
    }
    else {
      args.push('-f', format, stagingPath)
    }

    logger.debug(`正在启动 ffmpeg: ffmpeg ${args.join(' ')}`)
    // 统一过进程级闸门：超过 FFMPEG_CONCURRENCY（默认 2）的任务在这里排队，不再无限 fork
    await runFfmpegGated(args)
    await runtimeFileIO.rename(stagingPath, targetPath)
  }
  catch (e) {
    logger.error(e, 'ffmpeg 转换失败')
    for (const file of [stagingPath, targetPath]) {
      try {
        await runtimeFileIO.remove(file, { force: true })
      }
      catch (cleanupError) {
        logger.warn(cleanupError, `无法清理转换结果文件: ${file}`)
      }
    }
    throw e
  }
}
