export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogFormat = "text" | "json";

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export function isLogLevel(value: string): value is LogLevel {
  return value in LEVEL_ORDER;
}

/** stderr-only logger: stdout is reserved for the MCP JSON-RPC stream. */
export class Logger {
  constructor(
    private readonly level: LogLevel,
    private readonly format: LogFormat,
    private readonly name: string
  ) {}

  private write(level: LogLevel, message: string, fields?: Record<string, unknown>): void {
    if (LEVEL_ORDER[level] < LEVEL_ORDER[this.level]) return;
    if (this.format === "json") {
      process.stderr.write(
        `${JSON.stringify({ ts: new Date().toISOString(), level, logger: this.name, message, ...fields })}\n`
      );
      return;
    }
    const suffix = fields && Object.keys(fields).length > 0 ? ` ${JSON.stringify(fields)}` : "";
    process.stderr.write(`[${this.name}] ${level.toUpperCase()} ${message}${suffix}\n`);
  }

  debug(message: string, fields?: Record<string, unknown>): void {
    this.write("debug", message, fields);
  }

  info(message: string, fields?: Record<string, unknown>): void {
    this.write("info", message, fields);
  }

  warn(message: string, fields?: Record<string, unknown>): void {
    this.write("warn", message, fields);
  }

  error(message: string, fields?: Record<string, unknown>): void {
    this.write("error", message, fields);
  }
}
