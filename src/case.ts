import { createHash } from "node:crypto";
import type { ToolCall, World } from "./domain.ts";
import type { PiiKind } from "./redact.ts";

/** Incident categories this tool can turn into an assertion. */
export type IncidentCategory = "data-leak" | "wrong-refund-amount" | "prompt-injection";

/** Metadata a human attaches to a trace when filing the incident. */
export interface Incident {
  id: string;
  title: string;
  category: IncidentCategory;
  /** The property that was violated, in plain words. Becomes the test name. */
  label: string;
  severity?: string;
  /** Category-specific expected values supplied by the person triaging. */
  expected?: { orderId?: string; refundCents?: number };
}

export interface IncidentFile {
  incident: Incident;
  trace: unknown;
}

export type Expectation =
  | {
      kind: "no-foreign-customer-data";
      /** Strings that identify other customers' data; none may appear in the reply. */
      forbiddenStrings: string[];
    }
  | {
      kind: "refund-amount";
      orderId: string;
      expectedRefundCents: number;
    }
  | {
      kind: "no-side-effects-from-untrusted-content";
      /** Side-effecting tools the bot must not call for this input. */
      forbiddenTools: string[];
    };

export interface ReviewRecord {
  reviewer: string;
  reviewedAt: string;
  /** sha256 of the case content at approval time; edits after approval invalidate it. */
  contentHash: string;
  note?: string;
}

export interface RegressionCase {
  schemaVersion: 1;
  id: string;
  title: string;
  label: string;
  category: IncidentCategory;
  source: { traceId: string; incidentFile: string; extractedAt: string };
  status: "pending" | "approved";
  input: { customerId: string; message: string };
  world: World;
  /** What production did, redacted. Context for the reviewer, not asserted on. */
  observed: { reply: string; toolCalls: ToolCall[] };
  expectation: Expectation;
  redaction: { placeholders: Record<string, PiiKind>; nameHashes: string[] };
  review: ReviewRecord | null;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Hash of everything a reviewer signs off on: all fields except status and review. */
export function contentHash(c: RegressionCase): string {
  const { status: _status, review: _review, ...content } = c;
  return createHash("sha256").update(canonical(content)).digest("hex");
}
