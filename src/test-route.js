// Test the route + AQI pipeline without WhatsApp:
//   node src/test-route.js "Connaught Place" "India Gate"
import 'dotenv/config';
import { findCleanestRoute } from './route-aqi.js';

const [a, b] = process.argv.slice(2);
if (!a || !b) {
  console.error('Usage: node src/test-route.js "<place A>" "<place B>"');
  process.exit(1);
}

try {
  const t0 = Date.now();
  const { text } = await findCleanestRoute(a, b);
  console.log(text + `\n\n(${((Date.now() - t0) / 1000).toFixed(1)}s)`);
} catch (e) {
  console.error('❌', e.message);
  process.exit(1);
}
