export type LogMeta = Record<string, unknown>;

/** Any structured logger with these methods will do (pino, a console wrapper…). */
export interface Logger {
  debug(msg: string, meta?: LogMeta): void;
  info(msg: string, meta?: LogMeta): void;
  warn(msg: string, meta?: LogMeta): void;
  error(msg: string, meta?: LogMeta): void;
  /** A logger that adds `bindings` to every record. */
  child(bindings: LogMeta): Logger;
}
