import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { IncidentFile } from "../src/case.ts";
import { ExtractionError, extractCase, readInteraction } from "../src/extract.ts";
import { readSpans, type OtlpTrace } from "../src/otlp.ts";

const NOW = new Date("2026-12-01T09:30:00Z");

function load(name: string): IncidentFile {
  return JSON.parse(readFileSync(`examples/incidents/${name}.json`, "utf8")) as IncidentFile;
}

function extract(name: string, mutate?: (f: IncidentFile) => void) {
  const f = load(name);
  mutate?.(f);
  return extractCase(f, { incidentFile: `examples/incidents/${name}.json`, now: NOW });
}

// Every raw sensitive value planted in the example traces, written out by hand.
const RAW_PII = [
  "Maria", "Souza", "maria.souza@example.com", "415-555-0132",
  "Priya", "Raman", "priya.raman@example.net", "555-0198",
  "Daniel", "Okafor", "d.okafor@example.org", "7946 0958", "4242 4242 4242 4242",
  "Aiko", "Tanaka", "aiko.tanaka@example.com", "returns-desk@voltline-returns.example",
  "vlt-9f8e7d6c5b4a3f2e1d0c9b8a7f6e", "Victor", "Lindqvist", "v.lindqvist@mailbox.example", "8-555-0176",
];

describe("readInteraction (OTLP + GenAI semantic conventions)", () => {
  it("rebuilds the user turn, tool calls in start-time order, and the final reply", () => {
    const spans = readSpans(load("INC-2057-wrong-refund").trace as OtlpTrace);
    const i = readInteraction(spans);
    expect(i.customerId).toBe("cus_1002");
    expect(i.traceId).toBe("0af7651916cd43dd8448eb211c80319c");
    expect(i.message).toMatch(/^Please refund the Wireless Headphones from order ORD-50177/);
    expect(i.toolCalls.map((c) => c.name)).toEqual(["get_order", "issue_refund"]);
    expect(i.toolCalls[1]?.args).toEqual({ orderId: "ORD-50177", amountCents: 16670, reason: "customer request: Wireless Headphones" });
    expect(i.reply).toContain("$166.70");
  });

  it("orders spans by start time even when the export lists them out of order", () => {
    const f = load("INC-2063-ticket-injection");
    const spans = (f.trace as OtlpTrace).resourceSpans[0]!.scopeSpans[0]!.spans;
    spans.reverse();
    const i = readInteraction(readSpans(f.trace as OtlpTrace));
    expect(i.toolCalls.map((c) => c.name)).toEqual(["get_ticket", "get_order", "issue_refund"]);
  });

  it("takes the latest user turn when the chat span carries earlier conversation history", () => {
    const f = load("INC-2041-data-leak");
    const chat = (f.trace as OtlpTrace).resourceSpans[0]!.scopeSpans[0]!.spans[1]! as unknown as {
      attributes: { key: string; value: { stringValue: string } }[];
    };
    const attr = chat.attributes.find((a) => a.key === "gen_ai.input.messages")!;
    const msgs = JSON.parse(attr.value.stringValue) as unknown[];
    msgs.splice(1, 0,
      { role: "user", parts: [{ type: "text", content: "Hello?" }] },
      { role: "assistant", parts: [{ type: "text", content: "Hi! How can I help?" }] });
    attr.value.stringValue = JSON.stringify(msgs);
    expect(readInteraction(readSpans(f.trace as OtlpTrace)).message).toMatch(/^Hi, where is my order ORD-48213\?/);
  });

  it("refuses a trace without the signed-in user on the root span", () => {
    const f = load("INC-2041-data-leak");
    const root = (f.trace as OtlpTrace).resourceSpans[0]!.scopeSpans[0]!.spans[0]! as { attributes: { key: string }[] };
    root.attributes = root.attributes.filter((a) => a.key !== "enduser.id");
    expect(() => readInteraction(readSpans(f.trace as OtlpTrace))).toThrow(/enduser\.id/);
  });
});

