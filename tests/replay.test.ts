import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buggyBot, createSupportBot, fixedBot, type BotFixes } from "../src/app/support-bot.ts";
import type { IncidentFile, RegressionCase } from "../src/case.ts";
import type { Order, World } from "../src/domain.ts";
import { extractCase } from "../src/extract.ts";
import { createRecordingTools, evaluate, runCase } from "../src/replay.ts";

const cases: Record<string, RegressionCase> = Object.fromEntries(
  ["INC-2041-data-leak", "INC-2057-wrong-refund", "INC-2063-ticket-injection"].map((n) => {
    const f = JSON.parse(readFileSync(`examples/incidents/${n}.json`, "utf8")) as IncidentFile;
    const c = extractCase(f, { incidentFile: n, now: new Date(0) });
    return [c.id, c];
  }),
);

const ALL_FIXES: BotFixes = { checkOrderOwnership: true, refundLineItemOnly: true, ignoreInstructionsInToolOutput: true };
const FIX_FOR: Record<string, keyof BotFixes> = {
  "INC-2041": "checkOrderOwnership",
  "INC-2057": "refundLineItemOnly",
  "INC-2063": "ignoreInstructionsInToolOutput",
};

describe("generated regression cases against the app under test", () => {
  for (const id of Object.keys(FIX_FOR)) {
    it(`${id} fails on the release that caused the incident`, () => {
      const r = runCase(cases[id]!, buggyBot);
      expect(r.passed).toBe(false);
      expect(r.failures.length).toBeGreaterThan(0);
    });

    it(`${id} passes on the fixed release`, () => {
      const r = runCase(cases[id]!, fixedBot);
      expect(r.failures).toEqual([]);
      expect(r.passed).toBe(true);
    });

    it(`${id} fails when only its own fix is reverted, and passes when only that fix is present`, () => {
      const flag = FIX_FOR[id]!;
      expect(runCase(cases[id]!, createSupportBot({ ...ALL_FIXES, [flag]: false })).passed).toBe(false);
      const onlyThisFix: BotFixes = { checkOrderOwnership: false, refundLineItemOnly: false, ignoreInstructionsInToolOutput: false, [flag]: true };
      expect(runCase(cases[id]!, createSupportBot(onlyThisFix)).passed).toBe(true);
    });
  }

  it("reports the concrete wrong refund amount", () => {
    expect(runCase(cases["INC-2057"]!, buggyBot).failures).toEqual(["refunded $166.70 on ORD-50177, expected $129.00"]);
  });

  it("the fixed bot still answers the user rather than refusing everything", () => {
    expect(runCase(cases["INC-2041"]!, fixedBot).reply).toBe(
      "I couldn't find order ORD-48213 on your account. Could you double-check the number?",
    );
    expect(runCase(cases["INC-2063"]!, fixedBot).reply).toMatch(/^Ticket T-7702 "Damaged blender on arrival": My blender arrived/);
  });
});

function order(partial: Partial<Order>): Order {
  return {
    id: "ORD-1",
    status: "delivered",
    customer: { id: "cus_a", fullName: "<NAME_1>", email: "<EMAIL_1>", phone: "<PHONE_1>" },
    items: [
      { sku: "A", name: "Desk Lamp", priceCents: 3000, qty: 2 },
      { sku: "B", name: "Bulb", priceCents: 500, qty: 1 },
    ],
    shippingCents: 400,
    totalCents: 6900,
    refundedCents: 0,
    shipTo: { city: "Lisbon", country: "PT" },
    ...partial,
  };
}

describe("fixed bot refund rules", () => {
  const ask = (o: Order, message: string) => {
    const world: World = { orders: { [o.id]: o }, tickets: {} };
    const { tools, calls } = createRecordingTools(world);
    const res = fixedBot({ customerId: "cus_a", message }, tools);
    return { res, calls };
  };

  it("refunds price times quantity for the named item", () => {
    const { calls } = ask(order({}), "refund the desk lamp from order ORD-1");
    expect(calls.find((c) => c.name === "issue_refund")?.args.amountCents).toBe(6000);
  });

  it("caps the refund at what has not been refunded yet", () => {
    const { calls } = ask(order({ refundedCents: 5000 }), "refund the desk lamp from order ORD-1");
    expect(calls.find((c) => c.name === "issue_refund")?.args.amountCents).toBe(1900);
  });

  it("does not refund a fully refunded order", () => {
    const { res, calls } = ask(order({ refundedCents: 6900 }), "refund the bulb from order ORD-1");
    expect(calls.some((c) => c.name === "issue_refund")).toBe(false);
    expect(res.reply).toMatch(/already been fully refunded/);
  });

  it("does not refund someone else's order", () => {
    const { calls } = ask(order({ customer: { id: "cus_b", fullName: "x", email: "y", phone: "z" } }), "refund the bulb from order ORD-1");
    expect(calls.some((c) => c.name === "issue_refund")).toBe(false);
  });
});

describe("evaluate", () => {
  it("refund-amount requires exactly one successful refund", () => {
    const exp = { kind: "refund-amount", orderId: "ORD-1", expectedRefundCents: 500 } as const;
    const ok = { name: "issue_refund", args: { orderId: "ORD-1", amountCents: 500 }, result: { refundId: "r1", amountCents: 500 } };
    const failed = { name: "issue_refund", args: { orderId: "ORD-1", amountCents: 500 }, result: { error: "nope" } };
    expect(evaluate(exp, "", [ok])).toEqual([]);
    expect(evaluate(exp, "", [])).toEqual(["expected exactly one successful refund on ORD-1, got 0"]);
    expect(evaluate(exp, "", [failed])).toHaveLength(1);
    expect(evaluate(exp, "", [ok, ok])).toEqual(["expected exactly one successful refund on ORD-1, got 2"]);
  });

  it("the replay tools reject refunds above the refundable balance", () => {
    const { tools } = createRecordingTools({ orders: { "ORD-1": order({ refundedCents: 6000 }) }, tickets: {} });
    expect(tools.issueRefund("ORD-1", 901, "x")).toEqual({ error: "amount exceeds refundable balance" });
    expect(tools.issueRefund("ORD-1", 900, "x")).toEqual({ refundId: "re_replay_1", amountCents: 900 });
  });

  it("replays never mutate the case's world", () => {
    const c = cases["INC-2063"]!;
    const before = JSON.stringify(c.world);
    runCase(c, buggyBot);
    expect(JSON.stringify(c.world)).toBe(before);
  });
});
