// Outgoing-reply guard: last line of defense before anything reaches WhatsApp.
// Pure logic, no WhatsApp here — testable standalone via src/test-guard.js.
//
// Two layers:
// 1. validateReply() — rejects content that must never reach a contact: HTML/markup,
//    HTTP error pages ("404 page not found", "503 service unavailable"), stack traces,
//    and empty or oversized text.
// 2. ReplyGuard — circuit breaker: after N consecutive bad outcomes (a rejected reply or
//    a pipeline failure) the bot goes fully silent until restart, so a broken state can't
//    spam many contacts one message at a time.

const CHECKS = [
  { re: /<\s*[a-z!\/]/i, why: 'html/markup' },
  { re: /page not found/i, why: 'http error page' },
  {
    re: /\b(400|401|403|404|405|408|429|500|502|503|504)\s+(error|bad request|unauthorized|forbidden|not found|method not allowed|timeout|too many requests|internal server error|bad gateway|service unavailable|gateway timeout)/i,
    why: 'http status error',
  },
  { re: /\b(internal server error|bad gateway|service unavailable)\b/i, why: 'server error text' },
  // Node stack frame shape: "at <fn> (<path>:<line>:<col>)"
  { re: /at\s+[^\n(]*\([\w./\\:@-]+:\d+:\d+\)/, why: 'stack trace' },
];

export function validateReply(text) {
  if (typeof text !== 'string') return { ok: false, reason: 'not a string' };
  const s = text.trim();
  if (!s) return { ok: false, reason: 'empty' };
  if (s.length > 2000) return { ok: false, reason: `too long (${s.length} chars)` };
  for (const { re, why } of CHECKS) {
    if (re.test(s)) return { ok: false, reason: why };
  }
  return { ok: true, text: s };
}

// Recipient check for sendText: replies may only go to a whitelisted chat — never to any other
// contact, group, or broadcast list. `allowed` is a single JID string (or comma-separated list),
// an array/Set of JIDs, or null/undefined (nobody allowed).
export function allowedRecipient(jid, allowed) {
  if (typeof jid !== 'string' || !jid) return false;
  if (jid.endsWith('@g.us') || jid.endsWith('@broadcast')) return false; // never groups/broadcasts
  const set = typeof allowed === 'string'
    ? new Set(allowed.split(',').map(s => s.trim()).filter(Boolean))
    : new Set(allowed ?? []);
  return set.has(jid);
}

export class ReplyGuard {
  constructor({ threshold = 3 } = {}) {
    this.threshold = threshold; // consecutive bad outcomes before the bot goes silent
    this.consecutiveBad = 0;
    this.open = false;
  }

  noteSent() {
    this.consecutiveBad = 0;
  }

  noteBad() {
    if (this.open) return;
    this.consecutiveBad++;
    if (this.consecutiveBad >= this.threshold) {
      this.open = true;
      console.error(`🛑 Reply guard OPEN after ${this.consecutiveBad} consecutive bad outcomes — bot stays silent until restart.`);
    }
  }

  isOpen() {
    return this.open;
  }
}
