/// <reference types="bun-types" />
import { describe, expect, it, beforeEach, afterEach, mock, spyOn } from 'bun:test'

describe('logger', () => {
  describe('getLogger', () => {
    it('should return logger with all 5 methods', async () => {
      const getLogger = (await import('../logger.js')).default
      const logger = getLogger('test')

      expect(typeof logger.trace).toBe('function')
      expect(typeof logger.debug).toBe('function')
      expect(typeof logger.info).toBe('function')
      expect(typeof logger.warn).toBe('function')
      expect(typeof logger.error).toBe('function')
    })

    it('should not throw when calling log methods', async () => {
      const getLogger = (await import('../logger.js')).default
      const logger = getLogger('test')

      expect(() => logger.trace('trace')).not.toThrow()
      expect(() => logger.debug('debug')).not.toThrow()
      expect(() => logger.info('info')).not.toThrow()
      expect(() => logger.warn('warn')).not.toThrow()
      expect(() => logger.error('error')).not.toThrow()
    })
  })

  describe('setConsoleLogLevel', () => {
    it('should not throw when setting log level', async () => {
      const { setConsoleLogLevel } = await import('../logger.js')

      expect(() => setConsoleLogLevel('debug')).not.toThrow()
      expect(() => setConsoleLogLevel('info')).not.toThrow()
      expect(() => setConsoleLogLevel('warn')).not.toThrow()
      expect(() => setConsoleLogLevel('error')).not.toThrow()
    })
  })

  describe('redactSensitiveLogText', () => {
    it('redacts credentials in URLs, key-value logs, and authorization headers', async () => {
      const { redactSensitiveLogText } = await import('../logger.js')

      expect(redactSensitiveLogText('connecting to ws://service/?access_token=secret-value&mode=ws'))
        .toBe('connecting to ws://service/?access_token=[REDACTED]&mode=ws')
      expect(redactSensitiveLogText("{ token: 'secret-value', status: 'ready' }"))
        .toBe("{ token: '[REDACTED]', status: 'ready' }")
      expect(redactSensitiveLogText('Authorization: Bearer secret-value'))
        .toBe('Authorization: Bearer [REDACTED]')
    })

    it('redacts composite underscore env keys (ADMIN_TOKEN / PLUGIN_ADMIN_TOKEN / TG_BOT_TOKEN)', async () => {
      const { redactSensitiveLogText } = await import('../logger.js')

      expect(redactSensitiveLogText('ADMIN_TOKEN: abcdef1234567890'))
        .toBe('ADMIN_TOKEN: [REDACTED]')
      expect(redactSensitiveLogText('PLUGIN_ADMIN_TOKEN: abcdef1234567890'))
        .toBe('PLUGIN_ADMIN_TOKEN: [REDACTED]')
      expect(redactSensitiveLogText('TG_BOT_TOKEN: 12345:AAH-some-bot-token'))
        .toBe('TG_BOT_TOKEN: [REDACTED]')
      expect(redactSensitiveLogText('{ PLUGIN_ADMIN_TOKEN: "abcdef123456", status: "ready" }'))
        .toBe('{ PLUGIN_ADMIN_TOKEN: "[REDACTED]", status: "ready" }')
      expect(redactSensitiveLogText('officialAppSecret=abcdef123456'))
        .toBe('officialAppSecret=[REDACTED]')
    })

    it('redacts only the password segment of DATABASE_URL', async () => {
      const { redactSensitiveLogText } = await import('../logger.js')

      expect(redactSensitiveLogText('DATABASE_URL: postgres://napgram:s3cr3t-pw@db:5432/napgram'))
        .toBe('DATABASE_URL: postgres://napgram:[REDACTED]@db:5432/napgram')
      expect(redactSensitiveLogText('{ DATABASE_URL: "redis://:only-password@cache:6379" }'))
        .toBe('{ DATABASE_URL: "redis://:[REDACTED]@cache:6379" }')
      // 不含凭据的 URL 不应被改写
      expect(redactSensitiveLogText('WEB_ENDPOINT: http://localhost:8080/login'))
        .toBe('WEB_ENDPOINT: http://localhost:8080/login')
    })

    it('leaves non-secret keys untouched', async () => {
      const { redactSensitiveLogText } = await import('../logger.js')

      expect(redactSensitiveLogText('{ tokenCount: 5, status: "ready" }'))
        .toBe('{ tokenCount: 5, status: "ready" }')
      expect(redactSensitiveLogText('userSessionId: 42'))
        .toBe('userSessionId: 42')
    })

    it('redacts credentials inside structured console arguments', async () => {
      const stdout = spyOn(Bun.stdout, 'write').mockImplementation(async () => 0)
      const { default: getLogger, setConsoleLogLevel } = await import('../logger.js')
      setConsoleLogLevel('info')

      getLogger('test').info({ token: 'secret-value', status: 'ready' })

      const output = stdout.mock.calls.flat().join(' ')
      expect(output).toContain('token: "[REDACTED]"')
      expect(output).not.toContain('secret-value')
      stdout.mockRestore()
    })
  })

  describe('Error formatting', () => {
    it('formats Error as single-line name: message at warn and info levels without stack or source dump', async () => {
      const stdout = spyOn(Bun.stdout, 'write').mockImplementation(async () => 0)
      const { default: getLogger, setConsoleLogLevel } = await import('../logger.js')
      setConsoleLogLevel('info')

      const err = new TypeError('connection refused token=secret-123')
      err.stack = 'TypeError: connection refused token=secret-123\n    at foo (file.ts:10:5)'

      getLogger('test').warn('failed:', err)
      getLogger('test').info('noticed:', err)

      const outputs = stdout.mock.calls.map(c => String(c[0]))
      expect(outputs).toHaveLength(2)
      expect(outputs[0]).toContain('TypeError: connection refused token=[REDACTED]')
      expect(outputs[0]).not.toContain('at foo (file.ts:10:5)')
      expect(outputs[1]).toContain('TypeError: connection refused token=[REDACTED]')
      expect(outputs[1]).not.toContain('at foo (file.ts:10:5)')
      stdout.mockRestore()
    })

    it('formats Error with stack at error and debug levels (falling back to name: message if stack missing)', async () => {
      const stdout = spyOn(Bun.stdout, 'write').mockImplementation(async () => 0)
      const { default: getLogger, setConsoleLogLevel } = await import('../logger.js')
      setConsoleLogLevel('trace')

      const errWithStack = new Error('boom')
      errWithStack.stack = 'Error: boom\n    at bar (bar.ts:42:3)'
      const errNoStack = new RangeError('no stack')
      errNoStack.stack = ''

      getLogger('test').error(errWithStack)
      getLogger('test').debug(errWithStack)
      getLogger('test').error(errNoStack)

      const outputs = stdout.mock.calls.map(c => String(c[0]))
      expect(outputs).toHaveLength(3)
      expect(outputs[0]).toContain('Error: boom\n    at bar (bar.ts:42:3)')
      expect(outputs[1]).toContain('Error: boom\n    at bar (bar.ts:42:3)')
      expect(outputs[2]).toContain('RangeError: no stack')
      setConsoleLogLevel('info')
      stdout.mockRestore()
    })
  })

  describe('rotateIfNeeded', () => {
    it('should not throw when called', async () => {
      const { rotateIfNeeded } = await import('../logger.js')

      expect(() => rotateIfNeeded()).not.toThrow()
    })
  })
})
