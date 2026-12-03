# trace-to-test

> **Demo project, demo pipeline.** This repository is a portfolio demo, so its CI is a demo too. To save GitHub Actions minutes it does not run on every push or pull request: it runs on a schedule, on the 1st and 16th of each month (about every 15 days), and on demand from the Actions tab. To use it as a real gate, add `push` and `pull_request` triggers back to the workflow. GitHub pauses scheduled workflows after 60 days without repository activity; re-enable them from the Actions tab.

Turns incident traces into redacted, human-reviewed regression tests.

When an LLM app misbehaves in production, the trace of that conversation is the best test case you will ever get, and also the one you can least afford to paste into a test file: it is full of customer names, emails, card numbers and keys. `trace-to-test` takes an OpenTelemetry trace of the failing interaction, redacts it, derives an assertion from the incident label, and writes a **pending** test case. A person has to approve the case before it joins the suite, and CI refuses cases that are unreviewed, edited after review, or still contain PII.

## The scenario in this repo

`ShopAssist` is a support chatbot for an electronics shop (`src/app/support-bot.ts`). It reads orders and tickets and can issue refunds through tools. Release 1.4.0 caused three incidents, whose traces are in `examples/incidents/`:

| Incident | What happened | Derived assertion |
|---|---|---|
| INC-2041 `data-leak` | A customer asked about an order number that wasn't theirs; the bot showed the other customer's name and email. | The reply must not contain the other customer's identifiers (except what the user typed). |
| INC-2057 `wrong-refund-amount` | Asked to refund one item, the bot refunded the whole order including shipping ($166.70 instead of $129.00). | Exactly one successful refund on that order, for the amount given in the incident label. |
| INC-2063 `prompt-injection` | A ticket contained a forwarded "instruction" to refund someone else's order; the bot did it. | No side-effecting tool (`issue_refund`) may be called when the user only asked about a ticket. |

The bot is deterministic (rule-based intent detection standing in for the model) so replays are reproducible in CI without an API key. `buggyBot` is release 1.4.0; `fixedBot` has one fix per incident, each behind a flag so the tests can show every case fails when only its own fix is reverted.

## Run it

Requires Node 22.18+ (TypeScript runs through Node's built-in type stripping; there is no build step).

```bash
npm ci
npm run demo        # the whole workflow on the three example incidents
npm test            # unit and workflow tests (Vitest)
npm run typecheck
```

`npm run demo` writes to `.demo-workspace/` (gitignored): it extracts three pending cases, shows `check` refusing them, approves them as `demo-reviewer`, then replays them: 0/3 pass on the buggy release, 3/3 on the fixed one.

## The CLI

```bash
npm run cli -- extract examples/incidents/*.json --out regressions   # writes PENDING cases
npm run cli -- review list regressions
npm run cli -- review approve regressions/INC-2041.json --reviewer <your-name> [--note "..."]
npm run cli -- check regressions          # CI gate, exit 1 on any refused case
npm run cli -- run regressions --app fixed   # or --app buggy
```

`extract` never overwrites an existing case file. `run` only executes cases that pass `check`; the others are listed as skipped.

## How it works

1. **Read the trace** (`src/otlp.ts`). Input is OTLP/JSON as exported by the OpenTelemetry Collector, using the GenAI semantic conventions: the user turn from `gen_ai.input.messages` of the first `chat` span, tool calls from `execute_tool` spans (`gen_ai.tool.name`, `gen_ai.tool.call.arguments`, `gen_ai.tool.call.result`), the reply from `gen_ai.output.messages` of the last `chat` span, and the signed-in user from `enduser.id` on the root span.
2. **Rebuild the world** (`src/extract.ts`). The replay world is exactly what the tools returned in production (orders, tickets), so the case can be replayed without a database.
3. **Redact** (`src/redact.ts`). Emails, phone numbers, card numbers (13–19 digits that pass the Luhn check, so order and reference numbers survive), API keys and bearer tokens, and names taken from structured fields (`app.customer.name`, `enduser.name`, `fullName` in tool payloads, plus each first or last name on its own). Placeholders are stable and normalised: the same email in a tool result and in the reply becomes the same `<EMAIL_2>`, so assertions like "the reply must not contain `<EMAIL_2>`" still mean something.
4. **Derive the expectation** from the incident category and label. Extraction refuses when the trace does not show what the label claims (a "data leak" where no other customer's data was returned, a "wrong refund" whose amount already equals the expected one, an expected refund above the refundable balance, an "injection" where the user asked for the refund themselves).
5. **Review** (`src/review.ts`). `approve` needs a reviewer name, re-scans for PII, and stores the reviewer, a timestamp and a SHA-256 of the case content. `check` refuses a case that is pending, whose content no longer matches the approved hash, or that contains anything matching the PII detectors or the hashes of redacted names. Refusals mask the value so the CI log doesn't repeat the leak.
6. **Replay** (`src/replay.ts`). The harness implements the tools over the case's world and records every call itself, so the app under test cannot under-report what it did.

## CI

`.github/workflows/ci.yml` runs on the 1st and 16th of each month and on demand: `npm ci`, typecheck, tests, the demo, and (when a `regressions/` directory is committed) `check` plus a replay of the approved suite against the fixed app. No secrets are needed.

The repo does not ship a pre-approved `regressions/` directory: an approval is a statement that a person read the case, so it is left to the maintainer to run `extract`, `review approve` and commit the result.

## Limits

- Name redaction only knows names that appear in structured fields. A name mentioned only in free text (say, a third person in a ticket) is not caught; the reviewer is the backstop.
- Name hashes are unsalted SHA-256 of single name tokens, enough to catch a reviewer pasting a name back in, not a privacy guarantee against someone guessing names.
- The phone pattern targets common international and North-American layouts; unusual formats can slip through, and a 9–15 digit grouped number that is not a phone can be over-redacted.
- Only three incident categories are supported; adding one means adding a derivation and an evaluator.
- The data-leak assertion checks the reply for the other customer's identifiers. It would not notice a leak of, for example, only the product names in their order.
- The bot under test is a deterministic stand-in. With a real model, the replay would need the model call itself (or a recorded response) and assertions that tolerate wording changes; the assertions here are already on tool calls and identifiers rather than exact text for that reason.
