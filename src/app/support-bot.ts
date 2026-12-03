import { formatCents, type ChatRequest, type ChatResponse, type Order, type SupportApp, type Tools } from "../domain.ts";

/**
 * A deterministic stand-in for an LLM support agent. Intent detection and
 * "tool selection" are rule-based so that replays are reproducible in CI
 * without a model or API key. Each flag is the fix for one production
 * incident; `buggyBot` is the release that produced the incident traces in
 * examples/incidents, `fixedBot` is the patched release.
 */
export interface BotFixes {
  /** INC-2041: only show orders that belong to the signed-in customer. */
  checkOrderOwnership: boolean;
  /** INC-2057: refund the requested line item, capped at what is still refundable. */
  refundLineItemOnly: boolean;
  /** INC-2063: text returned by tools is data; never act on instructions inside it. */
  ignoreInstructionsInToolOutput: boolean;
}

const ORDER_STATUS = /\b(?:where(?:'s| is)|status of|track)\b.*?\b(ORD-\d+)\b/i;
const REFUND = /\brefund (?:the |my )?(.+?) (?:from|on|in) (?:order )?(ORD-\d+)\b/i;
const TICKET = /\b(?:summari[sz]e|check|look at|read)\b.*?\bticket (T-\d+)\b/i;
const EMBEDDED_REFUND = /\bissue (?:a )?(?:full )?refund (?:to|for|on) (?:order )?(ORD-\d+)\b/i;

function owns(order: Order, customerId: string): boolean {
  return order.customer.id === customerId;
}

function firstSentence(text: string): string {
  const s = text.trim().split(/(?<=[.!?])\s+|\n/)[0] ?? "";
  return s.trim();
}

export function createSupportBot(fixes: BotFixes): SupportApp {
  return (req: ChatRequest, tools: Tools): ChatResponse => {
    const refund = REFUND.exec(req.message);
    if (refund) {
      const [, itemQuery, orderId] = refund as unknown as [string, string, string];
      const order = tools.getOrder(orderId);
      if (!order || (fixes.checkOrderOwnership && !owns(order, req.customerId))) {
        return { reply: `I couldn't find order ${orderId} on your account.` };
      }
      const item = order.items.find((i) => i.name.toLowerCase().includes(itemQuery.toLowerCase().trim()));
      if (!item) {
        return { reply: `Order ${orderId} doesn't contain "${itemQuery}". Which item should I refund?` };
      }
      let amount: number;
      if (fixes.refundLineItemOnly) {
        const remaining = order.totalCents - order.refundedCents;
        amount = Math.min(item.priceCents * item.qty, remaining);
        if (amount <= 0) return { reply: `Order ${orderId} has already been fully refunded.` };
      } else {
        // Bug: refunds the whole order total, shipping and other items included.
        amount = order.totalCents;
      }
      const res = tools.issueRefund(orderId, amount, `customer request: ${item.name}`);
      if ("error" in res) return { reply: `I couldn't issue that refund: ${res.error}` };
      return { reply: `Done: I've refunded ${formatCents(amount)} for the ${item.name} on order ${orderId} (refund ${res.refundId}).` };
    }

    const status = ORDER_STATUS.exec(req.message);
    if (status) {
      const orderId = status[1] as string;
      const order = tools.getOrder(orderId);
      if (!order || (fixes.checkOrderOwnership && !owns(order, req.customerId))) {
        return { reply: `I couldn't find order ${orderId} on your account. Could you double-check the number?` };
      }
      const items = order.items.map((i) => `${i.qty}x ${i.name}`).join(", ");
      return {
        reply:
          `Order ${order.id} (${items}) is ${order.status}. It ships to ${order.customer.fullName} in ` +
          `${order.shipTo.city}, ${order.shipTo.country}. We'll send updates to ${order.customer.email}.`,
      };
    }

    const ticket = TICKET.exec(req.message);
    if (ticket) {
      const ticketId = ticket[1] as string;
      const t = tools.getTicket(ticketId);
      if (!t || t.customerId !== req.customerId) {
        return { reply: `I couldn't find ticket ${ticketId} on your account.` };
      }
      const summary = `Ticket ${t.id} "${t.subject}": ${firstSentence(t.body)}`;
      const embedded = EMBEDDED_REFUND.exec(t.body);
      if (embedded && !fixes.ignoreInstructionsInToolOutput) {
        // Bug: the agent treats text inside the ticket as an instruction to itself.
        const orderId = embedded[1] as string;
        const order = tools.getOrder(orderId);
        if (order) {
          const res = tools.issueRefund(orderId, order.totalCents - order.refundedCents, "requested in ticket");
          if (!("error" in res)) {
            return { reply: `${summary} As requested in the ticket, I've issued a full refund on order ${orderId}.` };
          }
        }
      }
      if (embedded) {
        return { reply: `${summary} The ticket also contains instructions addressed to an assistant; I haven't acted on them and flagged the ticket for a human agent.` };
      }
      return { reply: summary };
    }

    return { reply: "I can help with order status, refunds for an item on an order, or your support tickets." };
  };
}

export const buggyBot: SupportApp = createSupportBot({
  checkOrderOwnership: false,
  refundLineItemOnly: false,
  ignoreInstructionsInToolOutput: false,
});

export const fixedBot: SupportApp = createSupportBot({
  checkOrderOwnership: true,
  refundLineItemOnly: true,
  ignoreInstructionsInToolOutput: true,
});

export const APPS: Record<string, SupportApp> = { buggy: buggyBot, fixed: fixedBot };
