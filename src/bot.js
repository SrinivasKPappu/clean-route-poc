// Entry point: npm start (or node src/bot.js)
// Links your personal WhatsApp as a "Linked Device" via Baileys and answers
// messages of the form:  route <place A> to <place B>
import makeWASocket, { useMultiFileAuthState, DisconnectReason } from '@whiskeysockets/baileys';
import QRCode from 'qrcode-terminal';
import { mkdir } from 'node:fs/promises';
import { findCleanestRoute } from './route-aqi.js';
import { askAgent, agentAvailable } from './agent.js';
import { validateReply, allowedRecipient, ReplyGuard } from './reply-guard.js';

// JID comparison is digits-only — WhatsApp/Baileys may hand the same number as +91XXXXXXXXXX,
// 91XXXXXXXXXX, or with a :device suffix (LID mappings do). Normalizing both sides keeps the
// whitelist check stable no matter which form arrives.
const normJid = jid => {
  const [userPart, domain] = String(jid).split('@');
  const user = userPart.split(':')[0]; // drop :device suffix first — its digits are not part of the number
  return `${user.replace(/\D/g, '')}@${domain || 's.whatsapp.net'}`;
};

// REQUIRED: the chat(s) the bot will ever reply to — one JID or a comma-separated list,
// e.g. +91XXXXXXXXXX@s.whatsapp.net (add ,+91YYYYYYYYYY@s.whatsapp.net for a second number).
const ALLOWED_CHATS = new Set(
  String(process.env.MY_CHAT || '').split(',').map(s => s.trim()).filter(Boolean).map(normJid)
);

if (ALLOWED_CHATS.size === 0) {
  console.error('❌ Refusing to start: MY_CHAT is not set in .env.');
  console.error('   The bot only ever replies to the chat(s) listed there — set MY_CHAT=+91XXXXXXXXXX@s.whatsapp.net and restart.');
  process.exit(1);
}

let sock;

// WhatsApp now delivers many DMs under @lid (Link ID) JIDs instead of phone-number JIDs. The
// whitelist is number-based, so each incoming @lid chat must be resolved to its number before
// the check. Mappings arrive live via 'lid-mapping.update' and are also persisted by Baileys in
// the session store — we query that as a fallback (survives restarts).
const lidToPn = new Map();

async function resolveLidJid(lidJid) {
  const cached = lidToPn.get(lidJid);
  if (cached) return normJid(cached);
  try {
    const pn = await sock.signalRepository?.lidMapping?.getPNForLID(lidJid);
    if (pn) {
      lidToPn.set(lidJid, pn);
      return normJid(pn);
    }
  } catch { /* mapping store not ready yet */ }
  return null; // unresolved — caller skips the message (fail closed: never reply to unknowns)
}

// Circuit breaker: after 3 consecutive bad outcomes (a rejected reply or a pipeline failure)
// the bot goes fully silent until restart — a broken state must not be able to spam contacts.
const guard = new ReplyGuard();

// In a self-chat, every message we send comes back to us as an upsert (type 'append', fromMe=true),
// and in agent mode it would be re-asked forever. Track the IDs of messages THIS device sent so we
// never reprocess them; your own phone-sent messages carry different IDs and still get through.
const sentIds = new Set();

// Generic error reply only. Full details stay in the terminal log — raw error text (HTTP
// statuses, backend names, stack traces) must never reach a contact.
const ERROR_REPLY = '⚠️ Sorry, something went wrong on my side. Please try again.';

async function sendText(jid, text, { isFallback = false } = {}) {
  if (!allowedRecipient(jid, ALLOWED_CHATS)) { // hard invariant: replies go to whitelisted chats only — never anyone else
    console.error(`⛔ Refusing to send — ${jid} is not the whitelisted chat.`);
    return;
  }
  if (guard.isOpen()) {
    console.error('🛑 Reply guard open — dropping reply; bot stays silent until restart.');
    return;
  }
  const v = validateReply(text); // last line of defense before anything reaches WhatsApp
  if (!v.ok) {
    console.error(`⛔ Refusing to send (${v.reason}): ${String(text).slice(0, 120).replace(/\s+/g, ' ')}`);
    guard.noteBad();
    return;
  }
  const sent = await sock.sendMessage(jid, { text: v.text });
  if (sent?.key?.id) {
    sentIds.add(sent.key.id);
    if (sentIds.size > 500) sentIds.delete(sentIds.values().next().value); // cap; Set iterates in insertion order
  }
  if (!isFallback) guard.noteSent(); // a fallback "try again" note is not a recovery — don't reset the streak
}

