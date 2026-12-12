/**
 * Append-only, hash-chained audit log (JSON Lines).
 *
 * Every entry stores the SHA-256 of the previous entry, so deleting or
 * editing a line breaks the chain and `verify()` reports where. This is the
 * kind of traceability (Nachvollziehbarkeit) GoBD asks for when an AI agent
 * touches bookkeeping data. It does not replace the audit trail inside
 * Lexware Office itself.
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";

export type AuditEvent =
  | "proposed"
  | "approved"
  | "declined"
  | "expired"
  | "executed"
  | "failed"
  | "blocked";

export interface AuditEntry {
  seq: number;
  ts: string;
  event: AuditEvent;
  tool: string;
  actionId?: string;
  summary: string;
  details?: unknown;
  prevHash: string;
  hash: string;
}

const GENESIS = "0".repeat(64);

function hashEntry(e: Omit<AuditEntry, "hash">): string {
  const canonical = JSON.stringify([e.seq, e.ts, e.event, e.tool, e.actionId ?? null, e.summary, e.details ?? null, e.prevHash]);
  return createHash("sha256").update(canonical).digest("hex");
}

export interface AuditSink {
  append(line: string): void;
  readAll(): string[];
}

export function fileSink(path: string): AuditSink {
  return {
    append: (line) => appendFileSync(path, line + "\n", { encoding: "utf8", mode: 0o600 }),
    readAll: () => (existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : []),
  };
}

export function memorySink(lines: string[] = []): AuditSink & { lines: string[] } {
  return { lines, append: (l) => void lines.push(l), readAll: () => [...lines] };
}

export class AuditLog {
  private seq: number;
  private lastHash: string;

  constructor(
    private readonly sink: AuditSink,
    private readonly now: () => Date = () => new Date(),
  ) {
    const existing = sink.readAll();
    const last = existing.length ? (JSON.parse(existing[existing.length - 1]!) as AuditEntry) : undefined;
    this.seq = last ? last.seq : 0;
    this.lastHash = last ? last.hash : GENESIS;
  }

  record(event: AuditEvent, tool: string, summary: string, opts: { actionId?: string; details?: unknown } = {}): AuditEntry {
    const base = {
      seq: this.seq + 1,
      ts: this.now().toISOString(),
      event,
      tool,
      ...(opts.actionId ? { actionId: opts.actionId } : {}),
      summary,
      ...(opts.details !== undefined ? { details: opts.details } : {}),
      prevHash: this.lastHash,
    };
    const entry: AuditEntry = { ...base, hash: hashEntry(base) };
    this.sink.append(JSON.stringify(entry));
    this.seq = entry.seq;
    this.lastHash = entry.hash;
    return entry;
  }

  tail(n: number): AuditEntry[] {
    return this.sink
      .readAll()
      .slice(-n)
      .map((l) => JSON.parse(l) as AuditEntry);
  }

  verify(): { ok: boolean; entries: number; brokenAt?: number; reason?: string } {
    const lines = this.sink.readAll();
    let prev = GENESIS;
    for (let i = 0; i < lines.length; i++) {
      let e: AuditEntry;
      try {
        e = JSON.parse(lines[i]!) as AuditEntry;
      } catch {
        return { ok: false, entries: lines.length, brokenAt: i + 1, reason: "line is not valid JSON" };
      }
      const { hash, ...rest } = e;
      if (e.prevHash !== prev) return { ok: false, entries: lines.length, brokenAt: i + 1, reason: "prevHash does not match previous entry (line removed or reordered)" };
      if (hashEntry(rest) !== hash) return { ok: false, entries: lines.length, brokenAt: i + 1, reason: "hash mismatch (entry was edited)" };
      if (e.seq !== i + 1) return { ok: false, entries: lines.length, brokenAt: i + 1, reason: "sequence gap" };
      prev = hash;
    }
    return { ok: true, entries: lines.length };
  }
}
