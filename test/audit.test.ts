import { describe, expect, it } from "vitest";
import { AuditLog, memorySink } from "../src/audit.js";

describe("AuditLog", () => {
  it("builds a verifiable hash chain and resumes it after restart", () => {
    const sink = memorySink();
    const a = new AuditLog(sink);
    a.record("proposed", "lexware_create_invoice", "draft for ACME", { actionId: "x" });
    a.record("approved", "lexware_create_invoice", "ok", { actionId: "x" });
    const b = new AuditLog(sink); // simulates a server restart
    b.record("executed", "lexware_create_invoice", "done", { actionId: "x", details: { id: "inv-1" } });
    expect(b.verify()).toEqual({ ok: true, entries: 3 });
    expect(b.tail(1)[0]!.seq).toBe(3);
  });

  it("detects an edited entry", () => {
    const sink = memorySink();
    const a = new AuditLog(sink);
    a.record("proposed", "t", "invoice 100 EUR");
    a.record("executed", "t", "done");
    sink.lines[0] = sink.lines[0]!.replace("100 EUR", "10 EUR");
    expect(a.verify()).toMatchObject({ ok: false, brokenAt: 1, reason: expect.stringMatching(/edited/) });
  });

  it("detects a removed entry", () => {
    const sink = memorySink();
    const a = new AuditLog(sink);
    a.record("proposed", "t", "1");
    a.record("approved", "t", "2");
    a.record("executed", "t", "3");
    sink.lines.splice(1, 1);
    expect(a.verify()).toMatchObject({ ok: false, brokenAt: 2 });
  });
});
