import pino, { Logger, LoggerOptions } from 'pino';
import { env } from './config/env';

export const loggerOptions: LoggerOptions = {
  level: env.logLevel,
  base: { service: env.serviceName, pid: process.pid },
  redact: {
    paths: [
      'req.headers["x-api-key"]',
      'req.headers.authorization',
      'headers["x-api-key"]',
      'headers.authorization',
      '*.password',
      '*.secret',
    ],
    censor: '[redacted]',
  },
};

export const logger = pino(loggerOptions);

const ERROR_THROTTLE_MS = 30000;

export function throttledErrorLogger(
  log: Pick<Logger, 'error' | 'info'>,
  msg: string,
  windowMs: number = ERROR_THROTTLE_MS,
  now: () => number = Date.now
) {
  let lastMessage = '';
  let lastLoggedAt = 0;
  let suppressed = 0;

  function error(err: Error): void {
    const at = now();
    if (err.message === lastMessage && at - lastLoggedAt < windowMs) {
      suppressed++;
      return;
    }
    log.error(suppressed ? { err, suppressed } : { err }, msg);
    lastMessage = err.message;
    lastLoggedAt = at;
    suppressed = 0;
  }

  function recovered(): void {
    if (!lastMessage) return;
    log.info(suppressed ? { suppressed } : {}, `${msg}: recovered`);
    lastMessage = '';
    suppressed = 0;
  }

  return { error, recovered };
}
