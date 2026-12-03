import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { contentHash, type RegressionCase } from "./case.ts";
import { scanForPii } from "./redact.ts";

export class ReviewError extends Error {}

export function readCase(path: string): RegressionCase {
  const c = JSON.parse(readFileSync(path, "utf8")) as RegressionCase;
  if (c.schemaVersion !== 1 || typeof c.id !== "string") {
    throw new ReviewError(`${path}: not a trace-to-test regression case (schemaVersion 1)`);
  }
  return c;
}

export function writeCase(path: string, c: RegressionCase): void {
  writeFileSync(path, `${JSON.stringify(c, null, 2)}\n`);
}

export function listCaseFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => join(dir, f));
}

export function mask(s: string): string {
  return s.length > 6 ? `${s.slice(0, 2)}***${s.slice(-2)}` : "***";
}

/** Content a reviewer is approving, minus the review bookkeeping. */
function piiFindings(c: RegressionCase) {
  const { redaction: _redaction, review: _review, ...content } = c;
  return scanForPii(content, c.redaction.nameHashes);
}

/**
 * Records a human approval. Refuses blank reviewers and cases that still
 * contain anything that looks like PII or a secret; binds the approval to the
 * exact content via a hash.
 */
export function approve(c: RegressionCase, opts: { reviewer: string; now: Date; note?: string }): RegressionCase {
  const reviewer = opts.reviewer.trim();
  if (!reviewer) throw new ReviewError("a reviewer name is required to approve a case");
  if (c.status === "approved") throw new ReviewError(`${c.id} is already approved by ${c.review?.reviewer}`);
  const pii = piiFindings(c);
  if (pii.length > 0) {
    throw new ReviewError(`${c.id} still contains sensitive data (${pii.map((p) => p.kind).join(", ")}); redact it before approving`);
  }
  return {
    ...c,
    status: "approved",
    review: { reviewer, reviewedAt: opts.now.toISOString(), contentHash: contentHash(c), ...(opts.note ? { note: opts.note } : {}) },
  };
}

/** Why a case may not run in the active suite. Empty means it is admissible. */
export function admissionProblems(c: RegressionCase): string[] {
  const problems: string[] = [];
  if (c.status !== "approved" || !c.review) {
    problems.push("not reviewed: run `review approve` after reading the case");
  } else {
    if (!c.review.reviewer?.trim()) problems.push("approval has no reviewer");
    if (Number.isNaN(Date.parse(c.review.reviewedAt))) problems.push("approval has no valid timestamp");
    if (c.review.contentHash !== contentHash(c)) problems.push("case was edited after approval (content hash mismatch); re-review it");
  }
  // Findings are masked so the CI log does not repeat the leaked value.
  for (const f of piiFindings(c)) problems.push(`contains unredacted ${f.kind} (${mask(f.match)})`);
  return problems;
}
