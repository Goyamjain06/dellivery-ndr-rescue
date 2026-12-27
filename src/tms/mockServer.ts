/** Standalone mock TMS over HTTP (npm run mock-tms): same behaviour as the in-process mock. */
import { createServer } from "node:http";
import { MockTms } from "./mockTms.js";

const port = Number(process.env.MOCK_TMS_PORT ?? 4010);
const faults = Number(process.env.MOCK_TMS_FAULTS ?? 0);
const mock = new MockTms({
  serverErrorRate: faults,
  lostResponseRate: faults * 1.5,
  enforceRateLimit: process.env.MOCK_TMS_RATE_LIMIT === "1",
  rateLimitPerMin: 30,
});

createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, String(v)]));
    const out = mock.handle(req.method ?? "GET", req.url ?? "/", headers, raw ? JSON.parse(raw) : undefined);
    res.writeHead(out.status, { "content-type": "application/json", ...out.headers });
    res.end(JSON.stringify(out.body));
  });
}).listen(port, () => console.log(`mock TMS on http://localhost:${port} (faults ${faults})`));
