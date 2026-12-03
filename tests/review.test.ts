import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { contentHash, type IncidentFile, type RegressionCase } from "../src/case.ts";
import { extractCase } from "../src/extract.ts";
import { admissionProblems, approve, ReviewError } from "../src/review.ts";

const T0 = new Date("2026-12-01T10:00:00Z");

function pending(): RegressionCase {
  const f = JSON.parse(readFileSync("examples/incidents/INC-2041-data-leak.json", "utf8")) as IncidentFile;
  return extractCase(f, { incidentFile: "x", now: T0 });
}

describe("approve", () => {
  it("records reviewer, timestamp and a hash of the approved content", () => {
    const c = pending();
    const a = approve(c, { reviewer: "  test-reviewer ", now: new Date("2026-12-02T08:00:00Z"), note: "checked" });
    expect(a.status).toBe("approved");
    expect(a.review).toEqual({ reviewer: "test-reviewer", reviewedAt: "2026-12-02T08:00:00.000Z", contentHash: contentHash(c), note: "checked" });
    expect(c.status).toBe("pending"); // input not mutated
  });

  it("refuses a blank reviewer", () => {
    expect(() => approve(pending(), { reviewer: "   ", now: T0 })).toThrow(ReviewError);
  });

  it("refuses to approve a case that still contains PII", () => {
    const c = pending();
    c.input.message += " my other email is someone@example.com";
    expect(() => approve(c, { reviewer: "r", now: T0 })).toThrow(/EMAIL/);
  });

  it("refuses a case where a reviewer typed a redacted name back in", () => {
    const c = pending();
    c.observed.reply = c.observed.reply.replace(c.world.orders["ORD-48213"]!.customer.fullName, "Priya");
    expect(() => approve(c, { reviewer: "r", now: T0 })).toThrow(/NAME/);
  });

  it("refuses to approve twice", () => {
    const a = approve(pending(), { reviewer: "r", now: T0 });
    expect(() => approve(a, { reviewer: "r2", now: T0 })).toThrow(/already approved/);
  });
});

describe("admissionProblems (the CI gate)", () => {
  it("refuses a pending case", () => {
    expect(admissionProblems(pending())).toEqual(["not reviewed: run `review approve` after reading the case"]);
  });

  it("admits an approved, clean case", () => {
    expect(admissionProblems(approve(pending(), { reviewer: "r", now: T0 }))).toEqual([]);
  });

  it("refuses a case whose content changed after approval", () => {
    const a = approve(pending(), { reviewer: "r", now: T0 });
    a.expectation = { kind: "no-foreign-customer-data", forbiddenStrings: [] };
    expect(admissionProblems(a)).toEqual([
      "case was edited after approval (content hash mismatch); re-review it",
    ]);
  });

  it("refuses a case still marked pending even if it carries a review record", () => {
    const a = approve(pending(), { reviewer: "r", now: T0 });
    expect(admissionProblems({ ...a, status: "pending" })).toEqual(["not reviewed: run `review approve` after reading the case"]);
  });

  it("refuses a hand-written approval with no reviewer", () => {
    const c = pending();
    const forged: RegressionCase = { ...c, status: "approved", review: { reviewer: "", reviewedAt: "2026-12-01T00:00:00Z", contentHash: contentHash(c) } };
    expect(admissionProblems(forged)).toEqual(["approval has no reviewer"]);
  });

  it("refuses an approved case that contains PII, without echoing the value", () => {
    const a = approve(pending(), { reviewer: "r", now: T0 });
    a.world.orders["ORD-48213"]!.customer.phone = "+1 312-555-0198";
    a.review!.contentHash = contentHash(a); // even with a matching hash
    const problems = admissionProblems(a);
    expect(problems).toEqual(["contains unredacted PHONE (+1***98)"]);
  });
});
