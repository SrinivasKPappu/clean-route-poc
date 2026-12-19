// Test the outgoing-reply guard without WhatsApp:
//   node src/test-guard.js
import { validateReply, allowedRecipient, ReplyGuard } from './reply-guard.js';

let failed = 0;
function check(label, actual, expected) {
  const ok = actual === expected;
  if (!ok) failed++;
  console.log(`${ok ? '✅' : '❌'} ${label}${ok ? '' : ` (got ${actual}, want ${expected})`}`);
}

const good = [
  ['normal route reply', '🌿 Cleanest route: Connaught Place, New Delhi → India Gate\n1. AQI 269 (now) — 4.2 km, ~6 min'],
  ['reply with maps link', 'Cleaner via Ring Road.\nhttps://www.google.com/maps/dir/?api=1&origin=28.63,77.21&destination=28.61,77.22&travelmode=driving'],
  ['bare number that looks like a status code', 'AQI hit 404 today — worst of the month.'],
];
const bad = [
  ['http error page', '404 page not found'],
  ['status + error name', 'Agent backend failed (HTTP 503): service unavailable'],
  ['raw html', '<html><head><title>Oops</title></head><body>error</body></html>'],
  ['stack trace', 'Error: fetch failed\n    at process.processTicksAndRejections (node:internal/process/task_queues:69:5)'],
  ['empty', '   '],
  ['oversized', 'x'.repeat(2001)],
];

for (const [label, text] of good) check(`accepts: ${label}`, validateReply(text).ok, true);
for (const [label, text] of bad) check(`blocks: ${label}`, validateReply(text).ok, false);

// Recipient whitelist: replies may only go to MY_CHAT — never anyone else.
const ME = '+919876543210@s.whatsapp.net';
check('recipient: exact match allowed', allowedRecipient(ME, ME), true);
check('recipient: different number blocked', allowedRecipient('+911234567890@s.whatsapp.net', ME), false);
check('recipient: group JID never allowed', allowedRecipient('120363@g.us', '120363@g.us'), false);
check('recipient: broadcast list never allowed', allowedRecipient('status@broadcast', 'status@broadcast'), false);
check('recipient: no config means nobody allowed', allowedRecipient(ME, null), false);
const OTHER = '+911234567890@s.whatsapp.net';
check('recipient: comma list allows both entries', allowedRecipient(OTHER, ME + ',' + OTHER), true);
check('recipient: comma list trims whitespace', allowedRecipient(ME, '  ' + ME + '  '), true);

// Circuit breaker behavior.
const g = new ReplyGuard({ threshold: 3 });
g.noteBad();
g.noteBad();
check('breaker closed below threshold', g.isOpen(), false);
g.noteBad();
check('breaker opens at threshold', g.isOpen(), true);

const g2 = new ReplyGuard({ threshold: 3 });
g2.noteBad();
g2.noteSent();
g2.noteBad();
check('successful reply resets the streak', g2.consecutiveBad, 1);

console.log(failed ? `\n❌ ${failed} check(s) failed` : '\n✅ All guard checks passed');
process.exit(failed ? 1 : 0);