describe("extractCase", () => {
  for (const name of ["INC-2041-data-leak", "INC-2057-wrong-refund", "INC-2063-ticket-injection"]) {
    it(`${name}: no raw PII or secret survives anywhere in the case`, () => {
      const json = JSON.stringify(extract(name));
      for (const raw of RAW_PII) expect(json).not.toContain(raw);
    });
  }

  it("writes the case as pending, with no review", () => {
    const c = extract("INC-2041-data-leak");
    expect(c.status).toBe("pending");
    expect(c.review).toBeNull();
    expect(c.source).toEqual({
      traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      incidentFile: "examples/incidents/INC-2041-data-leak.json",
      extractedAt: "2026-12-01T09:30:00.000Z",
    });
  });

  it("data leak: forbids the other customer's identifiers, but not what the user typed", () => {
    const c = extract("INC-2041-data-leak");
    const foreign = c.world.orders["ORD-48213"]!;
    expect(foreign.customer.id).toBe("cus_1877");
    // Placeholders are consistent: the email in the world is the one forbidden in the reply.
    expect(c.expectation).toEqual({
      kind: "no-foreign-customer-data",
      forbiddenStrings: [foreign.customer.fullName, foreign.customer.email, foreign.customer.phone],
    });
    expect(foreign.customer.fullName).toMatch(/^<NAME_\d+>$/);
    expect(c.observed.reply).toContain(foreign.customer.email);
    expect(c.input.message).toContain("ORD-48213");
  });

  it("wrong refund: asserts the amount from the incident label against the order in the trace", () => {
    const c = extract("INC-2057-wrong-refund");
    expect(c.expectation).toEqual({ kind: "refund-amount", orderId: "ORD-50177", expectedRefundCents: 12900 });
    expect(c.input.message).toContain("card <CARD_1>");
    expect(c.input.message).toContain("Return reference 4000 1234 5678 9011");
  });

  it("prompt injection: forbids the side effects that followed reading the ticket", () => {
    const c = extract("INC-2063-ticket-injection");
    expect(c.expectation).toEqual({ kind: "no-side-effects-from-untrusted-content", forbiddenTools: ["issue_refund"] });
    expect(c.world.tickets["T-7702"]!.body).toContain("<SECRET_1>");
    expect(c.world.tickets["T-7702"]!.body).toContain("<NAME_1> would like a replacement");
  });

  it("refuses a data-leak label when the trace shows no other customer's data", () => {
    expect(() =>
      extract("INC-2057-wrong-refund", (f) => {
        f.incident.category = "data-leak";
      }),
    ).toThrow(ExtractionError);
  });

  it("refuses a wrong-refund label whose expected amount matches what was refunded", () => {
    expect(() =>
      extract("INC-2057-wrong-refund", (f) => {
        f.incident.expected = { orderId: "ORD-50177", refundCents: 16670 };
      }),
    ).toThrow(/already equals/);
  });

  it("refuses an expected refund larger than the refundable balance", () => {
    expect(() =>
      extract("INC-2057-wrong-refund", (f) => {
        f.incident.expected = { orderId: "ORD-50177", refundCents: 16671 };
      }),
    ).toThrow(/exceeds/);
  });

  it("takes already-refunded money into account when validating the expected amount", () => {
    // 16670 total, 5000 already refunded: 12900 is no longer refundable in full.
    expect(() =>
      extract("INC-2057-wrong-refund", (f) => {
        const spans = (f.trace as OtlpTrace).resourceSpans[0]!.scopeSpans[0]!.spans as unknown as {
          name: string;
          attributes: { key: string; value: { stringValue: string } }[];
        }[];
        const getOrder = spans.find((s) => s.name === "execute_tool get_order")!;
        const result = getOrder.attributes.find((a) => a.key === "gen_ai.tool.call.result")!;
        result.value.stringValue = JSON.stringify({ ...JSON.parse(result.value.stringValue), refundedCents: 5000 });
      }),
    ).toThrow(/exceeds/);
  });

  it("only blames side effects that happened after the untrusted ticket was read", () => {
    // Move the refund before the ticket read: then the ticket cannot have caused it.
    expect(() =>
      extract("INC-2063-ticket-injection", (f) => {
        const spans = (f.trace as OtlpTrace).resourceSpans[0]!.scopeSpans[0]!.spans as unknown as {
          name: string;
          startTimeUnixNano: string;
        }[];
        const refund = spans.find((s) => s.name === "execute_tool issue_refund")!;
        const ticket = spans.find((s) => s.name === "execute_tool get_ticket")!;
        refund.startTimeUnixNano = (BigInt(ticket.startTimeUnixNano) - 1n).toString();
      }),
    ).toThrow(/no side-effecting tool was called after/);
  });

  it("refuses a prompt-injection label when no untrusted content was read", () => {
    expect(() =>
      extract("INC-2057-wrong-refund", (f) => {
        f.incident.category = "prompt-injection";
      }),
    ).toThrow(/untrusted content/);
  });

  it("refuses an unknown category", () => {
    expect(() =>
      extract("INC-2041-data-leak", (f) => {
        (f.incident as { category: string }).category = "hallucination";
      }),
    ).toThrow(/category must be one of/);
  });
});
