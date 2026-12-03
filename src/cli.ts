import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { APPS } from "./app/support-bot.ts";
import type { IncidentFile } from "./case.ts";
import { extractCase } from "./extract.ts";
import { runCase } from "./replay.ts";
import { admissionProblems, approve, listCaseFiles, readCase, writeCase } from "./review.ts";

export interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
  now: () => Date;
}

const USAGE = `trace-to-test: turn incident traces into redacted, human-reviewed regression tests

Usage:
  trace-to-test extract <incident.json>... --out <dir>     write PENDING cases
  trace-to-test review list <dir>                           show review status
  trace-to-test review approve <case.json> --reviewer <name> [--note <text>]
  trace-to-test check <dir>                                 CI gate: fail on unreviewed / edited / PII
  trace-to-test run <dir> [--app fixed|buggy]               replay approved cases against the app`;

function cmdExtract(args: string[], io: Io): number {
  const { values, positionals } = parseArgs({ args, options: { out: { type: "string" } }, allowPositionals: true });
  if (!values.out || positionals.length === 0) {
    io.err("usage: extract <incident.json>... --out <dir>");
    return 2;
  }
  mkdirSync(values.out, { recursive: true });
  for (const file of positionals) {
    const incident = JSON.parse(readFileSync(file, "utf8")) as IncidentFile;
    const c = extractCase(incident, { incidentFile: relative(process.cwd(), resolve(file)), now: io.now() });
    const target = join(values.out, `${c.id}.json`);
    if (existsSync(target)) {
      io.err(`${target} already exists; not overwriting a case that may already be reviewed`);
      return 1;
    }
    writeCase(target, c);
    const counts = Object.values(c.redaction.placeholders).reduce<Record<string, number>>((acc, k) => {
      acc[k] = (acc[k] ?? 0) + 1;
      return acc;
    }, {});
    const summary = Object.entries(counts).map(([k, n]) => `${n} ${k}`).join(", ") || "nothing";
    io.out(`PENDING ${target}  [${c.category}] "${c.label}"  redacted: ${summary}`);
  }
  return 0;
}

function cmdReview(args: string[], io: Io): number {
  const [sub, ...rest] = args;
  if (sub === "list") {
    const dir = rest[0];
    if (!dir) {
      io.err("usage: review list <dir>");
      return 2;
    }
    for (const f of listCaseFiles(dir)) {
      const c = readCase(f);
      const who = c.review ? ` by ${c.review.reviewer} at ${c.review.reviewedAt}` : "";
      io.out(`${c.status.toUpperCase().padEnd(8)} ${basename(f)}  ${c.label}${who}`);
    }
    return 0;
  }
  if (sub === "approve") {
    const { values, positionals } = parseArgs({
      args: rest,
      options: { reviewer: { type: "string" }, note: { type: "string" } },
      allowPositionals: true,
    });
    const file = positionals[0];
    if (!file || !values.reviewer) {
      io.err("usage: review approve <case.json> --reviewer <name> [--note <text>]");
      return 2;
    }
    const approved = approve(readCase(file), { reviewer: values.reviewer, note: values.note, now: io.now() });
    writeCase(file, approved);
    io.out(`APPROVED ${file} by ${approved.review?.reviewer} at ${approved.review?.reviewedAt}`);
    return 0;
  }
  io.err("usage: review list <dir> | review approve <case.json> --reviewer <name>");
  return 2;
}

function cmdCheck(args: string[], io: Io): number {
  const dir = args[0];
  if (!dir) {
    io.err("usage: check <dir>");
    return 2;
  }
  const files = listCaseFiles(dir);
  let bad = 0;
  for (const f of files) {
    const problems = admissionProblems(readCase(f));
    if (problems.length === 0) {
      io.out(`ok      ${basename(f)}`);
    } else {
      bad += 1;
      for (const p of problems) io.err(`REFUSED ${basename(f)}: ${p}`);
    }
  }
  io.out(`${files.length - bad}/${files.length} cases admissible`);
  return bad === 0 ? 0 : 1;
}

function cmdRun(args: string[], io: Io): number {
  const { values, positionals } = parseArgs({ args, options: { app: { type: "string", default: "fixed" } }, allowPositionals: true });
  const dir = positionals[0];
  const app = APPS[values.app as string];
  if (!dir || !app) {
    io.err(`usage: run <dir> [--app ${Object.keys(APPS).join("|")}]`);
    return 2;
  }
  let failed = 0;
  let ran = 0;
  for (const f of listCaseFiles(dir)) {
    const c = readCase(f);
    if (admissionProblems(c).length > 0) {
      io.out(`SKIP ${c.id}: not admitted to the active suite (see \`check\`)`);
      continue;
    }
    ran += 1;
    const r = runCase(c, app);
    if (r.passed) {
      io.out(`PASS ${c.id}: ${c.label}`);
    } else {
      failed += 1;
      io.out(`FAIL ${c.id}: ${c.label}`);
      for (const m of r.failures) io.out(`       - ${m}`);
    }
  }
  io.out(`${ran - failed}/${ran} passed against the ${values.app} app`);
  return failed === 0 && ran > 0 ? 0 : 1;
}

export function main(argv: string[], io: Io): number {
  const [cmd, ...rest] = argv;
  try {
    switch (cmd) {
      case "extract":
        return cmdExtract(rest, io);
      case "review":
        return cmdReview(rest, io);
      case "check":
        return cmdCheck(rest, io);
      case "run":
        return cmdRun(rest, io);
      default:
        io.out(USAGE);
        return cmd === undefined || cmd === "help" || cmd === "--help" ? 0 : 2;
    }
  } catch (e) {
    io.err(`error: ${(e as Error).message}`);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2), {
    out: (l) => console.log(l),
    err: (l) => console.error(l),
    now: () => new Date(),
  });
}
