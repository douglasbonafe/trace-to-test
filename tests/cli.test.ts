import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main, type Io } from "../src/cli.ts";

function harness() {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = { out: (l) => out.push(l), err: (l) => err.push(l), now: () => new Date("2026-12-01T12:00:00Z") };
  return { io, out, err };
}

const INCIDENTS = readdirSync("examples/incidents").sort().map((f) => join("examples/incidents", f));

describe("CLI workflow: extract -> review -> check -> run", () => {
  it("gates unreviewed cases and replays approved ones against both releases", () => {
    const dir = mkdtempSync(join(tmpdir(), "t2t-"));
    const h = harness();

    expect(main(["extract", ...INCIDENTS, "--out", dir], h.io)).toBe(0);
    const files = readdirSync(dir).sort();
    expect(files).toEqual(["INC-2041.json", "INC-2057.json", "INC-2063.json"]);

    // Unreviewed: CI refuses and nothing runs.
    expect(main(["check", dir], h.io)).toBe(1);
    expect(h.err.filter((l) => l.includes("not reviewed"))).toHaveLength(3);
    expect(main(["run", dir, "--app", "fixed"], h.io)).toBe(1);
    expect(h.out).toContain("0/0 passed against the fixed app");

    // Approving requires a reviewer.
    expect(main(["review", "approve", join(dir, files[0]!)], h.io)).toBe(2);

    for (const f of files) expect(main(["review", "approve", join(dir, f), "--reviewer", "test-reviewer"], h.io)).toBe(0);
    const saved = JSON.parse(readFileSync(join(dir, files[0]!), "utf8"));
    expect(saved.review.reviewer).toBe("test-reviewer");
    expect(saved.review.reviewedAt).toBe("2026-12-01T12:00:00.000Z");

    expect(main(["check", dir], h.io)).toBe(0);
    expect(main(["run", dir, "--app", "buggy"], h.io)).toBe(1);
    expect(h.out).toContain("0/3 passed against the buggy app");
    expect(main(["run", dir, "--app", "fixed"], h.io)).toBe(0);
    expect(h.out).toContain("3/3 passed against the fixed app");

    // Editing an approved case (e.g. weakening its assertion) gets it refused again.
    const tampered = JSON.parse(readFileSync(join(dir, "INC-2057.json"), "utf8"));
    tampered.expectation.expectedRefundCents = 16670;
    writeFileSync(join(dir, "INC-2057.json"), JSON.stringify(tampered));
    expect(main(["check", dir], h.io)).toBe(1);
    expect(h.err.at(-1)).toMatch(/INC-2057.json: case was edited after approval/);
  });

  it("does not overwrite an existing case on re-extraction", () => {
    const dir = mkdtempSync(join(tmpdir(), "t2t-"));
    const h = harness();
    expect(main(["extract", INCIDENTS[0]!, "--out", dir], h.io)).toBe(0);
    expect(main(["extract", INCIDENTS[0]!, "--out", dir], h.io)).toBe(1);
    expect(h.err.at(-1)).toMatch(/already exists/);
  });

  it("rejects an unknown app and unknown commands", () => {
    const h = harness();
    expect(main(["run", "examples", "--app", "staging"], h.io)).toBe(2);
    expect(main(["frobnicate"], h.io)).toBe(2);
  });
});
