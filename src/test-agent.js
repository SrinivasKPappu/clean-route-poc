// CLI test for the agent without WhatsApp:  node src/test-agent.js "your question"
import 'dotenv/config';
import { askAgent, agentAvailable } from './agent.js';

const q = process.argv.slice(2).join(' ');
if (!q) {
  console.error('Usage: npm run test:agent -- "cleanest route from Connaught Place to India Gate at 9am"');
  process.exit(1);
}
if (!agentAvailable()) {
  console.warn('⚠️ ANTHROPIC_API_KEY not set — agent mode unavailable. Add it to .env (Claude API is paid per use).');
  process.exit(1);
}

const t0 = Date.now();
try {
  console.log(await askAgent(q));
  console.error(`\n(${((Date.now() - t0) / 1000).toFixed(1)}s)`);
} catch (e) {
  console.error(`⚠️ ${e.message}`);
  process.exit(1);
}
