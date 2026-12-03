import { createHash } from "node:crypto";

/** Categories of sensitive data the redactor knows how to find. */
export type PiiKind = "SECRET" | "EMAIL" | "CARD" | "PHONE" | "NAME";

export interface PiiFinding {
  kind: PiiKind;
  match: string;
}

/** Luhn checksum, used to tell real card numbers from other long digit runs. */
export function luhnValid(digits: string): boolean {
  if (!/^\d+$/.test(digits)) return false;
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = Number(digits[i]);
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

const SECRET_PATTERNS: RegExp[] = [
  /\bsk_(?:live|test)_[A-Za-z0-9]{16,}\b/g, // Stripe-style secret keys
  /\bsk-[A-Za-z0-9_-]{20,}/g, // OpenAI / Anthropic style keys
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key id
  /\bgh[pousr]_[A-Za-z0-9]{36}\b/g, // GitHub tokens
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, // Slack tokens
  /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/g, // bearer tokens in headers
];

const EMAIL_PATTERN = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

// 13-19 digits, optionally grouped with single spaces or dashes.
const CARD_CANDIDATE = /\b\d(?:[ -]?\d){12,18}\b/g;

// International or North-American style numbers with at least two separators,
// e.g. "+1 415-555-0132", "(415) 555-0132", "+44 20 7946 0958", "+46 8-555-0176".
// Not part of a longer digit run (a reference number is not a phone number).
const PHONE_PATTERN = /(?<!\d[ .-]?)(?:\+\d{1,3}[ .-]?)?(?:\(\d{1,4}\)|\b\d{1,4})[ .-]\d{3,4}[ .-]\d{3,4}\b(?![ .-]?\d)/g;

const PLACEHOLDER = /^<(SECRET|EMAIL|CARD|PHONE|NAME)_\d+>$/;

function digitsOnly(s: string): string {
  return s.replace(/\D/g, "");
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** sha256 of a normalized name token; lets CI find a leaked name without storing it. */
export function hashNameToken(token: string): string {
  return createHash("sha256").update(token.trim().toLowerCase()).digest("hex");
}

/** Splits a full name into the tokens we also redact on their own ("Hi Maria"). */
export function nameTokens(fullName: string): string[] {
  return fullName
    .split(/\s+/)
    .map((t) => t.replace(/[^\p{L}'-]/gu, ""))
    .filter((t) => t.length >= 3);
}

export interface Redactor {
  /** Redacts one string. The same input value always gets the same placeholder. */
  redactText(text: string): string;
  /** Deep-redacts every string inside a JSON-like value (keys are left as-is). */
  redactValue<T>(value: T): T;
  /** Placeholder -> kind for everything replaced so far. */
  placeholders(): Record<string, PiiKind>;
  /** Hashes of every redacted name token, for the leak check in CI. */
  nameHashes(): string[];
}

/**
 * Creates a stateful redactor. Placeholders are numbered per kind in order of
 * first appearance and normalized (an email in different casing, a phone with
 * different punctuation, a card with or without spaces map to one placeholder),
 * so relationships in the trace survive redaction: if the same email shows up
 * in a tool result and in the bot's reply, both become <EMAIL_2>.
 */
export function createRedactor(options: { names?: string[] } = {}): Redactor {
  const byKey = new Map<string, string>();
  const kinds: Record<string, PiiKind> = {};
  const counters: Record<PiiKind, number> = { SECRET: 0, EMAIL: 0, CARD: 0, PHONE: 0, NAME: 0 };
  const hashes = new Set<string>();

  const placeholderFor = (kind: PiiKind, normalized: string): string => {
    const key = `${kind}:${normalized}`;
    let ph = byKey.get(key);
    if (!ph) {
      counters[kind] += 1;
      ph = `<${kind}_${counters[kind]}>`;
      byKey.set(key, ph);
      kinds[ph] = kind;
    }
    return ph;
  };

  // Full names first, then their individual tokens, longest first so that
  // "Maria Souza" is replaced before "Maria". All tokens of one person share
  // the person's placeholder.
  const nameRules: { re: RegExp; ph: string }[] = [];
  const uniqueNames = [...new Set((options.names ?? []).map((n) => n.trim()).filter(Boolean))];
  for (const fullName of uniqueNames) {
    const ph = placeholderFor("NAME", fullName.toLowerCase());
    nameRules.push({ re: new RegExp(`(?<![\\p{L}])${escapeRegExp(fullName)}(?![\\p{L}])`, "giu"), ph });
    for (const token of nameTokens(fullName)) {
      hashes.add(hashNameToken(token));
      nameRules.push({ re: new RegExp(`(?<![\\p{L}])${escapeRegExp(token)}(?![\\p{L}])`, "giu"), ph });
    }
  }
  nameRules.sort((a, b) => b.re.source.length - a.re.source.length);

  const redactText = (text: string): string => {
    let out = text;
    for (const re of SECRET_PATTERNS) {
      out = out.replace(re, (m) => placeholderFor("SECRET", m));
    }
    out = out.replace(EMAIL_PATTERN, (m) => placeholderFor("EMAIL", m.toLowerCase()));
    out = out.replace(CARD_CANDIDATE, (m) => {
      const d = digitsOnly(m);
      return d.length >= 13 && d.length <= 19 && luhnValid(d) ? placeholderFor("CARD", d) : m;
    });
    out = out.replace(PHONE_PATTERN, (m) => {
      const d = digitsOnly(m);
      return d.length >= 9 && d.length <= 15 ? placeholderFor("PHONE", d) : m;
    });
    for (const { re, ph } of nameRules) {
      out = out.replace(re, ph);
    }
    return out;
  };

  const redactValue = <T>(value: T): T => {
    if (typeof value === "string") return redactText(value) as T;
    if (Array.isArray(value)) return value.map((v) => redactValue(v)) as T;
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) out[k] = redactValue(v);
      return out as T;
    }
    return value;
  };

  return {
    redactText,
    redactValue,
    placeholders: () => ({ ...kinds }),
    nameHashes: () => [...hashes].sort(),
  };
}

/**
 * Scans a JSON-like value for anything that still looks sensitive. Used by
 * `approve` and by the CI gate. Names cannot be recognised by pattern, so the
 * caller passes the hashes recorded at extraction time.
 */
export function scanForPii(value: unknown, nameHashList: string[] = []): PiiFinding[] {
  const findings: PiiFinding[] = [];
  const nameHashSet = new Set(nameHashList);

  const scanString = (s: string) => {
    if (PLACEHOLDER.test(s)) return;
    for (const re of SECRET_PATTERNS) {
      for (const m of s.matchAll(re)) findings.push({ kind: "SECRET", match: m[0] });
    }
    for (const m of s.matchAll(EMAIL_PATTERN)) findings.push({ kind: "EMAIL", match: m[0] });
    for (const m of s.matchAll(CARD_CANDIDATE)) {
      const d = digitsOnly(m[0]);
      if (d.length >= 13 && d.length <= 19 && luhnValid(d)) findings.push({ kind: "CARD", match: m[0] });
    }
    for (const m of s.matchAll(PHONE_PATTERN)) {
      const d = digitsOnly(m[0]);
      if (d.length >= 9 && d.length <= 15) findings.push({ kind: "PHONE", match: m[0] });
    }
    if (nameHashSet.size > 0) {
      for (const word of s.match(/\p{L}[\p{L}'-]*/gu) ?? []) {
        if (word.length >= 3 && nameHashSet.has(hashNameToken(word))) findings.push({ kind: "NAME", match: word });
      }
    }
  };

  const walk = (v: unknown) => {
    if (typeof v === "string") scanString(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(value);
  return findings;
}
