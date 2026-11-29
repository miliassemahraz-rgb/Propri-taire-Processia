import type { LoggerService } from '@nestjs/common';
import { describeError, maskText, stackFrames, type Logger } from '@processia/config/logger';

type Level = 'info' | 'warn' | 'error' | 'debug' | 'trace' | 'fatal';

/**
 * Adaptateur Nest vers pino (ADR 0032). Tous les `new Logger(...)` des services passent par lui :
 * les messages sont masqués (`maskText`) et les erreurs réduites à leur type, leur code et leurs
 * lignes de pile, sans les paramètres des requêtes SQL ni les contenus de mission.
 */
export class PinoNestLogger implements LoggerService {
  constructor(private readonly logger: Logger) {}

  log(message: unknown, ...rest: unknown[]): void {
    this.write('info', message, rest);
  }
  warn(message: unknown, ...rest: unknown[]): void {
    this.write('warn', message, rest);
  }
  error(message: unknown, ...rest: unknown[]): void {
    this.write('error', message, rest);
  }
  debug(message: unknown, ...rest: unknown[]): void {
    this.write('debug', message, rest);
  }
  verbose(message: unknown, ...rest: unknown[]): void {
    this.write('trace', message, rest);
  }
  fatal(message: unknown, ...rest: unknown[]): void {
    this.write('fatal', message, rest);
  }

  private write(level: Level, message: unknown, rest: unknown[]): void {
    // Convention Nest : `(message, [trace,] context)`.
    const strings = rest.filter((item): item is string => typeof item === 'string');
    const context = strings.length > 0 ? strings[strings.length - 1] : undefined;
    const trace = level === 'error' && strings.length > 1 ? strings[0] : undefined;
    const fields: Record<string, unknown> = {};
    if (context !== undefined) fields['context'] = context;
    let text: string;
    if (message instanceof Error) {
      const described = describeError(message);
      fields['err'] = { name: described.name, ...(described.code ? { code: described.code } : {}) };
      fields['frames'] = stackFrames(message.stack);
      text = described.message;
    } else if (typeof message === 'string') {
      text = maskText(message);
    } else {
      text = maskText(JSON.stringify(message) ?? String(message));
    }
    if (trace !== undefined) fields['frames'] = stackFrames(trace);
    this.logger[level](fields, text);
  }
}
