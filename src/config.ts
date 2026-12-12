/**
 * Runtime configuration, read from environment variables.
 *
 * Safe defaults: writes are OFF unless explicitly enabled, and finalizing
 * (which makes an invoice legally binding and undeletable under GoBD) needs
 * its own switch on top of that.
 */
export type WriteMode = "off" | "draft" | "full";

export interface Config {
  apiKey: string;
  baseUrl: string;
  writeMode: WriteMode;
  auditLogPath: string;
  /** Max requests per second towards Lexware Office (documented limit: 2). */
  requestsPerSecond: number;
  /** How long a pending approval stays valid, in milliseconds. */
  approvalTtlMs: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const apiKey = env.LEXWARE_API_KEY ?? env.LEXOFFICE_API_KEY ?? "";
  if (!apiKey) {
    throw new Error(
      "LEXWARE_API_KEY is not set. Create a key in Lexware Office under Erweiterungen > Public API and pass it via the environment.",
    );
  }
  const rawMode = (env.KONTOR_WRITE_MODE ?? "off").toLowerCase();
  if (!["off", "draft", "full"].includes(rawMode)) {
    throw new Error(`KONTOR_WRITE_MODE must be off, draft or full (got "${rawMode}")`);
  }
  return {
    apiKey,
    baseUrl: (env.LEXWARE_BASE_URL ?? "https://api.lexware.io").replace(/\/+$/, ""),
    writeMode: rawMode as WriteMode,
    auditLogPath: env.KONTOR_AUDIT_LOG ?? "kontor-audit.jsonl",
    requestsPerSecond: Number(env.KONTOR_RPS ?? 2),
    approvalTtlMs: Number(env.KONTOR_APPROVAL_TTL_SECONDS ?? 600) * 1000,
  };
}
