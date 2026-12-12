/**
 * Human-in-the-loop approval for every write action.
 *
 * Two paths, chosen per call:
 *
 * 1. MCP elicitation (preferred). If the client advertises the `elicitation`
 *    capability, the server itself asks the human "Create this invoice?" with
 *    a preview, through the client UI. The model never sees a way around it.
 *
 * 2. Two-step fallback. For clients without elicitation, the write tool only
 *    *stages* the action and returns a preview plus an `actionId`. Nothing is
 *    sent to Lexware Office until `confirm_action` is called with that id.
 *    `confirm_action` is annotated as destructive, so clients that ask before
 *    destructive tools (Claude Desktop, Claude Code, Cursor...) show the human
 *    a prompt. The staged payload is frozen: the model cannot change what gets
 *    executed between preview and confirmation.
 */
import { createHash, randomUUID } from "node:crypto";
import type { AuditLog } from "./audit.js";

export interface StagedAction<R = unknown> {
  id: string;
  tool: string;
  summary: string;
  preview: unknown;
  payloadHash: string;
  irreversible: boolean;
  createdAt: number;
  expiresAt: number;
  execute: () => Promise<R>;
}

export type Elicitor = (message: string) => Promise<"approved" | "declined">;

export type ApprovalOutcome<R> =
  | { status: "executed"; result: R; via: "elicitation" }
  | { status: "declined"; via: "elicitation" }
  | { status: "staged"; action: Omit<StagedAction<R>, "execute"> };

export class ApprovalGate {
  private readonly staged = new Map<string, StagedAction>();

  constructor(
    private readonly audit: AuditLog,
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Ask for approval and run `execute` only once a human has said yes.
   * `elicit` is undefined when the connected client cannot elicit.
   */
  async run<R>(params: {
    tool: string;
    summary: string;
    preview: unknown;
    payload: unknown;
    irreversible?: boolean;
    execute: () => Promise<R>;
    elicit?: Elicitor;
  }): Promise<ApprovalOutcome<R>> {
    const payloadHash = createHash("sha256").update(JSON.stringify(params.payload)).digest("hex");
    const actionId = randomUUID();
    this.audit.record("proposed", params.tool, params.summary, { actionId, details: { payloadHash, irreversible: !!params.irreversible, preview: params.preview } });

    if (params.elicit) {
      const message = renderApprovalMessage(params.summary, params.preview, !!params.irreversible);
      const answer = await params.elicit(message);
      if (answer !== "approved") {
        this.audit.record("declined", params.tool, params.summary, { actionId });
        return { status: "declined", via: "elicitation" };
      }
      this.audit.record("approved", params.tool, "approved by human via elicitation", { actionId });
      const result = await this.executeAudited(params.tool, params.summary, actionId, params.execute);
      return { status: "executed", result, via: "elicitation" };
    }

    this.purgeExpired();
    const action: StagedAction<R> = {
      id: actionId,
      tool: params.tool,
      summary: params.summary,
      preview: params.preview,
      payloadHash,
      irreversible: !!params.irreversible,
      createdAt: this.now(),
      expiresAt: this.now() + this.ttlMs,
      execute: params.execute,
    };
    this.staged.set(actionId, action as StagedAction);
    const { execute: _omit, ...publicView } = action;
    return { status: "staged", action: publicView };
  }

  /** Executes a staged action exactly once. */
  async confirm(actionId: string): Promise<{ action: Omit<StagedAction, "execute">; result: unknown }> {
    this.purgeExpired();
    const action = this.staged.get(actionId);
    if (!action) throw new Error(`No pending action with id ${actionId}. It may have expired, been cancelled or already run.`);
    this.staged.delete(actionId);
    this.audit.record("approved", action.tool, "approved via confirm_action", { actionId });
    const result = await this.executeAudited(action.tool, action.summary, actionId, action.execute);
    const { execute: _omit, ...publicView } = action;
    return { action: publicView, result };
  }

  cancel(actionId: string): boolean {
    const action = this.staged.get(actionId);
    if (!action) return false;
    this.staged.delete(actionId);
    this.audit.record("declined", action.tool, "cancelled via cancel_action", { actionId });
    return true;
  }

  list(): Omit<StagedAction, "execute">[] {
    this.purgeExpired();
    return [...this.staged.values()].map(({ execute: _omit, ...rest }) => rest);
  }

  private purgeExpired() {
    const t = this.now();
    for (const [id, a] of this.staged) {
      if (a.expiresAt <= t) {
        this.staged.delete(id);
        this.audit.record("expired", a.tool, a.summary, { actionId: id });
      }
    }
  }

  private async executeAudited<R>(tool: string, summary: string, actionId: string, execute: () => Promise<R>): Promise<R> {
    try {
      const result = await execute();
      this.audit.record("executed", tool, summary, { actionId, details: result });
      return result;
    } catch (err) {
      this.audit.record("failed", tool, summary, { actionId, details: { error: String(err) } });
      throw err;
    }
  }
}

export function renderApprovalMessage(summary: string, preview: unknown, irreversible: boolean): string {
  const warn = irreversible
    ? "\n\n⚠️ This cannot be undone. A finalized invoice gets a number and can no longer be edited or deleted (GoBD)."
    : "";
  return `Kontor wants to write to Lexware Office:\n\n${summary}\n\n${JSON.stringify(preview, null, 2)}${warn}\n\nApprove?`;
}
