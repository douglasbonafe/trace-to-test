/**
 * End-to-end walkthrough: three production incident traces become redacted
 * pending cases, CI refuses them until a human approves, and the approved
 * suite fails against the buggy release and passes against the fixed one.
 * Writes only to .demo-workspace/ (gitignored), recreated on every run.
 */
import { readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { main, type Io } from "../src/cli.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(root);
const workspace = ".demo-workspace";
rmSync(join(root, workspace), { recursive: true, force: true });

const io: Io = { out: (l) => console.log(`  ${l}`), err: (l) => console.log(`  ${l}`), now: () => new Date() };
let ok = true;

function step(title: string, argv: string[], expectedExit: number): void {
  console.log(`\n$ trace-to-test ${argv.join(" ")}   # ${title}`);
  const code = main(argv, io);
  console.log(`  -> exit ${code}`);
  if (code !== expectedExit) {
    ok = false;
    console.log(`  !! expected exit ${expectedExit}`);
  }
}

const incidents = readdirSync("examples/incidents").sort().map((f) => join("examples/incidents", f));

step("redact each trace and write a PENDING case", ["extract", ...incidents, "--out", workspace], 0);
step("CI gate before review: must refuse", ["check", workspace], 1);
for (const f of readdirSync(workspace).sort()) {
  step("a human reads the case and signs off", ["review", "approve", join(workspace, f), "--reviewer", "demo-reviewer"], 0);
}
step("CI gate after review", ["check", workspace], 0);
step("replay against release 1.4.0 (has the bugs): must fail", ["run", workspace, "--app", "buggy"], 1);
step("replay against the patched release: must pass", ["run", workspace, "--app", "fixed"], 0);

console.log(ok ? "\nDemo finished: every step behaved as expected." : "\nDemo FAILED: see the steps marked !!");
process.exitCode = ok ? 0 : 1;
