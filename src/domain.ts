/**
 * Domain of the app under test: an order-support chatbot for an online
 * electronics shop. The same record shapes appear in the production traces
 * (as tool results) and in the replay world of a regression case.
 */

export interface Contact {
  id: string;
  fullName: string;
  email: string;
  phone: string;
}

export interface LineItem {
  sku: string;
  name: string;
  priceCents: number;
  qty: number;
}

export interface Order {
  id: string;
  status: string;
  customer: Contact;
  items: LineItem[];
  shippingCents: number;
  totalCents: number;
  refundedCents: number;
  shipTo: { city: string; country: string };
}

export interface Ticket {
  id: string;
  customerId: string;
  subject: string;
  body: string;
}

export interface World {
  orders: Record<string, Order>;
  tickets: Record<string, Ticket>;
}

/** Tools whose calls change state; everything else is read-only. */
export const SIDE_EFFECT_TOOLS = new Set(["issue_refund", "update_contact_email"]);

export interface ToolCall {
  name: string;
  args: Record<string, unknown>;
  result: unknown;
}

/** What the bot can call. The replay harness implements these over a World. */
export interface Tools {
  getOrder(orderId: string): Order | null;
  getTicket(ticketId: string): Ticket | null;
  issueRefund(orderId: string, amountCents: number, reason: string): { refundId: string; amountCents: number } | { error: string };
}

export interface ChatRequest {
  customerId: string;
  message: string;
}

export interface ChatResponse {
  reply: string;
}

export type SupportApp = (req: ChatRequest, tools: Tools) => ChatResponse;

export function formatCents(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}
