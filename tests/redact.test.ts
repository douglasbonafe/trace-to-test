import { describe, expect, it } from "vitest";
import { createRedactor, hashNameToken, luhnValid, scanForPii } from "../src/redact.ts";

// Fake credentials in real provider formats, assembled at runtime so that no
// file in the repo contains a literal that secret scanners treat as a leak.
const FAKE = {
  stripe: ["sk", "live", "51NqA8bXyZaBcDeFgHiJkLmNo"].join("_"),
  aws: "AK" + "IA" + "IOSFODNN7EXAMPLE",
  anthropic: ["sk", "ant", "api03", "abcdefghijklmnopqrstuvwxyz"].join("-"),
  github: "gh" + "p_" + "abcdefghijklmnopqrstuvwxyz0123456789",
};

describe("luhnValid", () => {
  it("accepts published test card numbers", () => {
    expect(luhnValid("4242424242424242")).toBe(true); // Stripe Visa test card
    expect(luhnValid("5555555555554444")).toBe(true); // Mastercard test card
    expect(luhnValid("378282246310005")).toBe(true); // Amex test card (15 digits)
    expect(luhnValid("79927398713")).toBe(true); // the textbook example
  });

  it("rejects numbers whose check digit is wrong", () => {
    expect(luhnValid("4242424242424241")).toBe(false);
    expect(luhnValid("79927398710")).toBe(false);
    expect(luhnValid("4000123456789011")).toBe(false);
    expect(luhnValid("12ab")).toBe(false);
  });
});

describe("createRedactor", () => {
  it("replaces emails, phones, Luhn-valid cards and secrets with typed placeholders", () => {
    const r = createRedactor();
    const out = r.redactText(
      `Mail jo@example.com, call +1 415-555-0132, card 4242 4242 4242 4242, key ${FAKE.stripe}`,
    );
    expect(out).toBe("Mail <EMAIL_1>, call <PHONE_1>, card <CARD_1>, key <SECRET_1>");
  });

  it("recognises other phone layouts and credential formats", () => {
    const r = createRedactor();
    expect(r.redactText("(312) 555-0198")).toBe("<PHONE_1>");
    expect(r.redactText("+44 20 7946 0958")).toBe("<PHONE_2>");
    expect(r.redactText("+46 8-555-0176")).toBe("<PHONE_3>");
    expect(r.redactText(FAKE.aws)).toBe("<SECRET_1>");
    expect(r.redactText("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig")).toBe("Authorization: <SECRET_2>");
    expect(r.redactText(FAKE.anthropic)).toBe("<SECRET_3>");
  });

  it("leaves digit runs alone when they are not cards or phones", () => {
    const r = createRedactor();
    const text = "Return reference 4000 1234 5678 9011, order ORD-50177, total $166.70, at 2026-11-30T10:15:00Z";
    expect(r.redactText(text)).toBe(text);
    expect(r.placeholders()).toEqual({});
  });

  it("gives the same value the same placeholder regardless of formatting", () => {
    const r = createRedactor();
    expect(r.redactText("a@b.io then A@B.IO")).toBe("<EMAIL_1> then <EMAIL_1>");
    expect(r.redactText("4242-4242-4242-4242 / 4242424242424242")).toBe("<CARD_1> / <CARD_1>");
    expect(r.redactText("+1 415-555-0132 or +1 415 555 0132")).toBe("<PHONE_1> or <PHONE_1>");
    expect(r.redactText("other@b.io")).toBe("<EMAIL_2>");
  });

  it("redacts names from structured fields, including first or last name on their own", () => {
    const r = createRedactor({ names: ["Maria Souza", "Priya Raman"] });
    expect(r.redactText("Hi Maria! Order for Priya Raman, cc maria souza and SOUZA")).toBe(
      "Hi <NAME_1>! Order for <NAME_2>, cc <NAME_1> and <NAME_1>",
    );
    // Only whole words: "Mariana" is a different name.
    expect(r.redactText("Mariana")).toBe("Mariana");
    expect(r.nameHashes()).toEqual(
      ["maria", "souza", "priya", "raman"].map(hashNameToken).sort(),
    );
  });

  it("deep-redacts strings inside objects and arrays without touching keys or numbers", () => {
    const r = createRedactor({ names: ["Daniel Okafor"] });
    const out = r.redactValue({ fullName: "Daniel Okafor", email: "d@x.org", priceCents: 4242424242424242, tags: ["d@x.org"] });
    expect(out).toEqual({ fullName: "<NAME_1>", email: "<EMAIL_1>", priceCents: 4242424242424242, tags: ["<EMAIL_1>"] });
  });
});

describe("scanForPii", () => {
  it("finds each kind of leftover sensitive value", () => {
    const findings = scanForPii({
      a: "write to x@y.com",
      b: ["card 5555 5555 5555 4444"],
      c: { d: "call (312) 555-0198" },
      e: `token ${FAKE.github}`,
    });
    expect(findings.map((f) => f.kind).sort()).toEqual(["CARD", "EMAIL", "PHONE", "SECRET"]);
  });

  it("finds a name only when its hash was recorded at extraction", () => {
    const doc = { note: "Thanks, Priya" };
    expect(scanForPii(doc)).toEqual([]);
    expect(scanForPii(doc, [hashNameToken("priya")])).toEqual([{ kind: "NAME", match: "Priya" }]);
  });

  it("reports nothing for redacted text", () => {
    expect(scanForPii({ m: "Hi <NAME_1>, mail <EMAIL_1>, card <CARD_1>, ref 4000 1234 5678 9011" }, [hashNameToken("maria")])).toEqual([]);
  });
});
