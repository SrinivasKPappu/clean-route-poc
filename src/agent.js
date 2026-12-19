// Claude-powered agent mode for the CleanRoute bot.
// Wraps the pipeline building blocks from route-aqi.js as tools and lets Claude
// decide how to answer commute / air-quality questions in natural language.
//
// Needs an LLM backend. Default: the paid Claude API via ANTHROPIC_API_KEY.
// Free alternatives (set AGENT_MODEL either way):
//   - Ollama: ANTHROPIC_BASE_URL=http://localhost:11434/v1 + any dummy key value
//   - LM Studio or another OpenAI-compatible server: AGENT_BACKEND=openai and
//     OPENAI_BASE_URL (default http://localhost:1234/v1) — no key needed.
// With neither configured, bot.js falls back to the deterministic pipeline.
import Anthropic from '@anthropic-ai/sdk';
import { geocode, planRoutes, aqiAt } from './route-aqi.js';

const MODEL = process.env.AGENT_MODEL || 'claude-opus-5-5'; // override for local models (e.g. Ollama, LM Studio)
const MAX_TOKENS = 4096;
const MAX_ROUNDS = 6; // a typical request needs ~3 tool calls (2× geocode + plan)

// 'anthropic' (default): Anthropic API or an Anthropic-compatible endpoint such as
// Ollama's /v1. 'openai': any OpenAI-compatible local server, e.g. LM Studio on
// http://localhost:1234/v1 — no key needed for a local server.
const BACKEND = process.env.AGENT_BACKEND || 'anthropic';
const OPENAI_BASE_URL = (process.env.OPENAI_BASE_URL || 'http://localhost:1234/v1').replace(/\/$/, '');

export function agentAvailable() {
  return BACKEND === 'openai' ? true : Boolean(process.env.ANTHROPIC_API_KEY);
}

function systemPrompt() {
  return `You are CleanRoute, a personal air-quality commute assistant replying on WhatsApp.
Current UTC time: ${new Date().toISOString()} — tools return LOCAL times for the queried place; use those when talking about hours.

Tools:
- geocode_place: resolve a place name (e.g. "Connaught Place") to coordinates via OpenStreetMap Nominatim. Call it before planning routes. If a name fails or is ambiguous, ask the user to clarify — never guess coordinates.
- plan_routes: given two resolved places, returns up to 3 driving alternatives with current AQI, a full-day hourly AQI profile (aqiByHour), an hourly projection for the coming hours, and today's peak hour per route (US EPA multi-pollutant AQI).
- aqi_now: current multi-pollutant AQI at one point (for "how's the air near X?" questions without routing).

How to answer:
- Recommend ONE best route by default; mention an alternative only if it is meaningfully better on time or AQI.
- Judge routes by the AQI over the next few hours, not just right now — say which window you optimized for (e.g. "over your 9–10 am commute").
- If the user names a time today ("at 9am"), compare routes using that hour's value from aqiByHour and say so; never invent readings for hours missing from the profile.
- Give the key numbers: AQI now, expected during the trip, distance, minutes. Name the dominant pollutant when it matters.
- If AQI is above 100 anywhere in the window, add one practical line (mask up, or shift departure toward a cleaner hour).
- Plain text only — no markdown or tables. When you plan routes, end your reply with the mapsUrl from the tool result on its own line so the user can tap it to open the route in Google Maps (live traffic). Never invent any other link. Under ~120 words. Be direct.
- If a tool errors or data is missing for some hours, say so plainly and still give what you can.`;
}

const TOOLS = [
  {
    name: 'geocode_place',
    description: 'Resolve a place name (e.g. "Connaught Place") to coordinates via OpenStreetMap Nominatim.',
    input_schema: {
      type: 'object',
      properties: { place: { type: 'string', description: 'Place name or address' } },
      required: ['place'],
    },
  },
  {
    name: 'plan_routes',
    description: 'Get up to 3 driving route alternatives between two points, each with current AQI, a full-day hourly AQI profile (aqiByHour), and today\'s peak hour (US EPA multi-pollutant AQI). Also returns mapsUrl — a Google Maps directions link for the pair; include it verbatim at the end of your reply. Inputs must come from geocode_place.',
    input_schema: {
      type: 'object',
      properties: {
        fromLat: { type: 'number' }, fromLon: { type: 'number' },
        toLat: { type: 'number' }, toLon: { type: 'number' },
      },
      required: ['fromLat', 'fromLon', 'toLat', 'toLon'],
    },
  },
  {
    name: 'aqi_now',
    description: 'Current US EPA multi-pollutant AQI (PM2.5, PM10, NO2, O3) at a single point.',
    input_schema: {
      type: 'object',
      properties: { lat: { type: 'number' }, lon: { type: 'number' } },
      required: ['lat', 'lon'],
    },
  },
];

// Same tools in OpenAI function-calling format, for the LM Studio / local-server path.
const OPENAI_TOOLS = TOOLS.map((t) => ({
  type: 'function',
  function: { name: t.name, description: t.description, parameters: t.input_schema },
}));

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

// The Anthropic SDK's APIError can embed the server's raw response text in e.message, and bot.js
// forwards e.message to WhatsApp. Rebuild a short safe message instead: HTTP status plus, when the
// body is structured JSON (e.g. Ollama's {"error":"model 'x' not found"}), that error field only.
function backendErrorMessage(e) {
  const status = e?.status ?? e?.response?.status;
  let detail = '';
  try {
    const body = e?.data ?? e?.response?.data;
    if (body && typeof body === 'object' && typeof body.error === 'string') detail = `: ${body.error.slice(0, 120)}`;
  } catch {}
  return `Agent backend failed${status ? ` (HTTP ${status})` : ''}${detail || ' — check the model server is running and AGENT_MODEL exists'}`;
}

