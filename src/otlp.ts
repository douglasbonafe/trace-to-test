/**
 * Minimal reader for OTLP/JSON trace exports (the format the OpenTelemetry
 * Collector's file exporter and most vendors' "export trace" buttons produce).
 * Only the parts needed to rebuild an LLM interaction are decoded.
 */

export type AttrValue = string | number | boolean | AttrValue[] | null;

export interface Span {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  startTimeUnixNano: bigint;
  attributes: Record<string, AttrValue>;
  statusCode: number;
  statusMessage?: string;
}

interface OtlpAnyValue {
  stringValue?: string;
  intValue?: string | number;
  doubleValue?: number;
  boolValue?: boolean;
  arrayValue?: { values?: OtlpAnyValue[] };
}

interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  startTimeUnixNano: string | number;
  attributes?: { key: string; value: OtlpAnyValue }[];
  status?: { code?: number; message?: string };
}

export interface OtlpTrace {
  resourceSpans: { scopeSpans: { spans: OtlpSpan[] }[] }[];
}

export function decodeAnyValue(v: OtlpAnyValue): AttrValue {
  if (v.stringValue !== undefined) return v.stringValue;
  if (v.intValue !== undefined) return Number(v.intValue);
  if (v.doubleValue !== undefined) return v.doubleValue;
  if (v.boolValue !== undefined) return v.boolValue;
  if (v.arrayValue !== undefined) return (v.arrayValue.values ?? []).map(decodeAnyValue);
  return null;
}

/** Flattens all spans of an OTLP/JSON export and sorts them by start time. */
export function readSpans(trace: OtlpTrace): Span[] {
  if (!trace || !Array.isArray(trace.resourceSpans)) {
    throw new Error("not an OTLP/JSON trace: missing resourceSpans[]");
  }
  const spans: Span[] = [];
  for (const rs of trace.resourceSpans) {
    for (const ss of rs.scopeSpans ?? []) {
      for (const s of ss.spans ?? []) {
        const attributes: Record<string, AttrValue> = {};
        for (const a of s.attributes ?? []) attributes[a.key] = decodeAnyValue(a.value);
        spans.push({
          traceId: s.traceId,
          spanId: s.spanId,
          parentSpanId: s.parentSpanId || undefined,
          name: s.name,
          startTimeUnixNano: BigInt(s.startTimeUnixNano),
          attributes,
          statusCode: s.status?.code ?? 0,
          statusMessage: s.status?.message,
        });
      }
    }
  }
  const traceIds = new Set(spans.map((s) => s.traceId));
  if (traceIds.size !== 1) {
    throw new Error(`expected exactly one trace in the export, found ${traceIds.size}`);
  }
  return spans.sort((a, b) => (a.startTimeUnixNano < b.startTimeUnixNano ? -1 : a.startTimeUnixNano > b.startTimeUnixNano ? 1 : 0));
}

/** Parses a JSON-encoded attribute (e.g. gen_ai.tool.call.result). */
export function jsonAttr(span: Span, key: string): unknown {
  const raw = span.attributes[key];
  if (typeof raw !== "string") return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`span ${span.spanId} (${span.name}): attribute ${key} is not valid JSON`);
  }
}

interface GenAiMessage {
  role: string;
  parts?: { type: string; content?: string }[];
  content?: string;
}

/**
 * Text of a GenAI semantic-convention message. Supports the current
 * `parts: [{type:"text", content}]` shape and the older plain `content` string.
 */
export function messageText(m: GenAiMessage): string {
  if (typeof m.content === "string") return m.content;
  return (m.parts ?? [])
    .filter((p) => p.type === "text" && typeof p.content === "string")
    .map((p) => p.content)
    .join("\n");
}

export function messagesAttr(span: Span, key: string): GenAiMessage[] {
  const v = jsonAttr(span, key);
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new Error(`span ${span.spanId}: ${key} must be a JSON array of messages`);
  return v as GenAiMessage[];
}