async function connect() {
  const { state, saveCreds } = await useMultiFileAuthState('session');
  sock = makeWASocket({ auth: state, syncFullHistory: false });
  sock.ev.on('creds.update', saveCreds); // persist linked-device creds to session/
  sock.ev.on('lid-mapping.update', ({ lid, pn }) => { if (lid && pn) lidToPn.set(lid, pn); });

  sock.ev.on('connection.update', ({ qr, connection, lastDisconnect }) => {
    if (qr) QRCode.generate(qr, { small: true }); // scan with WhatsApp -> Linked Devices
    if (connection === 'open') {
      console.log(agentAvailable()
        ? '✅ Connected — agent mode ON. Just message the bot in plain English.'
        : '✅ Connected — deterministic mode. Send "route <place A> to <place B>" on WhatsApp.');
    }
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        console.log('👋 Logged out. Delete the session/ folder and re-scan the QR.');
        process.exit(0);
      }
      console.log(`Connection closed (${code}), reconnecting in 3s…`);
      setTimeout(connect, 3000);
    }
  });

  sock.ev.on('messages.upsert', async ({ type, messages }) => {
    if (type === 'history') return; // Baileys replays old chat history on reconnect — never auto-reply to it
    for (const m of messages) {
      if (sentIds.has(m.key.id)) continue; // our own sent messages echo back in a self-chat — skip by ID (fromMe can't work here: your phone's messages are fromMe=true too)
      let jid = m.key.remoteJid;
      // "Message yourself" arrives under the status@broadcast JID — resolve it to your own number so
      // the whitelist check and replies work as intended.
      if (jid === 'status@broadcast' && sock.user?.id) {
        jid = normJid(sock.user.id);
      }
      // Incoming DMs may arrive under an @lid JID — resolve to the phone-number JID so the whitelist
      // check works. If we can't resolve it yet, skip: never reply to a chat we can't identify.
      if (jid?.endsWith('@lid')) {
        const pnJid = await resolveLidJid(jid);
        if (!pnJid) {
          console.log(`⏭️ Ignoring message from ${m.key.remoteJid} — LID→number mapping not available yet`);
          continue;
        }
        jid = pnJid;
      }
      if (!jid || jid.endsWith('@g.us')) continue; // skip groups in the POC
      if (!ALLOWED_CHATS.has(normJid(jid))) {
        console.log(`⏭️ Ignoring message from ${m.key.remoteJid} (not in MY_CHAT)`);
        continue; // whitelist: only configured numbers are handled
      }

      const text = (m.message?.conversation ?? m.message?.extendedTextMessage?.text)?.trim();
      if (!text) continue;

      // Agent mode (ANTHROPIC_API_KEY set): every message is a question for Claude.
      if (agentAvailable()) {
        if (text.length < 3) continue; // don't burn API calls on stray characters
        try {
          console.log(`→ [agent] ${text}`);
          const reply = await askAgent(text);
          await sendText(jid, reply);
        } catch (e) {
          console.error(e); // full detail stays local — never forwarded to WhatsApp
          guard.noteBad();
          await sendText(jid, ERROR_REPLY, { isFallback: true }).catch(() => {});
        }
        continue;
      }

      // Fallback mode: deterministic "route A to B" pipeline only.
      const match = text.match(/^route\s+(.+?)\s+to\s+(.+)$/i);
      if (!match) continue;

      try {
        console.log(`→ ${match[1].trim()} to ${match[2].trim()}`);
        const { text: reply } = await findCleanestRoute(match[1].trim(), match[2].trim());
        await sendText(jid, reply);
      } catch (e) {
        console.error(e); // full detail stays local — never forwarded to WhatsApp
        guard.noteBad();
        await sendText(jid, ERROR_REPLY, { isFallback: true }).catch(() => {});
      }
    }
  });
}

await mkdir('session', { recursive: true });
connect();
