import { pino, type Logger } from "pino";
import { redactForLog } from "./pii.js";

/**
 * Structured JSON logger. Every log object passes through redactForLog, so customer
 * names, phones, addresses, message bodies and API keys never reach log storage.
 */
export function createLogger(level = process.env.LOG_LEVEL ?? "info"): Logger {
  return pino({
    level,
    base: { service: "ndr-rescue" },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: {
      level: (label) => ({ level: label }),
      log: (obj) => redactForLog(obj) as Record<string, unknown>,
    },
    redact: {
      paths: ["req.headers.authorization", "headers.authorization", "*.tms_api_key", "tms_api_key"],
      censor: "[secret]",
    },
  });
}

export type { Logger };
