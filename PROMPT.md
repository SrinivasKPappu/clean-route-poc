Act as a Senior Software Architect and Backend Developer. I want to build a Proof of Concept (POC) application for daily commuters that finds the route with the lowest air pollution between two locations (Point A and Point B) and sends the result via WhatsApp.

### Strict Constraints
1. **Zero Cost:** Every API, library, and hosting method must be 100% free (no pay-as-you-go tiers, no paid subscriptions, and no credit card required).
2. **POC Scope:** The initial version only needs to work with my personal WhatsApp number for testing.

### Required Architecture & Implementation Plan
Please provide a step-by-step technical blueprint covering:

1. **Free Tech Stack Recommendations:**
   - **Routing/Maps API:** Suggest a completely free routing API (e.g., OSRM, OpenRouteService, GraphHopper) that provides multiple route alternatives and coordinates along the path.
   - **Air Quality (AQI) API:** Suggest a completely free AQI API (e.g., Open-Meteo Air Quality API, WAQI) to check pollution levels along those route coordinates.
   - **Backend Language:** Recommend the best language/framework (e.g., Python with FastAPI/Flask or Node.js) to tie this logic together.

2. **Algorithm Logic:**
   - Briefly explain how to sample coordinates along 2–3 different route options and calculate which route has the lowest average AQI.

3. **WhatsApp Integration & Hosting Architecture:**
   - Clarify how WhatsApp bots work (e.g., running as a webhook/backend service rather than a browser extension).
   - Compare the best 100% free ways to connect my personal WhatsApp for a POC (e.g., Meta Cloud API free sandbox tier vs. open-source libraries like `whatsapp-web.js` or `Baileys`).
   - Recommend a free way to run/host this POC (e.g., running locally with ngrok/Cloudflare Tunnels, or free cloud tiers like Render/Railway).

4. **Next Steps:**
   - Provide a basic folder structure and a starter code snippet to fetch a route and check its AQI.