// Manual-loop tools must validate their own inputs before running.
async function runTool(name, input) {
  switch (name) {
    case 'geocode_place': {
      if (typeof input?.place !== 'string' || !input.place.trim()) throw new Error('place must be a non-empty string');
      return await geocode(input.place.trim());
    }
    case 'plan_routes': {
      for (const k of ['fromLat', 'toLat']) {
        if (!isNum(input?.[k]) || Math.abs(input[k]) > 90) throw new Error(`${k} must be a number between -90 and 90`);
      }
      for (const k of ['fromLon', 'toLon']) {
        if (!isNum(input?.[k]) || Math.abs(input[k]) > 180) throw new Error(`${k} must be a number between -180 and 180`);
      }
      return await planRoutes(
        { lat: input.fromLat, lon: input.fromLon },
        { lat: input.toLat, lon: input.toLon },
      );
    }
    case 'aqi_now': {
      if (!isNum(input?.lat) || Math.abs(input.lat) > 90) throw new Error('lat must be a number between -90 and 90');
      if (!isNum(input?.lon) || Math.abs(input.lon) > 180) throw new Error('lon must be a number between -180 and 180');
      return await aqiAt({ lat: input.lat, lon: input.lon });
    }
    default:
      throw new Error(`Unknown tool "${name}"`);
  }
}

// Entry point: pick the backend, then run its tool-use loop.
export async function askAgent(question) {
  if (BACKEND === 'openai') return askOpenAI(question);
  const client = new Anthropic({ baseURL: process.env.ANTHROPIC_BASE_URL }); // key from env; baseURL e.g. Ollama /v1
  const messages = [{ role: 'user', content: question }];

  for (let round = 0; round < MAX_ROUNDS; round++) {
    let msg;
    try {
      msg = await client.messages.create({
        model: MODEL,
        max_tokens: MAX_TOKENS,
        system: systemPrompt(),
        ...(process.env.ANTHROPIC_BASE_URL ? {} : { thinking: { type: 'adaptive' } }), // Anthropic-only param; local backends may reject it
        tools: TOOLS,
        messages,
      });
    } catch (e) {
      console.error('Agent backend call failed:', e); // full detail stays in the terminal log
      throw new Error(backendErrorMessage(e)); // SDK errors can carry raw response text — sanitize before bot.js forwards it to WhatsApp
    }

    if (msg.stop_reason === 'tool_use') {
      const results = [];
      for (const tu of msg.content.filter((b) => b.type === 'tool_use')) {
        let out;
        try {
          out = await runTool(tu.name, tu.input);
        } catch (e) {
          out = { error: e.message }; // feed the failure back so Claude can recover or clarify
        }
        results.push({ type: 'tool_result', tool_use_id: tu.id, content: JSON.stringify(out) });
      }
      messages.push({ role: 'assistant', content: msg.content }); // keep thinking blocks intact
      messages.push({ role: 'user', content: results });
      continue;
    }

    const text = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
    if (!text) throw new Error(`Claude stopped (${msg.stop_reason}) without a reply`);
    return text;
  }
  throw new Error('Agent exceeded the maximum number of tool rounds');
}

// Manual tool-use loop over an OpenAI-compatible endpoint (e.g. LM Studio).
async function askOpenAI(question) {
  const messages = [
    { role: 'system', content: systemPrompt() },
    { role: 'user', content: question },
  ];

  for (let round = 0; round < MAX_ROUNDS; round++) {
    const res = await fetch(`${OPENAI_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(process.env.OPENAI_API_KEY ? { authorization: `Bearer ${process.env.OPENAI_API_KEY}` } : {}),
      },
      body: JSON.stringify({ model: MODEL, max_tokens: MAX_TOKENS, messages, tools: OPENAI_TOOLS }),
    });
    if (!res.ok) {
      // Never embed the raw response body in an error — bot.js forwards e.message to WhatsApp.
      let detail = '';
      try {
        const j = await res.json();
        if (j && typeof j.error === 'string') detail = `: ${j.error.slice(0, 120)}`; // e.g. Ollama "model not found"
      } catch {}
      throw new Error(`Agent backend failed (HTTP ${res.status})${detail || ' — check the model server is running and AGENT_MODEL exists'}`);
    }

    const data = await res.json();
    const choice = data.choices?.[0];
    const message = choice?.message;
    if (!message) throw new Error('Backend returned no choices');

    if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
      const results = [];
      for (const tc of message.tool_calls) {
        let input;
        try {
          input = JSON.parse(tc.function.arguments || '{}');
        } catch {
          input = {}; // malformed args → runTool's validation error tells the model what was wrong
        }
        let out;
        try {
          out = await runTool(tc.function.name, input);
        } catch (e) {
          out = { error: e.message };
        }
        results.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(out) });
      }
      messages.push(message); // echo the assistant turn verbatim, tool_calls included
      messages.push(...results);
      continue;
    }

    const text = (message.content || '').trim();
    if (!text) throw new Error(`Backend stopped (${choice.finish_reason ?? 'unknown'}) without a reply`);
    return text;
  }
  throw new Error('Agent exceeded the maximum number of tool rounds');
}
