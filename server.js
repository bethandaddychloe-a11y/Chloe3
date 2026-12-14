"use strict";
/* Chloe 3 server. No dependencies. Needs Node 18+ (global fetch).
   Environment variables (set them in Render, never in the code):
   TWELVE_KEY, FRED_KEY, FINNHUB_KEY, AV_KEY (optional), LLM_KEY,
   UPSTASH_URL, UPSTASH_TOKEN, ACCESS_KEY (recommended),
   LLM_PROVIDER (gemini | anthropic, default gemini), LLM_MODEL (optional for gemini, required for anthropic).
   Scalping bot (optional): EA_KEY (any long secret; type the same one into the Expert Advisor).
   Auto trading (optional): METAAPI_TOKEN, METAAPI_ACCOUNT_ID, METAAPI_REGION (default new-york), SYMBOL_SUFFIX, NAS_SYMBOL, MAX_LOT (default 0.05), MAX_POSITIONS (default 3) */
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const E = process.env;
const PORT = E.PORT || 3000;
const MIME = { ".html": "text/html; charset=utf-8" };

/* ---------- helpers ---------- */
const mem = new Map();
async function cached(key, ttl, fn) {
  const h = mem.get(key);
  if (h && Date.now() - h.at < ttl) return h.v;
  const v = await fn();
  mem.set(key, { at: Date.now(), v });
  if (mem.size > 400) mem.delete(mem.keys().next().value);
  return v;
}
async function getJson(url, opts) {
  const host = new URL(url).host;
  let r;
  try { r = await fetch(url, opts); } catch { throw new Error(`Could not reach ${host}`); }
  const t = await r.text();
  let j;
  try { j = JSON.parse(t); } catch { throw new Error(`Unreadable reply from ${host} (HTTP ${r.status})`); }
  if (!r.ok && j && !j.message && !j.error) throw new Error(`${host} answered HTTP ${r.status}`);
  return j;
}
const send = (res, code, body, type = "application/json") => { res.writeHead(code, { "content-type": type, "cache-control": "no-store" }); res.end(typeof body === "string" ? body : JSON.stringify(body)); };
const need = (name) => { if (!E[name]) throw new Error(`${name} is not set on the server`); return E[name]; };
const same = (a, b) => { const x = crypto.createHash("sha256").update(String(a)).digest(), y = crypto.createHash("sha256").update(String(b)).digest(); return crypto.timingSafeEqual(x, y); };
function readBody(req, limit = 200000) {
  return new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on("data", c => { n += c.length; if (n > limit) { reject(new Error("Request too large")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString() || "{}")); } catch { reject(new Error("Bad JSON body")); } });
    req.on("error", reject);
  });
}

/* ---------- candles: Twelve Data ---------- */
const SYMBOLS = new Set(["XAU/USD", "BTC/USD", "EUR/USD", "GBP/USD", "USD/JPY", "USD/CHF", "USD/CAD", "AUD/USD", "NZD/USD", "EUR/JPY", "GBP/JPY", "EUR/GBP", "AUD/JPY", "XAG/USD", "ETH/USD", "QQQ", "UUP"]);
const INTERVALS = new Set(["15min", "1h", "4h", "1day"]);
const Y_IV = { "15min": "15m", "5min": "5m", "1h": "1h", "4h": "4h", "1day": "1d" };
async function yahooSeries(symbol, interval, size) {
  const tf = Y_IV[interval]; if (!tf) throw new Error("Unsupported interval");
  const v = await c3Candles(symbol.slice(6), tf), n = Math.min(Math.max(+size || 100, 30), 500);
  const f = t => new Date(t * 1000).toISOString().slice(0, 19).replace("T", " ");
  return v.cs.slice(-n).map(c => ({ t: f(c[0]), o: c[1], h: c[2], l: c[3], c: c[4] }));
}
function series(symbol, interval, size, tz) {
  if (/^yahoo:/.test(symbol || "")) return yahooSeries(symbol, interval, size);
  if (!SYMBOLS.has(symbol) || !INTERVALS.has(interval)) throw new Error("Unsupported symbol or interval");
  size = Math.min(Math.max(+size || 100, 30), 500); const utc = tz === "UTC";
  return cached(`s|${symbol}|${interval}|${size}|${utc ? "u" : ""}`, 300000, async () => {
    const j = await getJson(`https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(symbol)}&interval=${interval}&outputsize=${size}${utc ? "&timezone=UTC" : ""}&apikey=${need("TWELVE_KEY")}`);
    if (j.status === "error" || !Array.isArray(j.values)) throw new Error(String(j.message || "Twelve Data returned no candles").slice(0, 160));
    return j.values.map(r => ({ t: r.datetime, o: +r.open, h: +r.high, l: +r.low, c: +r.close })).filter(x => [x.o, x.h, x.l, x.c].every(Number.isFinite)).reverse();
  });
}

/* ---------- macro: FRED ---------- */
const FRED = { dgs10: ["DGS10", 40], dfii10: ["DFII10", 40], ff: ["FEDFUNDS", 40], cpi: ["CPIAUCSL", 40], nfp: ["PAYEMS", 40] };
function macro() {
  return cached("macro", 3 * 3600000, async () => {
    const key = need("FRED_KEY"), out = {};
    await Promise.all(Object.entries(FRED).map(async ([name, [id, limit]]) => {
      const j = await getJson(`https://api.stlouisfed.org/fred/series/observations?series_id=${id}&api_key=${key}&file_type=json&sort_order=desc&limit=${limit}`);
      if (!Array.isArray(j.observations)) throw new Error(String(j.error_message || `FRED had no data for ${id}`).slice(0, 160));
      out[name] = j.observations.map(o => ({ date: o.date, v: parseFloat(o.value) })).filter(o => Number.isFinite(o.v));
    }));
    return out;
  });
}

/* ---------- COT: CFTC public data (speculator positioning) ---------- */
const COT = {
  XAUUSD: { kw: "GOLD", pick: [/^GOLD - COMMODITY EXCHANGE/, /^GOLD/] },
  NASDAQ: { kw: "NASDAQ", pick: [/^NASDAQ MINI/, /^NASDAQ-100 STOCK INDEX \(MINI\)/, /^NASDAQ/] },
  EURUSD: { kw: "EURO FX", pick: [/^EURO FX - CHICAGO MERCANTILE/, /^EURO FX/] },
  GBPUSD: { kw: "BRITISH POUND", pick: [/^BRITISH POUND - CHICAGO MERCANTILE/, /^BRITISH POUND/] },
  USDJPY: { kw: "JAPANESE YEN", pick: [/^JAPANESE YEN - CHICAGO MERCANTILE/, /^JAPANESE YEN/] },
  USDCHF: { kw: "SWISS FRANC", pick: [/^SWISS FRANC - CHICAGO MERCANTILE/, /^SWISS FRANC/] },
  USDCAD: { kw: "CANADIAN DOLLAR", pick: [/^CANADIAN DOLLAR - CHICAGO MERCANTILE/, /^CANADIAN DOLLAR/] },
  AUDUSD: { kw: "AUSTRALIAN DOLLAR", pick: [/^AUSTRALIAN DOLLAR - CHICAGO MERCANTILE/, /^AUSTRALIAN DOLLAR/] },
  NZDUSD: { kw: "NEW ZEALAND DOLLAR", pick: [/^NZ DOLLAR - CHICAGO MERCANTILE/, /^NEW ZEALAND DOLLAR/, /^NZ DOLLAR/] },
  EURJPY: { kw: "EURO FX", pick: [/^EURO FX - CHICAGO MERCANTILE/, /^EURO FX/] },
  GBPJPY: { kw: "BRITISH POUND", pick: [/^BRITISH POUND - CHICAGO MERCANTILE/, /^BRITISH POUND/] },
  EURGBP: { kw: "EURO FX", pick: [/^EURO FX - CHICAGO MERCANTILE/, /^EURO FX/] },
  AUDJPY: { kw: "AUSTRALIAN DOLLAR", pick: [/^AUSTRALIAN DOLLAR - CHICAGO MERCANTILE/, /^AUSTRALIAN DOLLAR/] },
  XAGUSD: { kw: "SILVER", pick: [/^SILVER - COMMODITY EXCHANGE/, /^SILVER/] },
  ETHUSD: { kw: "ETHER", pick: [/^ETHER CASH SETTLED - CHICAGO MERCANTILE/, /^ETHER/] },
  BTCUSD: { kw: "BITCOIN", pick: [/^BITCOIN - CHICAGO MERCANTILE/, /^BITCOIN/] }
};
const CFTC = "https://publicreporting.cftc.gov/resource/6dca-aqww.json";
function cot(pair) {
  const c = COT[pair]; if (!c) throw new Error("No COT mapping for that pair");
  return cached("cot|" + pair, 6 * 3600000, async () => {
    const since = new Date(Date.now() - 120 * 86400000).toISOString().slice(0, 10) + "T00:00:00.000";
    const q1 = `${CFTC}?$select=${encodeURIComponent("market_and_exchange_names")}&$group=${encodeURIComponent("market_and_exchange_names")}&$where=${encodeURIComponent(`upper(market_and_exchange_names) like '%${c.kw}%' AND report_date_as_yyyy_mm_dd > '${since}'`)}&$limit=60`;
    const names = await getJson(q1);
    if (!Array.isArray(names) || !names.length) throw new Error("CFTC returned no matching market");
    const all = names.map(n => n.market_and_exchange_names);
    let name = null;
    for (const re of c.pick) { name = all.find(n => re.test(n) && !/MICRO|E-MICRO/.test(n)); if (name) break; }
    if (!name) name = all[0];
    const q2 = `${CFTC}?$select=${encodeURIComponent("report_date_as_yyyy_mm_dd,noncomm_positions_long_all,noncomm_positions_short_all")}&$where=${encodeURIComponent(`market_and_exchange_names = '${name.replace(/'/g, "''")}'`)}&$order=${encodeURIComponent("report_date_as_yyyy_mm_dd DESC")}&$limit=56`;
    const rows = await getJson(q2);
    if (!Array.isArray(rows) || rows.length < 8) throw new Error("Not enough COT history returned");
    const nets = rows.map(r => ({ d: String(r.report_date_as_yyyy_mm_dd).slice(0, 10), n: (+r.noncomm_positions_long_all) - (+r.noncomm_positions_short_all) })).filter(r => Number.isFinite(r.n));
    const vals = nets.map(r => r.n), lo = Math.min(...vals), hi = Math.max(...vals);
    return { market: name, date: nets[0].d, net: nets[0].n, pct: hi === lo ? 0.5 : (nets[0].n - lo) / (hi - lo), change4: nets[0].n - (nets[4] ? nets[4].n : nets[nets.length - 1].n), weeks: nets.length };
  });
}

/* ---------- options put/call ratio: Alpha Vantage (optional) ---------- */
const OPT_SYMBOLS = new Set(["GLD", "QQQ", "IBIT", "UUP"]);
const SECRETS = ["TWELVE_KEY", "FRED_KEY", "FINNHUB_KEY", "AV_KEY", "LLM_KEY", "UPSTASH_URL", "UPSTASH_TOKEN", "METAAPI_TOKEN", "ACCESS_KEY", "EA_KEY", "TV_KEY"];
function scrub(msg) {
  let t = String(msg || "");
  for (const k of SECRETS) { const v = E[k]; if (v && v.length >= 6) t = t.split(v).join("***"); }
  return t.replace(/(api_?key|token|key)=[^&\s"']+/gi, "$1=***");
}
function options(symbol) {
  if (!OPT_SYMBOLS.has(symbol)) throw new Error("Unsupported options symbol");
  return cached("opt|" + symbol, 6 * 3600000, async () => {
    const j = await getJson(`https://www.alphavantage.co/query?function=REALTIME_PUT_CALL_RATIO&symbol=${symbol}&apikey=${need("AV_KEY")}`);
    const v = parseFloat(j.put_call_ratio_full_chain);
    if (!Number.isFinite(v)) { const m = String(j.Information || j.Note || j["Error Message"] || "No options data returned"); throw new Error(/rate limit|requests per day|premium|subscribe/i.test(m) ? "Options data is over its free daily limit" : scrub(m).slice(0, 120)); }
    return { symbol, pcr: v };
  });
}

/* ---------- AI model (Gemini free tier by default, or Anthropic) ---------- */
let geminiPick = null;
async function geminiModels() {
  if (geminiPick && Date.now() - geminiPick.at < 6 * 3600000) return geminiPick.list;
  let list = [];
  try {
    const j = await getJson(`https://generativelanguage.googleapis.com/v1beta/models?pageSize=200&key=${need("LLM_KEY")}`);
    const ok = (j.models || []).filter(m => (m.supportedGenerationMethods || []).includes("generateContent")).map(m => m.name.replace("models/", ""));
    const ver = n => parseFloat((n.match(/gemini-([\d.]+)-flash/) || [0, 0])[1]);
    const full = ok.filter(n => /^gemini-[\d.]+-flash$/.test(n)).sort((a, b) => ver(b) - ver(a)).slice(0, 3);
    const lite = ok.filter(n => /^gemini-[\d.]+-flash-lite$/.test(n)).sort((a, b) => ver(b) - ver(a)).slice(0, 2);
    list = [...full, ...lite];
  } catch {}
  if (!list.length) list = ["gemini-2.5-flash"];
  geminiPick = { at: Date.now(), list };
  return list;
}
async function llm(messages, { json = false, maxTokens = 1200, search = false, meta = null } = {}) {
  const key = need("LLM_KEY"), prov = (E.LLM_PROVIDER || "gemini").toLowerCase();
  if (prov === "anthropic") {
    const model = need("LLM_MODEL");
    const j = await getJson("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" }, body: JSON.stringify({ model, max_tokens: maxTokens, messages }) });
    if (j.error) throw new Error(String(j.error.message || "Anthropic error").slice(0, 200));
    return (j.content || []).map(b => b.text || "").join("");
  }
  const models = [...new Set([...(E.LLM_MODEL ? [E.LLM_MODEL] : []), ...(await geminiModels())])];
  const base = { contents: messages.map(m => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] })), generationConfig: { maxOutputTokens: Math.max(maxTokens, 2048), temperature: 0.4 } };
  const rawPost = body => model => getJson(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const post = async (model, body) => {
    /* switch off the slow "thinking" step where the model allows it; fall back if the model rejects the setting */
    const fast = JSON.parse(JSON.stringify(body)); fast.generationConfig.thinkingConfig = /gemini-2\.5/.test(model) ? { thinkingBudget: 0 } : { thinkingLevel: "minimal" };
    try { const j = await rawPost(fast)(model); if (!(j.error && /thinking|invalid|unknown name/i.test(j.error.message || ""))) return j; } catch {}
    return rawPost(body)(model);
  };
  let lastMsg = "", quota = false;
  for (const model of models) {
    let j = null, searched = false;
    if (search) {
      const body = JSON.parse(JSON.stringify(base)); body.tools = [{ google_search: {} }]; body.generationConfig.maxOutputTokens = Math.max(maxTokens, 4096);
      try { j = await post(model, body); searched = !j.error; } catch (e) { lastMsg = e.message; }
    }
    if (!j || j.error) {
      const body = JSON.parse(JSON.stringify(base)); if (json) body.generationConfig.responseMimeType = "application/json";
      try { j = await post(model, body); } catch (e) { lastMsg = e.message; j = null; }
      if (search && meta) meta.searchFailed = true;
    }
    if (!j) continue;
    if (j.error) { const em = String(j.error.message || "AI error"); if (!/no longer available|not found|not supported/i.test(em) || !lastMsg) lastMsg = em; if (/quota|rate|exhaust/i.test(lastMsg)) quota = true; await new Promise(r => setTimeout(r, 800)); continue; }
    const cand = (j.candidates || [])[0], text = ((cand && cand.content && cand.content.parts) || []).map(p => p.text || "").join("");
    if (!text) { lastMsg = "The AI returned no text"; continue; }
    if (meta && searched) {
      const seen = new Set(); meta.sources = [];
      for (const c of ((cand.groundingMetadata || {}).groundingChunks || [])) { const w = c.web; if (w && w.uri && !seen.has(w.uri) && meta.sources.length < 5) { seen.add(w.uri); meta.sources.push({ title: String(w.title || w.uri).slice(0, 80), url: w.uri }); } }
    }
    return text;
  }
  throw new Error(quota ? "The free AI limit was reached. Wait a minute and try again." : /high demand|overload|unavailable/i.test(lastMsg) ? "Google's free AI is busy right now. Wait a minute and tap again." : String(lastMsg || "AI error").slice(0, 200));
}
function parseLoose(t) {
  try { return JSON.parse(t); } catch {}
  const m = String(t).match(/[\[{][\s\S]*[\]}]/); if (m) { try { return JSON.parse(m[0]); } catch {} }
  return null;
}

/* ---------- news tone: Finnhub headlines scored by the AI ---------- */
const NAMES = { XAUUSD: "Gold (XAUUSD)", BTCUSD: "Bitcoin (BTCUSD)", NASDAQ: "the Nasdaq-100 index", EURUSD: "the euro against the US dollar (EURUSD)", GBPUSD: "the British pound against the US dollar (GBPUSD)", USDJPY: "the US dollar against the Japanese yen (USDJPY)", USDCHF: "the US dollar against the Swiss franc (USDCHF)", USDCAD: "the US dollar against the Canadian dollar (USDCAD)", AUDUSD: "the Australian dollar against the US dollar (AUDUSD)", NZDUSD: "the New Zealand dollar against the US dollar (NZDUSD)", EURJPY: "the euro against the Japanese yen (EURJPY)", GBPJPY: "the British pound against the Japanese yen (GBPJPY)", EURGBP: "the euro against the British pound (EURGBP)", AUDJPY: "the Australian dollar against the Japanese yen (AUDJPY)", XAGUSD: "Silver (XAGUSD)", ETHUSD: "Ethereum (ETHUSD)" };
function sentiment(pair) {
  if (!NAMES[pair]) throw new Error("Unknown pair");
  return cached("sent|" + pair, 20 * 60000, async () => {
    const tok = need("FINNHUB_KEY");
    const cats = pair === "BTCUSD" ? ["crypto", "general"] : ["forex", "general"];
    const lists = await Promise.all(cats.map(c => getJson(`https://finnhub.io/api/v1/news?category=${c}&token=${tok}`).catch(() => [])));
    const seen = new Set(), heads = [];
    for (const it of lists.flatMap(l => Array.isArray(l) ? l.sort((a, b) => b.datetime - a.datetime).slice(0, 18) : [])) { if (it.headline && !seen.has(it.headline)) { seen.add(it.headline); heads.push(it); } }
    if (!heads.length) throw new Error("Finnhub returned no headlines");
    const out = { count: heads.length, headlines: heads.slice(0, 8).map(h => ({ t: h.headline, s: h.source })), score: null, reason: "" };
    if (!E.LLM_KEY) return out;
    const prompt = `You are a market news analyst. Instrument: ${NAMES[pair]}.\nHeadlines:\n${heads.map((h, i) => `${i + 1}. ${h.headline}`).join("\n")}\n\nScore how these headlines are likely to move the instrument over the next day: -1 very bearish, 0 neutral or irrelevant, +1 very bullish. Ignore headlines that do not matter to this instrument. Reply with only JSON: {"score":0,"reason":"one plain sentence under 25 words"}`;
    const j = parseLoose(await llm([{ role: "user", content: prompt }], { json: true, maxTokens: 400 }));
    if (j && Number.isFinite(+j.score)) { out.score = Math.max(-1, Math.min(1, +j.score)); out.reason = String(j.reason || "").slice(0, 200); }
    return out;
  });
}

/* ---------- trade log in Upstash (optional) ---------- */
async function upstash(cmd) {
  const j = await getJson(need("UPSTASH_URL"), { method: "POST", headers: { authorization: `Bearer ${need("UPSTASH_TOKEN")}`, "content-type": "application/json" }, body: JSON.stringify(cmd) });
  if (j.error) throw new Error(String(j.error).slice(0, 160));
  return j.result;
}

/* ---------- economic calendar: free weekly feed, saved copy, then AI web search as backup ---------- */
const FF_HOSTS = ["https://nfs.faireconomy.media", "https://cdn-nfs.faireconomy.media"];
const CAL_CUR = ["USD", "EUR", "GBP", "JPY", "AUD", "NZD", "CAD", "CHF"];
let calMem = null, calFFFail = 0;
function normEvents(list) {
  return (Array.isArray(list) ? list : []).filter(x => x && x.title && (x.date || x.time))
    .map(x => ({ title: String(x.title).slice(0, 80), cur: String(x.country || "").toUpperCase(), t: Date.parse(x.date || x.time), impact: /^high$/i.test(x.impact) ? "High" : /^medium$/i.test(x.impact) ? "Medium" : String(x.impact || ""), forecast: String(x.forecast || ""), previous: String(x.previous || "") }))
    .filter(x => Number.isFinite(x.t) && x.cur && ["High", "Medium", "Low"].includes(x.impact))
    .sort((a, b) => a.t - b.t);
}
async function fetchFF() {
  const wk = ["thisweek"]; if (new Date().getUTCDay() >= 4 || new Date().getUTCDay() === 0) wk.push("nextweek");
  let events = [], lastErr = "no answer";
  for (let i = 0; i < wk.length; i++) {
    let got = null;
    for (const h of FF_HOSTS) {
      try {
        const r = await fetch(`${h}/ff_calendar_${wk[i]}.json`, { headers: { "user-agent": "Mozilla/5.0 (compatible; Chloe2/1.0)", accept: "application/json" } });
        if (!r.ok) { lastErr = `HTTP ${r.status}`; continue; }
        const j = await r.json(); if (Array.isArray(j)) { got = j; break; }
      } catch (e) { lastErr = String(e && e.message || e); }
    }
    if (got) events = events.concat(normEvents(got)); else if (i === 0) throw new Error("Calendar feed: " + lastErr);
  }
  if (!events.length) throw new Error("Calendar feed returned no events");
  return events;
}

/* US release dates from FRED (dates only; Analyse finds forecasts) */
const FRED_REL = [
  [/Consumer Price Index/i, "CPI m/m", "High", [8, 30]], [/^Employment Situation/i, "Non-Farm Employment Change", "High", [8, 30]],
  [/Gross Domestic Product/i, "GDP q/q", "High", [8, 30]], [/Producer Price Index/i, "PPI m/m", "Medium", [8, 30]],
  [/Advance Monthly Sales for Retail/i, "Retail Sales m/m", "High", [8, 30]], [/Unemployment Insurance Weekly Claims/i, "Unemployment Claims", "Medium", [8, 30]],
  [/Personal Income and Outlays/i, "Core PCE Price Index m/m", "High", [8, 30]], [/FOMC Press Release/i, "FOMC Rate Decision", "High", [14, 0]]
];
function nyToUtc(ymd, h, m) {
  const [Y, M, D] = ymd.split("-").map(Number), fmt = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", hourCycle: "h23" });
  for (const off of [4, 5]) { const t = Date.UTC(Y, M - 1, D, h + off, m); if (+fmt.format(t) === h) return t; }
  return Date.UTC(Y, M - 1, D, h + 5, m);
}
async function fredCalendar() {
  const today = new Date().toISOString().slice(0, 10);
  const j = await getJson(`https://api.stlouisfed.org/fred/releases/dates?api_key=${need("FRED_KEY")}&file_type=json&realtime_start=${today}&realtime_end=9999-12-31&include_release_dates_with_no_data=true&sort_order=asc&limit=400`);
  const out = [];
  for (const r of (j.release_dates || [])) {
    const rule = FRED_REL.find(x => x[0].test(r.release_name || "")); if (!rule || !/^\d{4}-\d{2}-\d{2}$/.test(r.date)) continue;
    const t = nyToUtc(r.date, rule[3][0], rule[3][1]);
    if (t > Date.now() - 3 * 3600000 && t < Date.now() + 10 * 86400000) out.push({ title: rule[1], cur: "USD", t, impact: rule[2], forecast: "", previous: "" });
  }
  if (!out.length) throw new Error("FRED returned no release dates");
  return out.sort((a, b) => a.t - b.t);
}
async function aiCalendar() {
  const now = new Date(), prompt = `You are an economic calendar researcher. Today is ${now.toUTCString()}.
Search the web for the high and medium impact economic events scheduled from now until 7 days ahead for the United States (USD), Eurozone (EUR), United Kingdom (GBP), Japan (JPY), Australia (AUD), New Zealand (NZD), Canada (CAD) and Switzerland (CHF). Include inflation (CPI, PPI), jobs (payrolls, unemployment, jobless claims), central bank rate decisions and speeches (Fed, BOJ), GDP, retail sales and PMIs. Use the official or consensus release times.
Reply with only a JSON array, no markdown. Each item: {"title":"","country":"USD|EUR|GBP|JPY|AUD|NZD|CAD|CHF","impact":"High|Medium","time":"ISO 8601 UTC like 2026-11-12T13:30:00Z","forecast":"","previous":""}. Leave forecast or previous empty if unknown. Never invent an event you could not find.`;
  const meta = {}, text = await llm([{ role: "user", content: prompt }], { json: true, search: true, maxTokens: 4000, meta });
  const events = normEvents(parseLoose(text)).filter(x => x.t > Date.now() - 3 * 3600000 && x.t < Date.now() + 8 * 86400000);
  if (!events.length) throw new Error("The AI search found no events");
  return events;
}
async function calendar() {
  const now = Date.now();
  if (calMem && now - calMem.fetched < (calMem.source === "feed" ? 6 : calMem.source === "fred" ? 6 : 1) * 3600000 && calMem.events.some(x => x.t > now - 3 * 3600000)) return calMem;
  let why = "";
  if (now - calFFFail > 15 * 60000) {
    try { const events = await fetchFF(); calMem = { events, fetched: now, source: "feed", stale: false }; if (E.UPSTASH_URL && E.UPSTASH_TOKEN) upstash(["SET", "chloe3:cal", JSON.stringify(calMem)]).catch(() => {}); return calMem; }
    catch (e) { calFFFail = now; why = e.message; }
  }
  if (E.UPSTASH_URL && E.UPSTASH_TOKEN) {
    try { const r = await upstash(["GET", "chloe3:cal"]); const c = r ? JSON.parse(r) : null; if (c && c.events && now - c.fetched < 4 * 86400000 && c.events.some(x => x.t > now)) return Object.assign({}, c, { stale: true }); } catch {}
  }
  if (E.FRED_KEY) {
    try { const events = await fredCalendar(); calMem = { events, fetched: now, source: "fred", stale: false }; return calMem; } catch (e) { why += (why ? "; " : "") + "FRED: " + e.message; }
  }
  if (E.LLM_KEY) {
    try { const events = await aiCalendar(); calMem = { events, fetched: now, source: "ai", stale: false }; return calMem; } catch (e) { why += (why ? "; " : "") + e.message; }
  }
  if (calMem) return Object.assign({}, calMem, { stale: true });
  throw new Error("Could not load the news calendar. " + why.slice(0, 140));
}

/* ---------- auto trading through MetaApi (optional) ---------- */
const MT_SYM = { XAUUSD: "XAUUSD", BTCUSD: "BTCUSD", NASDAQ: E.NAS_SYMBOL || "USTEC", EURUSD: "EURUSD", GBPUSD: "GBPUSD", USDJPY: "USDJPY", USDCHF: "USDCHF", USDCAD: "USDCAD", AUDUSD: "AUDUSD", NZDUSD: "NZDUSD", EURJPY: "EURJPY", GBPJPY: "GBPJPY", EURGBP: "EURGBP", AUDJPY: "AUDJPY", XAGUSD: "XAGUSD", ETHUSD: "ETHUSD" };
const mtSymbol = pair => { if (!MT_SYM[pair]) throw new Error("Unknown pair"); return MT_SYM[pair] + (E.SYMBOL_SUFFIX || ""); };
const MAX_LOT = parseFloat(E.MAX_LOT) > 0 ? parseFloat(E.MAX_LOT) : 0.05;
const MAX_POS = parseInt(E.MAX_POSITIONS, 10) > 0 ? parseInt(E.MAX_POSITIONS, 10) : 3;
const mtReady = () => !!(E.METAAPI_TOKEN && E.METAAPI_ACCOUNT_ID);
async function mt(sub, body) {
  const base = `https://mt-client-api-v1.${E.METAAPI_REGION || "new-york"}.agiliumtrade.ai/users/current/accounts/${encodeURIComponent(need("METAAPI_ACCOUNT_ID"))}`;
  const j = await getJson(base + sub, { method: body ? "POST" : "GET", headers: { "auth-token": need("METAAPI_TOKEN"), "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  if (j && typeof j.error === "string" && !j.stringCode) throw new Error(String(j.message || j.error).slice(0, 200));
  return j;
}
const tradeOk = r => r && ["TRADE_RETCODE_DONE", "TRADE_RETCODE_PLACED", "TRADE_RETCODE_DONE_PARTIAL"].includes(r.stringCode);
async function tradeStatus() {
  if (!mtReady()) return { configured: false };
  const [a, pos] = await Promise.all([mt("/account-information"), mt("/positions")]);
  return {
    configured: true,
    account: { login: a.login, server: a.server, name: a.name, balance: a.balance, equity: a.equity, currency: a.currency, leverage: a.leverage, mode: /DEMO/i.test(String(a.tradeMode || "")) ? "DEMO" : /REAL/i.test(String(a.tradeMode || "")) ? "REAL" : "UNKNOWN" },
    positions: (Array.isArray(pos) ? pos : []).map(p => ({ id: String(p.id), symbol: p.symbol, type: String(p.type || "").replace("POSITION_TYPE_", ""), volume: p.volume, open: p.openPrice, sl: p.stopLoss, tp: p.takeProfit, profit: p.profit, comment: p.comment || "" })),
    limits: { maxLot: MAX_LOT, maxPositions: MAX_POS }
  };
}
const recent = new Map();
async function placeOrder(b) {
  const side = String(b.side || "").toUpperCase(), symbol = mtSymbol(b.pair), vol = Math.round(parseFloat(b.volume) * 100) / 100, sl = parseFloat(b.sl), tp = parseFloat(b.tp);
  if (b.pair === "NASDAQ") throw new Error("Nasdaq has no lot sizing yet, so it is switched off for the Auto tab. The scalping bot trades it instead.");
  if (!["BUY", "SELL"].includes(side)) throw new Error("Side must be BUY or SELL");
  if (!(vol >= 0.01)) throw new Error("Lot must be at least 0.01");
  if (vol > MAX_LOT) throw new Error(`Lot ${vol} is above the server cap of ${MAX_LOT}. Raise MAX_LOT in Render if you really want that.`);
  if (!(sl > 0) || !(tp > 0) || sl === tp) throw new Error("A stop loss and a take profit are required");
  const key = b.pair + side, last = recent.get(key);
  if (last && Date.now() - last < 15000) throw new Error("That order was just sent. Wait a few seconds.");
  recent.set(key, Date.now());
  const pos = await mt("/positions");
  const list = Array.isArray(pos) ? pos : [];
  if (list.length >= MAX_POS) throw new Error(`Already ${list.length} open trades (limit ${MAX_POS}).`);
  if (list.some(p => p.symbol === symbol)) throw new Error(`You already have an open ${symbol} trade.`);
  const r = await mt("/trade", { actionType: side === "BUY" ? "ORDER_TYPE_BUY" : "ORDER_TYPE_SELL", symbol, volume: vol, stopLoss: +sl.toFixed(5), takeProfit: +tp.toFixed(5), comment: "Chloe2" });
  if (!tradeOk(r)) throw new Error(String(r && (r.message || r.stringCode) || "Broker refused the order").slice(0, 200));
  return { ok: true, symbol, side, volume: vol, orderId: r.orderId, positionId: r.positionId, message: r.message };
}
async function closePosition(id) {
  const r = await mt("/trade", { actionType: "POSITION_CLOSE_ID", positionId: String(id) });
  if (!tradeOk(r)) throw new Error(String(r && (r.message || r.stringCode) || "Broker refused the close").slice(0, 200));
  return { ok: true };
}

/* ---------- deep research: four search agents plus a chair, with official numbers from FRED ---------- */
const FRED_HIST = [
  [/core\s*pce|pce price/i, "PCEPILFE", "pct", "Core PCE m/m %"], [/core cpi/i, "CPILFESL", "pct", "Core CPI m/m %"],
  [/\bcpi\b|inflation/i, "CPIAUCSL", "pct", "CPI m/m %"], [/\bppi\b|producer/i, "PPIFIS", "pct", "PPI m/m %"],
  [/non-?farm|payroll|employment change/i, "PAYEMS", "diff", "Non-farm payrolls change (thousands)"], [/unemployment rate/i, "UNRATE", "level", "Unemployment rate %"],
  [/unemployment claims|jobless/i, "ICSA", "level", "Weekly jobless claims"], [/retail sales/i, "RSAFS", "pct", "Retail sales m/m %"],
  [/\bgdp\b/i, "A191RL1Q225SBEA", "raw", "GDP q/q annualised %"], [/fomc|rate decision|federal funds/i, "FEDFUNDS", "level", "Fed funds rate %"]
];
async function fredHistory(title) {
  if (!E.FRED_KEY) return "";
  const m = FRED_HIST.find(x => x[0].test(title)); if (!m) return "";
  try {
    const j = await getJson(`https://api.stlouisfed.org/fred/series/observations?series_id=${m[1]}&api_key=${need("FRED_KEY")}&file_type=json&sort_order=desc&limit=14`);
    const v = (j.observations || []).map(o => parseFloat(o.value)).filter(Number.isFinite); let a = [];
    if (m[2] === "pct") for (let i = 0; i < 6 && i + 1 < v.length; i++) a.push((v[i] / v[i + 1] - 1) * 100);
    else if (m[2] === "diff") for (let i = 0; i < 6 && i + 1 < v.length; i++) a.push(v[i] - v[i + 1]); else a = v.slice(0, 6);
    if (a.length < 3) return "";
    const avg = a.reduce((x, y) => x + y, 0) / a.length, f = x => Math.abs(x) >= 100 ? x.toFixed(0) : x.toFixed(2);
    return `${m[3]}, latest first: ${a.map(f).join(", ")}. Average of those ${a.length}: ${f(avg)}. The latest reading is ${a[0] > avg ? "above" : "below"} that average.`;
  } catch { return ""; }
}
const AGENTS = [
  ["Consensus and history", e => `Find the consensus forecast and the previous value for ${e}. Then give the actual result against forecast for each of the last 6 releases (beat, miss or in line), with numbers.`],
  ["Central bank", e => `What have the relevant central bank and its officials said in the last 2 weeks that matters for ${e}? Include the expected policy path and any hints about this data.`],
  ["Market pricing", e => `What is already priced in before ${e}? Cover rate expectations, bond yields, dollar and gold positioning, and what analyst previews expect. How have markets moved into the release?`],
  ["World events", e => `List news from the last 48 hours (wars, oil, trade, banks, big companies, politics) that could change how markets react to ${e}.`]
];
async function research(ev) {
  const evText = `${ev.cur} ${ev.title} (scheduled ${new Date(ev.t).toUTCString()}; calendar forecast ${ev.forecast || "none"}, previous ${ev.previous || "none"})`;
  const hist = await fredHistory(ev.title), metas = AGENTS.map(() => ({}));
  const rs = await Promise.allSettled(AGENTS.map((a, i) => llm([{ role: "user", content: `Today is ${new Date().toUTCString()}. ${a[1](evText)} Reply in under 90 words of plain text. Facts only. Write "not found" for anything you cannot verify.` }], { search: true, maxTokens: 900, meta: metas[i] })));
  const agents = rs.map((r, i) => ({ name: AGENTS[i][0], ok: r.status === "fulfilled", note: r.status === "fulfilled" ? String(r.value).trim().slice(0, 700) : "Search failed: " + scrub(String(r.reason && r.reason.message || "")).slice(0, 90) }));
  if (!agents.some(a => a.ok)) throw new Error(agents[0].note);
  const seen = new Set(), sources = []; for (const m of metas) for (const x of (m.sources || [])) if (!seen.has(x.url) && sources.length < 6) { seen.add(x.url); sources.push(x); }
  const RP = { USD: ["XAUUSD", "EURUSD", "GBPUSD", "USDJPY", "BTCUSD", "NASDAQ"], EUR: ["EURUSD", "EURJPY", "EURGBP"], GBP: ["GBPUSD", "GBPJPY", "EURGBP"], JPY: ["USDJPY", "EURJPY", "GBPJPY", "AUDJPY"], AUD: ["AUDUSD", "AUDJPY"], NZD: ["NZDUSD"], CAD: ["USDCAD"], CHF: ["USDCHF"] }, plist = RP[ev.cur] || RP.USD, pairs = plist.join(", ");
  const chair = `You are the chair of a macro research desk. Today is ${new Date().toUTCString()}.
Event: ${evText}.
${hist ? "Official data history (calculated, trust these numbers): " + hist : "No official history numbers were available for this event."}
Research notes from four analysts:
${agents.map(a => `- ${a.name}: ${a.note}`).join("\n")}
Combine all of this. Estimate the chance the actual figure comes in below, in line with, or above the forecast (integers summing to 100). Lean on the official history and the analysts' facts, not on guesses. If the notes disagree or key facts are missing, lower your confidence and keep the odds closer to even. Then say how each pair usually reacts in each case: ${pairs}. Keep every "why" under 16 words.
Reply with only JSON, no markdown: {"forecast":"","previous":"","odds":{"below":0,"match":0,"above":0},"summary":"one or two sentences","drivers":["up to 4 short findings"],"confidence":{"level":"low|medium|high","why":"one short sentence"},"reactions":{"XAUUSD":{"below":{"dir":"BUY|SELL|CHOP","why":""},"match":{"dir":"","why":""},"above":{"dir":"","why":""}}}} with an entry for each of: ${plist.join(", ")}.`;
  const text = await llm([{ role: "user", content: chair }], { json: true, maxTokens: 3000 });
  return { text, sources, agents, history: hist, searched: metas.some(m => (m.sources || []).length > 0) };
}


/* ---------- pair drivers (none are set up for gold, Bitcoin or Nasdaq) ---------- */
const DRV = {
  GBPUSD: { home: "UK", bank: "Bank of England", cur: "GBP", yld: "IRLTLT01GBM156N", rate: "IR3TIB01GBM156N",
    focus: "UK inflation and wage data, Bank of England rate path and vote split, UK gilt yields against US Treasuries, UK growth and politics or budget news, the dollar's own trend" },
  USDJPY: { home: "Japan", bank: "Bank of Japan", cur: "JPY", yld: "IRLTLT01JPM156N", rate: "IR3TIB01JPM156N",
    focus: "Bank of Japan policy path and any hint of a hike, the US-Japan 10-year yield gap, Japan's Ministry of Finance comments or intervention in the yen, Japan inflation, risk sentiment (yen is a safe haven)" }
};
async function fredLatest(id, n = 8) {
  if (!E.FRED_KEY) return [];
  try { const j = await getJson(`https://api.stlouisfed.org/fred/series/observations?series_id=${id}&api_key=${need("FRED_KEY")}&file_type=json&sort_order=desc&limit=${n}`);
    return (j.observations || []).map(o => ({ d: o.date, v: parseFloat(o.value) })).filter(o => Number.isFinite(o.v)); } catch { return []; }
}
async function drivers(pair) {
  const D = DRV[pair]; if (!D) throw new Error("No driver research for " + pair);
  return cached("drv:" + pair, 3 * 3600000, async () => {
    const [home, us, homeR, usR] = await Promise.all([fredLatest(D.yld, 6), fredLatest("DGS10", 70), fredLatest(D.rate, 6), fredLatest("FEDFUNDS", 6)]);
    const facts = [];
    if (home.length >= 3 && us.length) {
      const gapNow = us[0].v - home[0].v, usOld = us[Math.min(us.length - 1, 60)].v, gapOld = usOld - home[Math.min(home.length - 1, 3)].v;
      facts.push(`${D.home} 10-year yield ${home[0].v.toFixed(2)}% (${home[0].d}); US 10-year ${us[0].v.toFixed(2)}%. The US minus ${D.home} gap is ${gapNow.toFixed(2)} points now against ${gapOld.toFixed(2)} about 3 months ago (${gapNow > gapOld ? "widening, supports the dollar" : "narrowing, supports " + D.cur}).`);
    }
    if (homeR.length && usR.length) facts.push(`Short rate: ${D.home} ${homeR[0].v.toFixed(2)}% (${homeR[0].d}), US Fed funds ${usR[0].v.toFixed(2)}%.`);
    const base = `Today is ${new Date().toUTCString()}. Pair: ${pair}. Be factual, short, no markdown. Say "not found" for anything you cannot verify.`;
    const asks = [
      ["Central banks", `${base} What is the ${D.bank}'s current policy rate and last decision, how are markets pricing its next move, and how does that compare with the US Federal Reserve's expected path? Include recent official comments. Under 100 words.`],
      ["Price drivers", `${base} What has moved ${pair} in the last 2 weeks? Cover: ${D.focus}. Under 100 words.`]
    ];
    const metas = asks.map(() => ({}));
    const rs = await Promise.allSettled(asks.map((a, i) => llm([{ role: "user", content: a[1] }], { search: true, maxTokens: 900, meta: metas[i] })));
    const notes = rs.map((r, i) => r.status === "fulfilled" ? `- ${asks[i][0]}: ${String(r.value).trim().slice(0, 700)}` : null).filter(Boolean);
    if (!notes.length) throw new Error(String(rs[0].reason && rs[0].reason.message || "Research failed"));
    const seen = new Set(), sources = []; for (const m of metas) for (const x of (m.sources || [])) if (!seen.has(x.url) && sources.length < 5) { seen.add(x.url); sources.push(x); }
    const up = pair === "GBPUSD" ? "GBP gaining on the dollar" : "the dollar gaining on the yen";
    const chair = `You are the currency desk analyst for ${pair}. Today is ${new Date().toUTCString()}.
Official data (calculated, trust it): ${facts.join(" ") || "none available"}
Research notes:
${notes.join("\n")}
Score what is pushing ${pair} over the next 1 to 3 days. Positive means ${pair} rises (${up}), negative means it falls. Each score is from -1 to 1. If facts are missing, use 0 for that part.
Reply with only JSON: {"policy":0,"economy":0,"flows":0,"home_stance":"hawkish|neutral|dovish","us_stance":"hawkish|neutral|dovish","intervention":"none|watch|high","summary":"two short sentences on what the pair wants right now","drivers":["up to 3 short findings"],"confidence":"low|medium|high"}
policy = rate path and central bank gap. economy = inflation, growth, jobs and yield gap. flows = risk sentiment, safe-haven demand, intervention or political risk. intervention only matters for USDJPY.`;
    const o = parseLoose(await llm([{ role: "user", content: chair }], { json: true, maxTokens: 1500 }));
    if (!o || typeof o !== "object") throw new Error("Unreadable driver research");
    const c = v => Math.max(-1, Math.min(1, Number(v) || 0));
    const score = Math.max(-1, Math.min(1, 0.45 * c(o.policy) + 0.3 * c(o.economy) + 0.25 * c(o.flows)));
    const st = v => ["hawkish", "neutral", "dovish"].includes(v) ? v : "neutral";
    return { pair, score, parts: { policy: c(o.policy), economy: c(o.economy), flows: c(o.flows) }, homeStance: st(o.home_stance), usStance: st(o.us_stance),
      intervention: pair === "USDJPY" && ["watch", "high"].includes(o.intervention) ? o.intervention : "none", summary: String(o.summary || "").slice(0, 400),
      drivers: (Array.isArray(o.drivers) ? o.drivers : []).slice(0, 3).map(x => String(x).slice(0, 140)), confidence: ["low", "medium", "high"].includes(o.confidence) ? o.confidence : "low", facts, sources, at: Date.now() };
  });
}


/* ---------- scalping bot: the Expert Advisor on the VPS trades, this server analyses and keeps the settings ---------- */
const BOT_TFS = new Set(["M1", "M5", "M15", "H1", "H4"]), BOT_SYMS = new Set(["XAUUSD", "BTCUSD", "USTEC"]), brokerCs = {};
function brokerGet(sym, tf, maxAgeSec) { const b = brokerCs[sym + "|" + tf]; return b && b.cs.length >= 70 && Date.now() - b.at < maxAgeSec * 1000 ? b.cs : null; }
function brokerPut(sym, tf, rows) {
  if (!BOT_SYMS.has(sym) || !BOT_TFS.has(tf) || !Array.isArray(rows)) return { ok: false, error: "bad symbol, timeframe or rows" };
  const cs = rows.slice(-600).map(r => ({ t: String(r[0]).slice(0, 19).replace("T", " "), o: +r[1], h: +r[2], l: +r[3], c: +r[4] })).filter(c => /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(c.t) && [c.o, c.h, c.l, c.c].every(Number.isFinite) && c.h >= c.l);
  if (cs.length < 70) return { ok: false, error: "need at least 70 good candles, got " + cs.length };
  cs.sort((a, b) => a.t < b.t ? -1 : 1); brokerCs[sym + "|" + tf] = { at: Date.now(), cs }; return { ok: true, n: cs.length };
}
const botState = {}; let botHash = "", botLastSave = 0, botTimer = null;
async function botSave() {
  const b = botState.bot; if (!b || !(E.UPSTASH_URL && E.UPSTASH_TOKEN)) return;
  const txt = JSON.stringify({ cfg: b.cfg, cycles: b.cycles, seen: b.seen, notes: b.notes });
  if (txt === botHash) return;
  const wait = 15000 - (Date.now() - botLastSave);
  if (wait > 0) { if (!botTimer) botTimer = setTimeout(() => { botTimer = null; botSave().catch(() => {}); }, wait); return; }
  botLastSave = Date.now(); botHash = txt;
  try { await upstash(["SET", "chloe3:bot", txt]); } catch { botHash = ""; }
}
const botBias = async pair => { const s = await sentiment(pair === "USTEC" ? "NASDAQ" : pair); return s.score > 0.25 ? "bullish" : s.score < -0.25 ? "bearish" : "neutral"; };
const inBlackout = () => { const n = Date.now(); return !!(calMem && calMem.events && calMem.events.some(x => x.impact === "High" && n > x.t - 10 * 60000 && n < x.t + 10 * 60000)); };

/* ---------- Chloe 3 settings: AI connectors, Google sign-in, signal alerts ---------- */
const C3_AI = [
  { id: "claude", name: "Claude", by: "Anthropic", url: "https://console.anthropic.com/settings/keys" },
  { id: "chatgpt", name: "ChatGPT", by: "OpenAI", url: "https://platform.openai.com/api-keys" },
  { id: "gemini", name: "Gemini", by: "Google", url: "https://aistudio.google.com/apikey" },
  { id: "deepseek", name: "DeepSeek", by: "DeepSeek", url: "https://platform.deepseek.com/api_keys" },
  { id: "grok", name: "Grok", by: "xAI", url: "https://console.x.ai" },
  { id: "mistral", name: "Mistral", by: "Mistral AI", url: "https://console.mistral.ai/api-keys" },
  { id: "groq", name: "Groq", by: "Groq (free tier)", url: "https://console.groq.com/keys" },
  { id: "openrouter", name: "OpenRouter", by: "Many models, one key", url: "https://openrouter.ai/keys" },
];
const C3_OAI = { chatgpt: ["https://api.openai.com/v1/chat/completions", "gpt-4o-mini"], deepseek: ["https://api.deepseek.com/chat/completions", "deepseek-chat"], grok: ["https://api.x.ai/v1/chat/completions", "grok-3-mini"], mistral: ["https://api.mistral.ai/v1/chat/completions", "mistral-small-latest"], groq: ["https://api.groq.com/openai/v1/chat/completions", "llama-3.1-8b-instant"], openrouter: ["https://openrouter.ai/api/v1/chat/completions", "openai/gpt-4o-mini"] };
let c3Cfg = null;
async function c3CfgGet() {
  if (c3Cfg) return c3Cfg;
  let v = null; if (E.UPSTASH_URL && E.UPSTASH_TOKEN) { try { const r = await upstash(["GET", "chloe3:cfg"]); if (r) v = JSON.parse(r); } catch {} }
  c3Cfg = Object.assign({ keys: {}, ai: "", user: null, alerts: { on: false, hook: "", min: 70 } }, v || {});
  return c3Cfg;
}
async function c3CfgSave() { if (E.UPSTASH_URL && E.UPSTASH_TOKEN) { try { await upstash(["SET", "chloe3:cfg", JSON.stringify(c3Cfg)]); } catch {} } }
const mask = k => (k ? "…" + String(k).slice(-4) : "");
async function c3SettingsView() {
  const c = await c3CfgGet();
  return { providers: C3_AI.map(p => ({ id: p.id, name: p.name, by: p.by, url: p.url, connected: !!c.keys[p.id], hint: mask(c.keys[p.id]) })), ai: c.ai, google: { clientId: E.GOOGLE_CLIENT_ID || "", user: c.user }, alerts: c.alerts, persistent: !!(E.UPSTASH_URL && E.UPSTASH_TOKEN), tvKey: !!E.TV_KEY };
}
async function c3Post(url, headers, body) {
  const r = await fetch(url, { method: "POST", headers: Object.assign({ "content-type": "application/json" }, headers), body: JSON.stringify(body), signal: AbortSignal.timeout(25000) });
  let j = null; try { j = await r.json(); } catch {}
  if (!r.ok) { const m = j && (j.error && (j.error.message || j.error) || j.message); throw new Error((m ? String(m) : "HTTP " + r.status).slice(0, 160)); }
  return j;
}
async function c3Ask(id, prompt, maxTok) {
  const c = await c3CfgGet(), key = c.keys[id]; if (!key) throw new Error("No key saved");
  maxTok = maxTok || 40;
  if (id === "claude") { const j = await c3Post("https://api.anthropic.com/v1/messages", { "x-api-key": key, "anthropic-version": "2023-06-01" }, { model: "claude-haiku-5-5", max_tokens: maxTok, messages: [{ role: "user", content: prompt }] }); return (j.content && j.content[0] && j.content[0].text) || ""; }
  if (id === "gemini") { const j = await c3Post(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${encodeURIComponent(key)}`, {}, { contents: [{ parts: [{ text: prompt }] }], generationConfig: { maxOutputTokens: maxTok } }); return (j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts[0].text) || ""; }
  const o = C3_OAI[id]; if (!o) throw new Error("Unknown provider");
  const j = await c3Post(o[0], { authorization: "Bearer " + key }, { model: o[1], max_tokens: maxTok, messages: [{ role: "user", content: prompt }] });
  return (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || "";
}

/* ---------- Chloe 3: small key/value store (backtest log, paper account, Trinity history) ---------- */
const C3_KV = new Map(), C3_KV_KEYS = ["bt", "paper", "trinity"];
async function c3Kv(req, res, u) {
  const k = u.searchParams.get("k") || "";
  if (!C3_KV_KEYS.includes(k)) throw new Error("Unknown store");
  if (req.method === "GET") {
    let v = C3_KV.get(k);
    if (v === undefined && E.UPSTASH_URL && E.UPSTASH_TOKEN) { try { const r = await upstash(["GET", "chloe3:kv:" + k]); v = r ? JSON.parse(r) : null; } catch { v = null; } }
    if (v !== undefined && v !== null) C3_KV.set(k, v);
    return send(res, 200, { v: v === undefined ? null : v, persistent: !!(E.UPSTASH_URL && E.UPSTASH_TOKEN) });
  }
  const b = await readBody(req, 400000), txt = JSON.stringify(b.v === undefined ? null : b.v);
  if (txt.length > 380000) throw new Error("Too much data to save");
  C3_KV.set(k, b.v);
  if (E.UPSTASH_URL && E.UPSTASH_TOKEN) { try { await upstash(["SET", "chloe3:kv:" + k, txt]); } catch {} }
  return send(res, 200, { ok: true });
}

/* ---------- Chloe 3: Trinity, one brain made of every connected AI ---------- */
const TR_ORDER = ["claude", "gemini", "chatgpt", "deepseek", "grok", "mistral", "groq", "openrouter"];
function trJson(t) { const m = /\{[\s\S]*\}/.exec(String(t || "")); if (!m) return null; try { return JSON.parse(m[0]); } catch { try { return JSON.parse(m[0].replace(/,\s*([}\]])/g, "$1")); } catch { return null; } } }
const trNum = v => { const n = typeof v === "number" ? v : parseFloat(String(v == null ? "" : v).replace(/[^0-9.\-]/g, "")); return Number.isFinite(n) ? n : null; };
const trBias = v => { const t = String(v || "").toUpperCase(); return t.indexOf("BUY") === 0 || t === "LONG" ? "BUY" : t.indexOf("SELL") === 0 || t === "SHORT" ? "SELL" : "WAIT"; };
const trTxt = (v, n) => (Array.isArray(v) ? v.join(" ") : String(v == null ? "" : v)).replace(/\s+/g, " ").trim().slice(0, n || 400);
const trMed = a => { a = a.filter(x => x != null).sort((x, y) => x - y); return a.length ? (a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2) : null; };
async function c3Trinity(b) {
  const c = await c3CfgGet(), ids = TR_ORDER.filter(id => c.keys[id]);
  const sym = String(b.sym || "").slice(0, 20), name = String(b.name || sym).slice(0, 60), ctx = String(b.context || "").slice(0, 24000), q = String(b.question || "").slice(0, 300);
  if (!ctx) throw new Error("No market data was sent");
  const memberPrompt = `You are one analyst on a panel of independent AI analysts reviewing ${name} (${sym}). Use ONLY the data below. Do not invent prices, news or numbers.\n\n${ctx}\n\n${q ? "The trader also asks: " + q + "\n\n" : ""}Reply with ONE JSON object and nothing else, in exactly this shape:\n{"bias":"BUY"|"SELL"|"WAIT","confidence":0-100,"likely":"what is likely to happen next and over what time, 1-2 sentences","why":"the main reasons in 2-4 short sentences, naming the levels, trend, news or events you used","action":"what the trader should do now, 1-2 sentences","entry":number or null,"stop":number or null,"target":number or null,"risks":"what would prove you wrong"}\nRules: choose WAIT when there is no clear edge. If you choose BUY or SELL, entry, stop and target must be price levels in the same units as the data and the stop must be on the losing side. Confidence is how sure you are, not a win rate.`;
  const t0 = Date.now();
  const members = await Promise.all(ids.map(async id => {
    const t1 = Date.now(), nm = (C3_AI.find(x => x.id === id) || {}).name || id;
    try { const raw = await c3Ask(id, memberPrompt, 800), j = trJson(raw); if (!j) throw new Error("The answer was not in the expected format"); return { id, name: nm, ok: true, ms: Date.now() - t1, bias: trBias(j.bias), conf: Math.max(0, Math.min(100, Math.round(trNum(j.confidence) || 0))), likely: trTxt(j.likely, 400), why: trTxt(j.why, 600), action: trTxt(j.action, 400), entry: trNum(j.entry), stop: trNum(j.stop), target: trNum(j.target), risks: trTxt(j.risks, 400) }; }
    catch (e) { return { id, name: nm, ok: false, ms: Date.now() - t1, error: String(e.message || e).slice(0, 140) }; }
  }));
  const rules = null;
  const ok = members.filter(m => m.ok), voters = rules ? ok.concat([rules]) : ok;
  if (!voters.length) throw new Error(ids.length ? "None of your AIs answered. " + members.map(m => m.name + ": " + m.error).join(" | ") : "No AI is connected yet. Add a key in Settings, AI connectors.");
  const votes = { BUY: 0, SELL: 0, WAIT: 0 }; voters.forEach(m => { votes[m.bias]++; });
  const top = ["BUY", "SELL", "WAIT"].sort((x, y) => votes[y] - votes[x]), lead = top[0], tie = votes[top[0]] === votes[top[1]];
  const bias = !tie && votes[lead] * 2 > voters.length ? lead : "WAIT";
  const side = voters.filter(m => m.bias === bias), conf = side.length ? Math.round(side.reduce((a, m) => a + m.conf, 0) / side.length) : 0;
  const lv = bias === "WAIT" ? { entry: null, stop: null, target: null } : { entry: trMed(side.map(m => m.entry)), stop: trMed(side.map(m => m.stop)), target: trMed(side.map(m => m.target)) };
  const consensus = { bias, votes, agree: bias === "WAIT" ? votes.WAIT : votes[bias], total: voters.length, conf: bias === "WAIT" ? 0 : conf, ...lv };
  // the chairman writes the final brief from what every member said
  let brief = null, chair = null;
  const cid = ids.find(id => ok.some(m => m.id === id));
  if (cid) {
    const sm = voters.map(m => `- ${m.name}: ${m.bias}, confidence ${m.conf}. ${m.likely ? "Likely: " + m.likely + " " : ""}${m.why ? "Why: " + m.why + " " : ""}${m.action ? "Action: " + m.action + " " : ""}${m.risks ? "Risks: " + m.risks : ""}${m.entry != null ? ` Levels: entry ${m.entry}, stop ${m.stop}, target ${m.target}.` : ""}`).join("\n");
    const cp = `You are the chairman of Trinity, a panel of AI analysts looking at ${name} (${sym}). The panel voted ${votes.BUY} BUY, ${votes.SELL} SELL, ${votes.WAIT} WAIT, so the panel's call is ${bias}. Write the final brief for the trader using only the panel's reasoning and the market data summary below. Do not invent numbers.\n\nMARKET DATA SUMMARY:\n${ctx.slice(0, 5000)}\n\nPANEL:\n${sm}\n\nReply with ONE JSON object and nothing else:\n{"headline":"one plain sentence with the call","likely":"what is likely to happen and when, 2-3 sentences","why":["3 to 5 short reasons"],"action":["2 to 4 clear steps for the trader, including where to be wrong"],"watch":["2 to 3 things that would change the call"],"disagreement":"where the analysts differ, or empty"}\nKeep every item short and in plain words.`;
    try { const raw = await c3Ask(cid, cp, 900), j = trJson(raw); if (j) { const arr = v => (Array.isArray(v) ? v : v ? [v] : []).map(x => trTxt(x, 260)).filter(Boolean).slice(0, 6); brief = { headline: trTxt(j.headline, 260), likely: trTxt(j.likely, 600), why: arr(j.why), action: arr(j.action), watch: arr(j.watch), disagreement: trTxt(j.disagreement, 300) }; chair = (C3_AI.find(x => x.id === cid) || {}).name || cid; } } catch (e) {}
  }
  return { sym, name, at: Date.now(), ms: Date.now() - t0, members: members.concat(rules ? [rules] : []), consensus, brief, chair };
}
async function c3Settings(req, res, u) {
  const p = u.pathname, c = await c3CfgGet();
  if (p === "/api/c3/settings" && req.method === "GET") return send(res, 200, await c3SettingsView());
  if (p === "/api/c3/settings" && req.method === "PUT") {
    const b = await readBody(req, 20000);
    if (b.key && C3_AI.some(x => x.id === b.key.id)) { const k = String(b.key.key || "").trim().slice(0, 300); if (k) c.keys[b.key.id] = k; else delete c.keys[b.key.id]; if (c.ai === b.key.id && !k) c.ai = ""; if (k && !c.ai) c.ai = b.key.id; }
    if (typeof b.ai === "string" && (b.ai === "" || c.keys[b.ai])) c.ai = b.ai;
    if (b.alerts) { const a = b.alerts; if (typeof a.on === "boolean") c.alerts.on = a.on; if (typeof a.hook === "string") { const h = a.hook.trim().slice(0, 300); if (h && !/^https:\/\//.test(h)) throw new Error("The webhook must start with https://"); c.alerts.hook = h; } if (a.min != null) c.alerts.min = Math.max(40, Math.min(95, +a.min || 70)); }
    await c3CfgSave(); return send(res, 200, await c3SettingsView());
  }
  if (p === "/api/c3/test" && req.method === "POST") {
    const b = await readBody(req, 2000); const t0 = Date.now();
    try { const a = await c3Ask(String(b.id), "Reply with the single word: ready", 20); return send(res, 200, { ok: true, ms: Date.now() - t0, reply: String(a).slice(0, 60) }); }
    catch (e) { return send(res, 200, { ok: false, error: e.message }); }
  }
  if (p === "/api/c3/google" && req.method === "POST") {
    if (!E.GOOGLE_CLIENT_ID) throw new Error("GOOGLE_CLIENT_ID is not set on the server");
    const b = await readBody(req, 8000), j = await getJson("https://oauth2.googleapis.com/tokeninfo?id_token=" + encodeURIComponent(String(b.credential || "")));
    if (!j || j.aud !== E.GOOGLE_CLIENT_ID || !j.email) throw new Error("Google sign-in could not be verified");
    c.user = { email: String(j.email), name: String(j.name || j.email), picture: String(j.picture || "") }; await c3CfgSave(); return send(res, 200, await c3SettingsView());
  }
  if (p === "/api/c3/google/out" && req.method === "POST") { c.user = null; await c3CfgSave(); return send(res, 200, await c3SettingsView()); }
  if (p === "/api/c3/alert-test" && req.method === "POST") { await c3Alert({ sym: "TEST", dir: "BUY", entry: 0, sl: 0, tp: 0, score: 99, test: true }, true); return send(res, 200, { ok: true }); }
}
let c3AlertAt = 0;
async function c3Alert(sig, force) {
  const c = await c3CfgGet(), a = c.alerts; if (!force && (!a.on || !a.hook || !c.user)) return; if (!a.hook) throw new Error("Paste your Zapier webhook first");
  if (!force && (sig.score < a.min)) return;
  const d = sig.sym === "BTCUSD" ? 2 : 2, f = v => (+v).toFixed(d);
  const subject = sig.test ? "Chloe 3 test alert" : `Chloe 3: ${sig.dir} ${sig.sym} (score ${sig.score})`;
  const text = sig.test ? "This is a test. Alerts are connected." : `${sig.dir} ${sig.sym}\nEntry ${f(sig.entry)}\nStop ${f(sig.sl)}\nTarget ${f(sig.tp)}\nScore ${sig.score}\nThis is a signal, not advice. Check the chart and size your own risk.`;
  const r = await fetch(a.hook, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: (c.user && c.user.email) || "", subject, text, symbol: sig.sym, direction: sig.dir, entry: sig.entry, stop: sig.sl, target: sig.tp, score: sig.score, at: new Date().toISOString() }), signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error("Webhook answered " + r.status);
}
const BOT = require("./bot.js")({ state: botState, saveState: botSave, telegram: () => {}, E, ENV: E, brokerGet, biasFor: botBias, inBlackout, paused: () => false, feedInfo: () => feedInfo(), onSignal: sg => { c3Alert(sg).catch(e => console.log("alert: " + e.message)); } });
BOT.init();

/* ---------- free price feed: keeps the analysts and the Proof scoring running when the Expert Advisor is not connected ---------- */
const FEED = { XAUUSD: { yahoo: "GC=F", label: "Yahoo gold futures" }, USTEC: { yahoo: "NQ=F", label: "Yahoo Nasdaq futures" }, BTCUSD: { kraken: "XBTUSD", label: "Kraken Bitcoin" } };
const YI = { M1: ["1m", "1d"], M5: ["5m", "5d"], H1: ["60m", "1mo"] }, KI = { M1: 1, M5: 5, H1: 60 }, feedState = {}, feedLast = {};
const feedTime = ms => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
async function feedFetch(sym, tf) {
  const f = FEED[sym], UA = { headers: { "user-agent": "Mozilla/5.0 (compatible; Chloe2/1.0)", accept: "application/json" } };
  let out = [];
  if (f.kraken) {
    const j = await getJson(`https://api.kraken.com/0/public/OHLC?pair=${f.kraken}&interval=${KI[tf]}`, UA);
    if (j.error && j.error.length) throw new Error("Kraken: " + String(j.error[0]).slice(0, 60));
    const key = Object.keys(j.result || {}).find(k => k !== "last"), rows = key ? j.result[key] : [];
    out = rows.map(r => ({ t: feedTime(r[0] * 1000), o: +r[1], h: +r[2], l: +r[3], c: +r[4] }));
  } else {
    const [iv, rg] = YI[tf], j = await getJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(f.yahoo)}?interval=${iv}&range=${rg}`, UA);
    const r = j && j.chart && j.chart.result && j.chart.result[0]; if (!r || !r.timestamp) throw new Error("Yahoo sent no candles for " + f.yahoo);
    const q = r.indicators.quote[0];
    r.timestamp.forEach((t, i) => { if ([q.open[i], q.high[i], q.low[i], q.close[i]].every(x => typeof x === "number")) out.push({ t: feedTime(t * 1000), o: q.open[i], h: q.high[i], l: q.low[i], c: q.close[i] }); });
  }
  out.sort((a, b) => a.t < b.t ? -1 : 1);
  return out.slice(-600);
}
const eaFresh = k => { const b = brokerCs[k]; return !!(b && b.src !== "feed" && Date.now() - b.at < 90000); };
function feedInfo() {
  const o = {};
  for (const sym of Object.keys(FEED)) {
    const b = brokerCs[sym + "|M1"], st = feedState[sym] || {};
    o[sym] = { source: b ? (b.src === "feed" ? FEED[sym].label : "Expert Advisor") : "none yet", ageSec: b ? Math.round((Date.now() - b.at) / 1000) : null, err: st.err || "", lastCandle: b && b.cs.length ? b.cs[b.cs.length - 1].t : "" };
  }
  return o;
}
let feedBusy = false;
async function feedTick() {
  if (feedBusy) return; feedBusy = true;
  try {
    for (const sym of Object.keys(FEED)) for (const tf of ["M1", "M5", "H1"]) {
      const k = sym + "|" + tf, every = { M1: 30, M5: 120, H1: 600 }[tf] * 1000;
      if (Date.now() - (feedLast[k] || 0) < every) continue; feedLast[k] = Date.now();
      if (eaFresh(k)) continue;
      try { const cs = await feedFetch(sym, tf); if (cs.length < 70) throw new Error("only " + cs.length + " candles (market closed?)"); brokerCs[k] = { at: Date.now(), cs, src: "feed" }; feedState[sym] = Object.assign(feedState[sym] || {}, { err: "" }); }
      catch (e) { feedState[sym] = Object.assign(feedState[sym] || {}, { err: String(e.message || e).slice(0, 110) }); }
    }
    try { await BOT.tick(); } catch (e) { console.log("tick: " + e.message); }
  } finally { feedBusy = false; }
}
setInterval(feedTick, 15000); setTimeout(feedTick, 8000);
(async () => {
  if (E.UPSTASH_URL && E.UPSTASH_TOKEN) { try { const r = await upstash(["GET", "chloe3:bot"]); if (r) { const o = JSON.parse(r); botState.bot = { cfg: o.cfg || {}, cycles: o.cycles || [], seen: o.seen || [], notes: o.notes || {} }; BOT.init(); } } catch {} }
  if (E.EA_KEY) setInterval(() => { calendar().catch(() => {}); }, 30 * 60000), calendar().catch(() => {});
})();
async function eaRoute(req, res, p) {
  let b = null; try { b = await readBody(req, 600000); } catch {}
  if (!E.EA_KEY || !b || !b.key || !same(b.key, E.EA_KEY)) return send(res, 403, "DENIED", "text/plain");
  if (p === "/ea/candles") return send(res, 200, brokerPut(String(b.sym || "").toUpperCase(), String(b.tf || "").toUpperCase(), b.rows));
  try { BOT.ingest(b); } catch (e) { console.log("bot ingest: " + e.message); }
  let text = "OK"; try { text += "\n" + (await BOT.lines()).join("\n"); } catch (e) { console.log("bot lines: " + e.message); }
  botSave().catch(() => {});
  return send(res, 200, text, "text/plain");
}


/* ---------- TradingView alerts: the indicator sends each setup here, the app adds it to the Log ---------- */
const tvMem = { list: [], loaded: false };
async function tvLoad() { if (tvMem.loaded) return; tvMem.loaded = true; if (E.UPSTASH_URL && E.UPSTASH_TOKEN) { try { const r = await upstash(["GET", "chloe3:tv"]); const a = r ? JSON.parse(r) : []; if (Array.isArray(a)) tvMem.list = a; } catch {} } }
const TV_MAP = { XAUUSD: "XAUUSD", GOLD: "XAUUSD", XAUUSDM: "XAUUSD", BTCUSD: "BTCUSD", BTCUSDT: "BTCUSD", XBTUSD: "BTCUSD", NAS100: "NASDAQ", US100: "NASDAQ", USTEC: "NASDAQ", NDX: "NASDAQ", NQ1: "NASDAQ", NQ: "NASDAQ", NASDAQ: "NASDAQ", USDCAD: "USDCAD", USDJPY: "USDJPY", AUDUSD: "AUDUSD" };
async function tvRoute(req, res) {
  let raw = ""; try { raw = await new Promise((ok, no) => { const ch = []; let n = 0; req.on("data", c => { n += c.length; if (n > 20000) { no(new Error("big")); req.destroy(); } else ch.push(c); }); req.on("end", () => ok(Buffer.concat(ch).toString("utf8"))); req.on("error", no); }); } catch {}
  let b = null; try { b = JSON.parse(raw); } catch {}
  const q = new URL(req.url, "http://x").searchParams.get("key");
  if (!E.TV_KEY || !same((b && b.key) || q || "", E.TV_KEY)) return send(res, 403, "DENIED", "text/plain");
  if (!b || typeof b !== "object") return send(res, 400, "Alert message must be JSON", "text/plain");
  await tvLoad();
  const base = String(b.pair || b.ticker || "").toUpperCase().replace(/^.*:/, "").replace(/[^A-Z0-9]/g, ""), pair = TV_MAP[base] || TV_MAP[base.replace(/(M|PRO|RAW)$/, "")];
  const dir = String(b.dir || b.side || "").toUpperCase(), entry = +b.entry, sl = +b.sl, tp = +b.tp;
  if (!pair) return send(res, 400, "Unknown pair " + base, "text/plain");
  if (dir !== "BUY" && dir !== "SELL") return send(res, 400, "dir must be BUY or SELL", "text/plain");
  if (!(entry > 0 && sl > 0 && tp > 0)) return send(res, 400, "entry, sl and tp must be numbers", "text/plain");
  if ((dir === "BUY" && !(sl < entry && tp > entry)) || (dir === "SELL" && !(sl > entry && tp < entry))) return send(res, 400, "stop and target are on the wrong side of the entry", "text/plain");
  const id = "tv" + pair + dir + Math.round(entry * 1000) + "_" + (+b.t || Math.floor(Date.now() / 600000));
  if (tvMem.list.some(x => x.id === id)) return send(res, 200, "DUPLICATE", "text/plain");
  const rr = Math.abs(tp - entry) / Math.abs(entry - sl), score = Math.max(0, Math.min(8, Math.round(+b.score || 0)));
  tvMem.list.unshift({ id, ts: Date.now(), pair, dir, entry, sl, tp, rr: +rr.toFixed(2), score, tf: String(b.tf || "").slice(0, 8), note: String(b.note || "").slice(0, 120) });
  tvMem.list = tvMem.list.slice(0, 100);
  if (E.UPSTASH_URL && E.UPSTASH_TOKEN) upstash(["SET", "chloe3:tv", JSON.stringify(tvMem.list)]).catch(() => {});
  return send(res, 200, "OK", "text/plain");
}

/* ---------- relative strength: which pair and which currency is outperforming ---------- */
const PERF = { XAUUSD: "XAU/USD", BTCUSD: "BTC/USD", NASDAQ: "QQQ" };
const perf = { at: 0, data: {}, running: false, err: "" };
const sleep = ms => new Promise(r => setTimeout(r, ms));
function perfMetrics(cl) {
  const n = cl.length; if (n < 30) return null;
  const ema = p => { const k = 2 / (p + 1); let e = cl[0]; for (let i = 1; i < n; i++) e = cl[i] * k + e * (1 - k); return e; };
  const e20 = ema(20), e50 = n >= 50 ? ema(50) : null, last = cl[n - 1], pc = (a, b) => (a / b - 1) * 100;
  let g = 0, l = 0; for (let i = n - 14; i < n; i++) { const d = cl[i] - cl[i - 1]; if (d > 0) g += d; else l -= d; }
  const rsi = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  let vs = 0; for (let i = n - 14; i < n; i++) vs += Math.abs(pc(cl[i], cl[i - 1])); const vol = vs / 14;
  const trend = last > e20 && (e50 === null || e20 > e50) ? "up" : last < e20 && (e50 === null || e20 < e50) ? "down" : "mixed";
  const r5 = pc(last, cl[n - 6]);
  return { px: last, last, ret1: pc(last, cl[n - 2]), ret5: r5, ret20: pc(last, cl[n - 21]), rsi: Math.round(rsi), trend, e20, e50, vol, z5: vol > 0 ? r5 / (vol * Math.sqrt(5)) : 0 };
}
async function perfRun() {
  if (perf.running) return; perf.running = true; perf.err = "";
  try {
    for (const [k, sym] of Object.entries(PERF)) {
      if (perf.data[k] && Date.now() - perf.data[k].at < 3 * 3600000) continue;
      let rows = null;
      for (let t = 0; t < 3 && !rows; t++) { try { rows = await series(sym, "1day", 70); } catch (e) { perf.err = scrub(String(e && e.message || e)).slice(0, 100); if (/not set/.test(perf.err)) return; await sleep(20000); } }
      if (rows && rows.length >= 30) { const m = perfMetrics(rows.map(r => r.c)); if (m) { perf.data[k] = Object.assign(m, { at: Date.now() }); perf.err = ""; } }
      await sleep(8000);   // the free Twelve Data plan allows about 8 requests a minute
    }
    perf.at = Date.now();
  } finally { perf.running = false; }
}

/* ---------- live Nasdaq-100 price (no typing): broker feed is used first by the app, this is the fallback ---------- */
const ndxMem = { at: 0, price: 0, src: "", t: 0, err: "" };
async function ndxQuote() {
  if (ndxMem.price && Date.now() - ndxMem.at < 20000) return ndxMem;
  const UA = { headers: { "user-agent": "Mozilla/5.0 (compatible; Chloe2/1.0)", accept: "application/json" } };
  const yahoo = (sym, label) => async () => {
    const j = await getJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=1m&range=1d`, UA);
    const m = j && j.chart && j.chart.result && j.chart.result[0] && j.chart.result[0].meta, p = m && +m.regularMarketPrice;
    if (!(p > 1000)) throw new Error("no price from Yahoo " + sym);
    return { price: p, src: label, t: (m.regularMarketTime || 0) * 1000 };
  };
  const stooq = async () => {
    const r = await fetch("https://stooq.com/q/l/?s=%5Endx&f=sd2t2c&h&e=csv", UA), t = await r.text(), row = t.trim().split(/\r?\n/)[1] || "", c = row.split(","), p = parseFloat(c[3]);
    if (!(p > 1000)) throw new Error("no price from Stooq");
    return { price: p, src: "Stooq NDX", t: Date.parse(`${c[1]}T${c[2]}Z`) || Date.now() };
  };
  let err = "";
  for (const f of [yahoo("^NDX", "Yahoo Nasdaq-100"), yahoo("NQ=F", "Yahoo Nasdaq futures"), stooq]) {
    try { const q = await f(); Object.assign(ndxMem, q, { at: Date.now(), err: "" }); return ndxMem; } catch (e) { err += (err ? "; " : "") + e.message; }
  }
  ndxMem.err = err; throw new Error("Could not get a live Nasdaq price (" + err.slice(0, 120) + ")");
}

/* ---------- before-the-news lean: maths on official data, no waiting for the release ---------- */
const mean = a => a.reduce((s, x) => s + x, 0) / (a.length || 1);
const stdv = a => { const m = mean(a); return Math.sqrt(mean(a.map(x => (x - m) ** 2))); };
const th = x => Math.tanh(x);
const pnum = s => { const m = String(s || "").replace(/,/g, "").match(/(-?\d+(?:\.\d+)?)\s*([KMB%])?/i); if (!m) return null; let v = +m[1]; const u = (m[2] || "").toUpperCase(); if (u === "M") v *= 1000; if (u === "B") v *= 1e6; return v; };
const edge = { at: 0, sig: null, events: [], err: "" };
async function edgeSignals() {
  const [claims, pay, ur, cpi, core, oil, be, ret, d2, dff, d10] = await Promise.all([["ICSA", 10], ["PAYEMS", 9], ["UNRATE", 6], ["CPIAUCSL", 9], ["CPILFESL", 9], ["DCOILWTICO", 30], ["T10YIE", 30], ["RSAFS", 8], ["DGS2", 8], ["DFF", 3], ["DGS10", 8]].map(([id, n]) => fredLatest(id, n)));
  const S = {}, T = {};   // S: z scores (positive = good for the US dollar), T: plain-words facts
  if (claims.length >= 8) { const a = mean(claims.slice(0, 4).map(x => x.v)), p = mean(claims.slice(4, 8).map(x => x.v)); S.claims = -th((a / p - 1) / 0.04); T.claims = `Jobless claims 4-week average ${Math.round(a / 1000)}K against ${Math.round(p / 1000)}K the four weeks before (${a < p ? "falling, stronger jobs" : "rising, weaker jobs"})`; S.claimsK = a / 1000; }
  if (pay.length >= 8) { const ch = []; for (let i = 0; i < pay.length - 1; i++) ch.push(pay[i].v - pay[i + 1].v); const r3 = mean(ch.slice(0, 3)), p3 = mean(ch.slice(3, 6)), sd = Math.max(stdv(ch.slice(0, 6)), 40); S.job = th((r3 - p3) / sd); S.nfpTrend = r3; S.nfpSd = sd; T.job = `Payroll growth averaged ${Math.round(r3)}K a month over the last 3 months against ${Math.round(p3)}K the 3 before`; }
  if (ur.length >= 4) { S.ur = -th((ur[0].v - ur[3].v) / 0.2); S.urNow = ur[0].v; T.ur = `Unemployment rate ${ur[0].v}% against ${ur[3].v}% three months ago`; }
  const mm = a => { const o = []; for (let i = 0; i < a.length - 1; i++) o.push((a[i].v / a[i + 1].v - 1) * 100); return o; };
  if (cpi.length >= 8) { const m = mm(cpi), r3 = mean(m.slice(0, 3)), p3 = mean(m.slice(3, 6)); S.cpi = th((r3 - p3) / 0.1); S.cpiTrend = r3; T.cpi = `Consumer prices rose ${r3.toFixed(2)}% a month on average over the last 3 months against ${p3.toFixed(2)}% before`; }
  if (core.length >= 8) { const m = mm(core); S.coreTrend = mean(m.slice(0, 3)); }
  if (oil.length >= 21) { const c = oil[0].v / oil[20].v - 1; S.oil = th(c / 0.08); T.oil = `Oil is ${(c * 100).toFixed(1)}% over about a month (feeds into petrol prices and headline inflation)`; }
  if (be.length >= 21) { const c = be[0].v - be[20].v; S.be = th(c / 0.12); T.be = `10-year inflation expectations moved ${c >= 0 ? "+" : ""}${c.toFixed(2)} points in a month`; }
  if (ret.length >= 7) { const m = mm(ret), r3 = mean(m.slice(0, 3)), p3 = mean(m.slice(3, 6)); S.ret = th((r3 - p3) / 0.4); T.ret = `Retail sales growth ${r3.toFixed(2)}% a month over 3 months against ${p3.toFixed(2)}% before`; }
  if (d2.length >= 5 && dff.length) { const sp = d2[0].v - dff[0].v; S.rates = 0.6 * th(sp / 0.5) + 0.4 * th((d2[0].v - d2[4].v) / 0.15); T.rates = `2-year yield ${d2[0].v}% against the Fed funds rate ${dff[0].v}% (${sp > 0 ? "markets price hikes or no cuts" : "markets price cuts"}), moved ${(d2[0].v - d2[4].v).toFixed(2)} in 5 days`; }
  return { S, T };
}
const cat = t => /Unemployment Claims|Jobless/i.test(t) ? "claims" : /Unemployment Rate/i.test(t) ? "ur" : /Non-Farm|Nonfarm|Employment Change|Payroll|ADP/i.test(t) ? "nfp" : /CPI|PPI|PCE|Inflation|Price Index/i.test(t) ? "infl" : /Retail Sales/i.test(t) ? "retail" : /GDP/i.test(t) ? "gdp" : /FOMC|Rate Decision|Interest Rate|Cash Rate|OCR|Overnight Rate|Rate Statement|Press Conference|Fed Chair|Speaks/i.test(t) ? "rates" : "other";
const BETA = {   // how each pair moves when the data is US-dollar positive (+1 = fully)
  jobs: { XAUUSD: -0.8, BTCUSD: -0.4, NASDAQ: -0.3 },
  infl: { XAUUSD: -0.8, BTCUSD: -0.5, NASDAQ: -0.6 },
  rates: { XAUUSD: -0.8, BTCUSD: -0.5, NASDAQ: -0.6 },
  growth: { XAUUSD: -0.6, BTCUSD: -0.2, NASDAQ: 0 }
};
function eventLean(ev, G) {
  const S = G.S, T = G.T, c = cat(ev.title), f = pnum(ev.forecast), p = pnum(ev.previous), parts = [];
  const add = (key, w, label, z) => { if (Number.isFinite(z)) parts.push({ w, z, label }); };
  let L = null, kind = null, conf = "Medium";
  if (ev.cur === "USD" && c !== "other") {
    if (c === "nfp") { kind = "jobs"; add("job", 0.35, T.job, S.job); add("claims", 0.2, T.claims, S.claims); add("ur", 0.15, T.ur, S.ur);
      if (f != null && S.nfpTrend != null) { const z = -th((f - S.nfpTrend) / S.nfpSd); add("bar", 0.3, `Forecast ${Math.round(f)}K against a recent trend of ${Math.round(S.nfpTrend)}K, so the bar is ${f > S.nfpTrend ? "high (misses are easier)" : "low (beats are easier)"}`, z); } }
    else if (c === "ur") { kind = "jobs"; add("ur", 0.35, T.ur, S.ur); add("claims", 0.25, T.claims, S.claims); add("job", 0.1, T.job, S.job);
      if (f != null && S.urNow != null) add("bar", 0.3, `Forecast ${f}% against ${S.urNow}% now, so the bar is ${f > S.urNow ? "low (a lower reading is easier)" : "high"}`, th((f - S.urNow) / 0.15)); }
    else if (c === "claims") { kind = "jobs"; add("claims", 0.45, T.claims, S.claims); add("job", 0.25, T.job, S.job);
      if (f != null && S.claimsK) add("bar", 0.3, `Forecast ${Math.round(f)}K against a recent average of ${Math.round(S.claimsK)}K`, th((f - S.claimsK) / (0.05 * S.claimsK))); }
    else if (c === "infl") { kind = "infl"; add("cpi", 0.3, T.cpi, S.cpi); add("oil", 0.25, T.oil, S.oil); add("be", 0.15, T.be, S.be);
      const core = /Core/i.test(ev.title), tr = core ? S.coreTrend : S.cpiTrend;
      if (f != null && tr != null && Math.abs(f) < 5) add("bar", 0.3, `Forecast ${f}% against a recent monthly average of ${tr.toFixed(2)}%, so the bar is ${f > tr ? "high" : "low"}`, -th((f - tr) / 0.1)); }
    else if (c === "retail") { kind = "growth"; add("ret", 0.5, T.ret, S.ret); add("claims", 0.3, T.claims, S.claims); add("oil", 0.2, T.oil, S.oil); }
    else if (c === "gdp") { kind = "growth"; add("ret", 0.4, T.ret, S.ret); add("job", 0.3, T.job, S.job); add("claims", 0.3, T.claims, S.claims); conf = "Low"; }
    else if (c === "rates") { kind = "rates"; add("cpi", 0.4, T.cpi, S.cpi); add("job", 0.3, T.job, S.job); add("rates", 0.3, T.rates, S.rates); conf = "Low"; }
  } else if (c !== "other" && f != null && p != null && !(ev.cur === "USD")) {   // other countries: no official data feed, only the consensus bar
    kind = "fx"; conf = "Low"; const sign = (c === "ur" || c === "claims") ? 1 : -1, d = (f - p) / Math.max(Math.abs(p), 0.5);
    add("bar", 1, `Forecast ${ev.forecast} against ${ev.previous} last time: the consensus already expects ${d > 0 ? "an increase" : d < 0 ? "a fall" : "no change"}, and releases tend to land back near the trend`, sign * th(d / 0.25) * 0.6);
  }
  if (!parts.length) return null;
  const W = parts.reduce((s, x) => s + x.w, 0); L = parts.reduce((s, x) => s + x.w * x.z, 0) / W;
  const agree = parts.filter(x => Math.sign(x.z) === Math.sign(L) && Math.abs(x.z) > 0.1).length;
  if (conf !== "Low") conf = agree >= 3 && Math.abs(L) > 0.3 ? "High" : agree >= 2 ? "Medium" : "Low";
  const pairs = {}, set = (k, v) => { pairs[k] = Math.max(-1, Math.min(1, v)); };
  if (ev.cur === "USD" && BETA[kind]) for (const k in BETA[kind]) set(k, L * BETA[kind][k]);
  else return null;
  return { L, conf, kind, parts: parts.map(x => ({ w: x.w, z: +x.z.toFixed(2), text: x.label })), pairs };
}
async function newsEdge() {
  if (edge.sig && Date.now() - edge.at < 2 * 3600000) return edge.out;
  const cal = await calendar(), G = await edgeSignals(), now = Date.now(), evs = [];
  for (const ev of cal.events) {
    if (ev.impact === "Low") continue;
    if (ev.t < now - 30 * 60000 || ev.t > now + 5 * 86400000) continue;
    let lean = null; try { lean = eventLean(ev, G); } catch {}
    if (lean) evs.push({ title: ev.title, cur: ev.cur, t: ev.t, impact: ev.impact, forecast: ev.forecast, previous: ev.previous, lean });
  }
  const out = { at: now, events: evs.slice(0, 40), facts: G.T, note: "A lean, not a forecast: it is built from official data trends and how demanding the consensus number is. It has not been back-tested." };
  edge.sig = G; edge.at = now; edge.out = out; return out;
}


/* ---------- Chloe 3: chart data for every kind of instrument (Yahoo's public chart feed) ---------- */
const C3_TF = { "1m": ["1m", "7d", 60], "5m": ["5m", "60d", 300], "15m": ["15m", "60d", 900], "30m": ["30m", "60d", 1800], "1h": ["60m", "2y", 3600], "4h": ["60m", "2y", 14400], "1d": ["1d", "10y", 86400], "1w": ["1wk", "max", 604800] };
const C3_TTL = { "1m": 15, "5m": 25, "15m": 40, "30m": 60, "1h": 90, "4h": 90, "1d": 300, "1w": 900 };
const c3Cache = new Map(), C3_UA = { headers: { "user-agent": "Mozilla/5.0 (compatible; Chloe3/1.0)", accept: "application/json" } };
function c3Agg(cs, step) {      // groups candles into bigger ones, aligned to UTC
  const out = []; let cur = null;
  for (const c of cs) {
    const b = Math.floor(c[0] / step) * step;
    if (!cur || cur[0] !== b) { cur = [b, c[1], c[2], c[3], c[4], c[5] || 0]; out.push(cur); }
    else { if (c[2] > cur[2]) cur[2] = c[2]; if (c[3] < cur[3]) cur[3] = c[3]; cur[4] = c[4]; cur[5] += c[5] || 0; }
  }
  return out;
}
/* older intraday history for replay: Yahoo only keeps ~7 days of 1m and ~60 days of 5m/15m, so deeper dates come from Twelve Data */
const C3_DEEP = { "1m": ["1min", 60], "5m": ["5min", 300], "15m": ["15min", 900], "30m": ["30min", 1800] };
function c3TdSym(y) {
  const m = /^([A-Z]{3})([A-Z]{3})=X$/.exec(y); if (m) return m[1] + "/" + m[2];
  if (y === "GC=F") return "XAU/USD"; if (y === "SI=F") return "XAG/USD";
  const c = /^([A-Z]{2,6})-USD$/.exec(y); if (c) return c[1] + "/USD";
  if (y === "^NDX" || y === "NQ=F") return "QQQ"; if (y === "^GSPC" || y === "ES=F") return "SPY"; if (y === "^DJI" || y === "YM=F") return "DIA";
  if (/^[A-Z]{1,5}$/.test(y)) return y;
  return null;
}
async function c3Deep(sym, tf, around) {
  const td = c3TdSym(sym); if (!td) throw new Error("older " + tf + " history is not available for " + sym);
  const [iv, step] = C3_DEEP[tf], size = 5000, now = Math.floor(Date.now() / 1000), end = Math.min(now, Math.floor(around + size * step * 0.4));
  const key = "deep|" + sym + "|" + tf + "|" + Math.floor(end / (step * 500));
  const hit = c3Cache.get(key); if (hit) return hit.v;
  const f = new Date(end * 1000).toISOString().slice(0, 19).replace("T", " ");
  const j = await getJson(`https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(td)}&interval=${iv}&outputsize=${size}&end_date=${encodeURIComponent(f)}&timezone=UTC&order=asc&apikey=${need("TWELVE_KEY")}`);
  if (j.status === "error" || !Array.isArray(j.values) || !j.values.length) throw new Error(String(j.message || "no older " + tf + " candles").slice(0, 120));
  const cs = j.values.map(r => [Math.floor(Date.parse(r.datetime.replace(" ", "T") + "Z") / 1000), +r.open, +r.high, +r.low, +r.close, +r.volume || 0]).filter(c => c.every(Number.isFinite)).sort((a, b) => a[0] - b[0]);
  if (!cs.length) throw new Error("no older " + tf + " candles");
  const v = { sym, tf, name: sym, type: "", exchange: "", currency: "", price: cs[cs.length - 1][4], prevClose: cs[0][4], tz: "UTC", gmtoffset: 0, deep: true, cs };
  c3Cache.set(key, { at: Date.now(), v }); if (c3Cache.size > 200) c3Cache.delete(c3Cache.keys().next().value);
  return v;
}
/* gold / silver: real spot from Twelve Data (optional live mode) and the futures-minus-spot gap */
const C3_SPOT = { "GC=F": "XAU/USD", "XAUUSD=X": "XAU/USD", "SI=F": "XAG/USD", "XAGUSD=X": "XAG/USD" }, C3_SPOT_IV = { "1m": "1min", "5m": "5min", "15m": "15min", "30m": "30min", "1h": "1h", "4h": "4h", "1d": "1day", "1w": "1week" };
async function c3SpotCandles(sym0, tf) {
  const td = C3_SPOT[sym0], iv = C3_SPOT_IV[tf]; if (!td || !iv) throw new Error("No spot feed for this symbol");
  return cached("spot|" + td + "|" + tf, 55000, async () => {
    const j = await getJson(`https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(td)}&interval=${iv}&outputsize=1500&timezone=UTC&order=asc&apikey=${need("TWELVE_KEY")}`);
    if (j.status === "error" || !Array.isArray(j.values) || !j.values.length) throw new Error(String(j.message || "Twelve Data returned no spot candles").slice(0, 140));
    const cs = j.values.map(r => [Math.floor(Date.parse(r.datetime.length > 10 ? r.datetime.replace(" ", "T") + "Z" : r.datetime + "T00:00:00Z") / 1000), +r.open, +r.high, +r.low, +r.close, +r.volume || 0]).filter(c => c.every(Number.isFinite)).sort((a, b) => a[0] - b[0]);
    const last = cs[cs.length - 1][0]; let pcl = cs[0][4]; for (let q = cs.length - 1; q >= 0; q--) if (cs[q][0] <= last - 86400) { pcl = cs[q][4]; break; }
    return { sym: sym0, tf, name: td === "XAU/USD" ? "Gold spot (XAUUSD)" : "Silver spot (XAGUSD)", type: "", exchange: "Twelve Data spot", currency: "USD", price: cs[cs.length - 1][4], prevClose: pcl, tz: "UTC", gmtoffset: 0, spot: true, cs };
  });
}
async function c3Basis(sym0) {
  const td = C3_SPOT[sym0]; if (!td) return null; const fut = td === "XAU/USD" ? "GC=F" : "SI=F";
  return cached("basis|" + td, 45000, async () => {
    const [f, sp] = await Promise.all([c3Quote(fut), getJson(`https://api.twelvedata.com/price?symbol=${encodeURIComponent(td)}&apikey=${need("TWELVE_KEY")}`)]);
    const spot = +sp.price; if (!f || !Number.isFinite(spot)) throw new Error("Could not read both prices");
    return { fut: f.price, spot, basis: +(f.price - spot).toFixed(2), at: Date.now() };
  });
}
async function c3Candles(sym0, tf, around, spot) {
  if (spot && !around && C3_SPOT[sym0] && C3_SPOT_IV[tf]) { try { return await c3SpotCandles(sym0, tf); } catch (e) { const v = await c3Candles(sym0, tf, 0, false); return Object.assign({}, v, { spotErr: String((e && e.message) || e).slice(0, 140) }); } }
  const al = C3_ALIAS[sym0], sym = al ? al[0] : sym0;
  const def = C3_TF[tf]; if (!def) throw new Error("Unknown timeframe");
  if (!/^[A-Za-z0-9.=^\-_]{1,20}$/.test(sym || "")) throw new Error("Unknown symbol");
  let deepErr = "";
  if (around && C3_DEEP[tf] && around < Date.now() / 1000 - ({ "1m": 5, "5m": 45, "15m": 45, "30m": 45 }[tf]) * 86400) {
    try { return await c3Deep(sym, tf, +around); } catch (e) { deepErr = String((e && e.message) || e).slice(0, 140); }
  }
  const key = sym + "|" + tf, hit = c3Cache.get(key);
  if (hit && Date.now() - hit.at < C3_TTL[tf] * 1000) return hit.v;
  const j = await getJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=${def[0]}&range=${def[1]}&includePrePost=false`, C3_UA);
  const r = j && j.chart && j.chart.result && j.chart.result[0];
  if (!r || !r.timestamp) { const m = j && j.chart && j.chart.error && j.chart.error.description; throw new Error(m ? String(m).slice(0, 100) : "No prices for " + sym); }
  const q = r.indicators.quote[0]; let cs = [];
  r.timestamp.forEach((t, i) => { if ([q.open[i], q.high[i], q.low[i], q.close[i]].every(x => typeof x === "number")) cs.push([t, +q.open[i].toPrecision(8), +q.high[i].toPrecision(8), +q.low[i].toPrecision(8), +q.close[i].toPrecision(8), q.volume && q.volume[i] || 0]); });
  if (tf === "4h") cs = c3Agg(cs, 14400);
  const m = r.meta || {};
  const lastT = cs.length ? cs[cs.length - 1][0] : 0; let pcl = m.chartPreviousClose;
  if (cs.length > 1) { if (tf === "1d" || tf === "1w") pcl = cs[cs.length - 2][4]; else { for (let q = cs.length - 1; q >= 0; q--) if (cs[q][0] <= lastT - 86400) { pcl = cs[q][4]; break; } } }
  const v = { sym: sym0, tf, name: al ? al[1] : (m.longName || m.shortName || sym), type: m.instrumentType || "", exchange: m.fullExchangeName || m.exchangeName || "", currency: m.currency || "", price: m.regularMarketPrice, prevClose: pcl, tz: m.exchangeTimezoneName || "UTC", gmtoffset: m.gmtoffset || 0, cs };
  c3Cache.set(key, { at: Date.now(), v });
  if (c3Cache.size > 200) c3Cache.delete(c3Cache.keys().next().value);
  return deepErr ? Object.assign({}, v, { deepErr }) : v;
}

/* ---------- Chloe 3: Explore feed (free public sources: Google News RSS, Reddit and Bluesky where reachable) ---------- */
const XP_TOPICS = [
  ["markets", "Markets", "stock market OR forex OR Wall Street OR yields"],
  ["banks", "Central banks", "Federal Reserve OR ECB OR \"Bank of England\" OR \"Bank of Japan\" OR interest rates"],
  ["world", "World events", "war OR sanctions OR tariffs OR election OR geopolitics economy"],
  ["energy", "Oil & energy", "oil prices OR OPEC OR natural gas"],
  ["gold", "Gold & metals", "gold price OR silver OR copper"],
  ["crypto", "Crypto", "bitcoin OR ethereum OR crypto regulation"]
];
const xpUnent = t => String(t || "").replace(/<!\[CDATA\[|\]\]>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&#0?39;|&apos;/g, "'").replace(/<[^>]+>/g, "").trim();
async function xpText(url, ms) {
  const ac = new AbortController(), tm = setTimeout(() => ac.abort(), ms || 8000);
  try { const r = await fetch(url, { signal: ac.signal, headers: { "user-agent": "Mozilla/5.0 (compatible; Chloe3/1.0)", accept: "application/rss+xml, application/xml, application/json, text/xml, */*" } }); if (!r.ok) throw new Error("HTTP " + r.status); return await r.text(); }
  finally { clearTimeout(tm); }
}
function xpRss(xml, topic, kind) {
  const out = []; const re = /<item>([\s\S]*?)<\/item>/g; let m;
  while ((m = re.exec(xml)) && out.length < 25) {
    const g = tag => { const x = new RegExp("<" + tag + "[^>]*>([\\s\\S]*?)</" + tag + ">").exec(m[1]); return x ? xpUnent(x[1]) : ""; };
    let title = g("title"), src = g("source"); const t = Date.parse(g("pubDate"));
    if (src && title.endsWith(" - " + src)) title = title.slice(0, -(src.length + 3));
    const link = g("link"); if (!title || !/^https?:/.test(link)) continue;
    out.push({ title: title.slice(0, 200), link, source: src || "Google News", t: Number.isFinite(t) ? t : 0, topic, kind: kind || "news" });
  }
  return out;
}
async function xpTopic(id) {
  const tp = XP_TOPICS.find(x => x[0] === id); if (!tp) return [];
  const xml = await xpText("https://news.google.com/rss/search?q=" + encodeURIComponent(tp[2] + " when:2d") + "&hl=en-US&gl=US&ceid=US:en");
  return xpRss(xml, id, id === "world" ? "world" : "news");
}
async function xpSocial() {
  const out = [], jobs = [];
  for (const sr of ["Forex", "wallstreetbets", "CryptoCurrency", "economy"]) jobs.push(xpText(`https://www.reddit.com/r/${sr}/top/.rss?t=day`).then(x => {
    const re = /<entry>([\s\S]*?)<\/entry>/g; let m, n = 0;
    while ((m = re.exec(x)) && n < 6) { const tt = /<title>([\s\S]*?)<\/title>/.exec(m[1]), lk = /<link href="([^"]+)"/.exec(m[1]), dt = /<updated>([^<]+)</.exec(m[1]); if (tt && lk) { out.push({ title: xpUnent(tt[1]).slice(0, 200), link: lk[1], source: "r/" + sr, t: dt ? Date.parse(dt[1]) : 0, topic: "social", kind: "social" }); n++; } }
  }).catch(() => {}));
  jobs.push(getJson("https://public.api.bsky.app/xrpc/app.bsky.feed.searchPosts?q=" + encodeURIComponent("markets OR forex OR fed OR bitcoin") + "&sort=latest&limit=20", C3_UA).then(j => {
    for (const p of (j && j.posts) || []) { const txt = p.record && p.record.text; if (!txt) continue; const id = String(p.uri || "").split("/").pop(); out.push({ title: txt.replace(/\s+/g, " ").slice(0, 240), link: `https://bsky.app/profile/${p.author && p.author.handle}/post/${id}`, source: "Bluesky @" + (p.author && p.author.handle || ""), t: Date.parse(p.record.createdAt) || 0, topic: "social", kind: "social" }); }
  }).catch(() => {}));
  await Promise.all(jobs); return out;
}
const xpCache = new Map();
async function c3Explore(topic) {
  topic = XP_TOPICS.some(x => x[0] === topic) || topic === "social" ? topic : "all";
  const hit = xpCache.get(topic); if (hit && Date.now() - hit.at < 300000) return hit.v;
  let parts = [], fails = 0;
  const ids = topic === "all" ? XP_TOPICS.map(x => x[0]) : topic === "social" ? [] : [topic];
  const rs = await Promise.all(ids.map(i => xpTopic(i).catch(() => { fails++; return []; })));
  rs.forEach(r => { parts = parts.concat(r); });
  let social = false;
  if (topic === "all" || topic === "social") { const so = await xpSocial().catch(() => []); social = so.length > 0; parts = parts.concat(so); }
  const seen = new Set(); parts = parts.filter(x => { const k = x.title.toLowerCase().slice(0, 60); if (seen.has(k)) return false; seen.add(k); return true; }).sort((a, b) => b.t - a.t).slice(0, 80);
  const v = { topics: XP_TOPICS.map(x => ({ id: x[0], name: x[1] })), items: parts, social, fails, at: Date.now() };
  if (parts.length) xpCache.set(topic, { at: Date.now(), v });
  if (!parts.length) throw new Error("Could not reach the news sources right now. Try again in a minute.");
  return v;
}
const c3QCache = new Map();
const C3_ALIAS = { "XAUUSD=X": ["GC=F", "Gold (XAUUSD, futures price)"], "XAGUSD=X": ["SI=F", "Silver (XAGUSD, futures price)"] };
async function c3Quote(sym0) {
  const al = C3_ALIAS[sym0], sym = al ? al[0] : sym0;
  if (!/^[A-Za-z0-9.=^\-_]{1,20}$/.test(sym || "")) return null;
  const hit = c3QCache.get(sym); if (hit && Date.now() - hit.at < 20000) return hit.v;
  let v = null;
  try {
    const j = await getJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=1d&range=5d`, C3_UA);
    const m = j && j.chart && j.chart.result && j.chart.result[0] && j.chart.result[0].meta;
    if (m && typeof m.regularMarketPrice === "number") v = { sym: sym0, price: m.regularMarketPrice, prev: m.chartPreviousClose || m.previousClose || null, name: al ? al[1] : (m.longName || m.shortName || sym) };
  } catch (e) {}
  if (v) c3QCache.set(sym, { at: Date.now(), v });
  return v;
}
async function c3Search(qs) {
  const q = String(qs || "").trim().slice(0, 40); if (!q) return [];
  const j = await getJson(`https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(q)}&quotesCount=14&newsCount=0&listsCount=0`, C3_UA);
  return (j.quotes || []).filter(x => x.symbol).map(x => ({ sym: x.symbol, name: x.longname || x.shortname || x.symbol, type: x.quoteType || "", exch: x.exchDisp || x.exchange || "" })).slice(0, 14);
}
const C3_CAT = [
  { id: "indices", name: "Indices", items: [["^NDX", "Nasdaq 100"], ["^GSPC", "S&P 500"], ["^DJI", "Dow Jones"], ["^RUT", "Russell 2000"], ["^VIX", "Volatility VIX"], ["^FTSE", "FTSE 100"], ["^GDAXI", "DAX 40"], ["^FCHI", "CAC 40"], ["^N225", "Nikkei 225"], ["^HSI", "Hang Seng"]] },
  { id: "futures", name: "Futures", items: [["NQ=F", "Nasdaq futures"], ["ES=F", "S&P futures"], ["YM=F", "Dow futures"], ["RTY=F", "Russell futures"], ["GC=F", "Gold futures"], ["SI=F", "Silver futures"], ["HG=F", "Copper futures"], ["PL=F", "Platinum futures"], ["ZC=F", "Corn futures"], ["ZW=F", "Wheat futures"]] },
  { id: "energy", name: "Energies", items: [["CL=F", "WTI crude oil"], ["BZ=F", "Brent crude oil"], ["NG=F", "Natural gas"], ["HO=F", "Heating oil"], ["RB=F", "Gasoline"], ["XLE", "Energy sector fund"], ["XOM", "Exxon Mobil"], ["CVX", "Chevron"]] },
  { id: "crypto", name: "Crypto", items: [["BTC-USD", "Bitcoin"], ["ETH-USD", "Ethereum"], ["SOL-USD", "Solana"], ["XRP-USD", "XRP"], ["BNB-USD", "BNB"], ["DOGE-USD", "Dogecoin"], ["ADA-USD", "Cardano"], ["AVAX-USD", "Avalanche"], ["LINK-USD", "Chainlink"], ["LTC-USD", "Litecoin"]] },
  { id: "forex", name: "Forex", items: [["XAUUSD=X", "Gold spot XAU/USD"], ["EURUSD=X", "EUR/USD"], ["GBPUSD=X", "GBP/USD"], ["USDJPY=X", "USD/JPY"], ["AUDUSD=X", "AUD/USD"], ["USDCAD=X", "USD/CAD"], ["NZDUSD=X", "NZD/USD"], ["USDCHF=X", "USD/CHF"], ["EURJPY=X", "EUR/JPY"], ["GBPJPY=X", "GBP/JPY"], ["DX-Y.NYB", "US Dollar Index"]] },
  { id: "stocks", name: "Stocks", items: [["AAPL", "Apple"], ["MSFT", "Microsoft"], ["NVDA", "Nvidia"], ["TSLA", "Tesla"], ["AMZN", "Amazon"], ["GOOGL", "Alphabet"], ["META", "Meta"], ["NFLX", "Netflix"], ["AMD", "AMD"], ["PLTR", "Palantir"], ["COIN", "Coinbase"], ["MSTR", "Strategy (MicroStrategy)"], ["JPM", "JPMorgan"], ["BAC", "Bank of America"], ["WMT", "Walmart"], ["KO", "Coca-Cola"], ["DIS", "Disney"], ["V", "Visa"], ["SPY", "S&P 500 fund"], ["QQQ", "Nasdaq 100 fund"]] },
];
let c3Fav = null;
async function c3FavGet() {
  if (c3Fav) return c3Fav;
  let list = null; if (E.UPSTASH_URL && E.UPSTASH_TOKEN) { try { const r = await upstash(["GET", "chloe3:fav"]); if (r) list = JSON.parse(r); } catch {} }
  return (c3Fav = Array.isArray(list) ? list : [{ sym: "GC=F", name: "Gold futures" }, { sym: "BTC-USD", name: "Bitcoin" }, { sym: "^NDX", name: "Nasdaq 100" }]);
}
async function c3FavSet(list) {
  c3Fav = list.filter(x => x && /^[A-Za-z0-9.=^\-_]{1,20}$/.test(x.sym || "")).slice(0, 60).map(x => ({ sym: x.sym, name: String(x.name || x.sym).slice(0, 60) }));
  if (E.UPSTASH_URL && E.UPSTASH_TOKEN) { try { await upstash(["SET", "chloe3:fav", JSON.stringify(c3Fav)]); } catch {} }
  return c3Fav;
}

/* ---------- routes ---------- */
async function api(req, res, u) {
  const p = u.pathname, q = u.searchParams;
  if (p === "/api/status") {
    return send(res, 200, { locked: !!E.ACCESS_KEY, keys: { twelve: !!E.TWELVE_KEY, fred: !!E.FRED_KEY, finnhub: !!E.FINNHUB_KEY, av: !!E.AV_KEY, llm: !!E.LLM_KEY, upstash: !!(E.UPSTASH_URL && E.UPSTASH_TOKEN), trade: mtReady() }, provider: (E.LLM_PROVIDER || "gemini").toLowerCase() });
  }
  if (E.ACCESS_KEY && !same(req.headers["x-access"] || "", E.ACCESS_KEY)) return send(res, 401, { error: "locked" });
  if (p === "/api/ping") return send(res, 200, { ok: true });
  if (p === "/api/c3/candles") return send(res, 200, await c3Candles(q.get("sym"), q.get("tf") || "1h", +q.get("around") || 0, q.get("spot") === "1"));
  if (p === "/api/c3/explore") return send(res, 200, await c3Explore(q.get("topic")));
  if (p === "/api/c3/search") return send(res, 200, { results: await c3Search(q.get("q")) });
  if (p === "/api/c3/basis") return send(res, 200, { basis: await c3Basis(q.get("sym")).catch(e => ({ error: String(e.message || e).slice(0, 120) })) });
  if (p === "/api/c3/quotes") { const list = String(u.searchParams.get("syms") || "").split(",").slice(0, 30); const out = await Promise.all(list.map(c3Quote)); return send(res, 200, { quotes: out.filter(Boolean) }); }
  if (p === "/api/c3/kv") { try { return await c3Kv(req, res, u); } catch (e) { return send(res, 400, { error: e.message }); } }
  if (p === "/api/c3/trinity" && req.method === "POST") { try { return send(res, 200, await c3Trinity(await readBody(req, 60000))); } catch (e) { return send(res, 400, { error: e.message }); } }
  if (p === "/api/c3/settings" || p === "/api/c3/test" || p.startsWith("/api/c3/google") || p === "/api/c3/alert-test") { try { const r = await c3Settings(req, res, u); if (r !== undefined) return r; } catch (e) { return send(res, 400, { error: e.message }); } return; }
  if (p === "/api/c3/catalog") return send(res, 200, { cats: C3_CAT.map(c => ({ id: c.id, name: c.name, items: c.items.map(([sym, name]) => ({ sym, name })) })) });
  if (p === "/api/c3/fav") {
    if (req.method === "GET") return send(res, 200, { fav: await c3FavGet() });
    if (req.method === "PUT") { const b = await readBody(req, 20000); if (!Array.isArray(b.fav)) throw new Error("Bad list"); return send(res, 200, { fav: await c3FavSet(b.fav) }); }
  }
  if (p === "/api/series") return send(res, 200, { rows: await series(q.get("symbol"), q.get("interval"), q.get("size"), q.get("tz")) });
  if (p === "/api/macro") return send(res, 200, await macro());
  if (p === "/api/cot") return send(res, 200, await cot(q.get("pair")));
  if (p === "/api/options") return send(res, 200, await options(q.get("symbol")));
  if (p === "/api/sentiment") return send(res, 200, await sentiment(q.get("pair")));
  if (p === "/api/drivers") return send(res, 200, await drivers(q.get("pair")));
  if (p === "/api/calendar") return send(res, 200, await calendar());
  if (p === "/api/broker/series") {
    const sym = String(q.get("sym") || ""), iv = q.get("interval"), size = Math.min(Math.max(+q.get("size") || 100, 30), 300);
    const src = { "1min": ["M1", 1], "5min": ["M5", 1], "15min": ["M5", 3], "1h": ["H1", 1], "4h": ["H4", 1], "1day": ["H4", 6] }[iv];
    if (!BOT_SYMS.has(sym) || !src) throw new Error("Unsupported broker symbol or interval");
    const cs = brokerGet(sym, src[0], src[0] === "H4" ? 3600 : 900); if (!cs) throw new Error("No fresh " + sym + " prices from MT5 yet. Is the Expert Advisor running?");
    let rows = cs.map(c => ({ t: c.t, o: c.o, h: c.h, l: c.l, c: c.c }));
    if (iv === "15min" || iv === "1day") {
      const key = t => iv === "1day" ? t.slice(0, 10) : t.slice(0, 14) + String(Math.floor(+t.slice(14, 16) / 15) * 15).padStart(2, "0"), out = [];
      for (const r of rows) { const k = key(r.t), l = out[out.length - 1]; if (l && l.k === k) { l.h = Math.max(l.h, r.h); l.l = Math.min(l.l, r.l); l.c = r.c; } else out.push({ k, t: iv === "1day" ? k + " 00:00:00" : k + ":00", o: r.o, h: r.h, l: r.l, c: r.c }); }
      rows = out.map(({ t, o, h, l, c }) => ({ t, o, h, l, c }));
    }
    return send(res, 200, { rows: rows.slice(-size), source: "broker" });
  }
  if (p === "/api/tv") { await tvLoad(); return send(res, 200, { configured: !!E.TV_KEY, signals: tvMem.list }); }
  if (p === "/api/ndx") return send(res, 200, await ndxQuote());
  if (p === "/api/newsedge") return send(res, 200, await newsEdge());
  if (p === "/api/perf") {
    if (!perf.running && Date.now() - perf.at > 3 * 3600000) perfRun().catch(() => {});
    return send(res, 200, { pairs: perf.data, total: Object.keys(PERF).length, ready: Object.keys(perf.data).length, running: perf.running, err: perf.err, at: perf.at });
  }
  if (p === "/api/bot" && req.method === "GET") return send(res, 200, BOT.status());
  if (p === "/api/bot/config" && req.method === "POST") return send(res, 200, await BOT.setConfig(await readBody(req)));
  if (p === "/api/bot/proof" && req.method === "POST") return send(res, 200, await BOT.proofAction(await readBody(req)));
  if (p === "/api/bot/chal" && req.method === "POST") return send(res, 200, await BOT.chalAction(await readBody(req)));
  if (p === "/api/trade/status") return send(res, 200, await tradeStatus());
  if (p === "/api/trade/order" && req.method === "POST") return send(res, 200, await placeOrder(await readBody(req)));
  if (p === "/api/trade/close" && req.method === "POST") { const b = await readBody(req); if (!b.id) throw new Error("No position id"); return send(res, 200, await closePosition(b.id)); }
  if (p === "/api/trade/closeall" && req.method === "POST") {
    const pos = await mt("/positions"); let n = 0, fail = 0;
    for (const x of (Array.isArray(pos) ? pos : [])) { try { await closePosition(x.id); n++; } catch { fail++; } }
    return send(res, 200, { ok: fail === 0, closed: n, failed: fail });
  }
  if (p === "/api/llm" && req.method === "POST") {
    const b = await readBody(req), m = b.messages;
    if (!Array.isArray(m) || !m.length || m.length > 24 || m.some(x => !x || !["user", "assistant"].includes(x.role) || typeof x.content !== "string" || x.content.length > 14000)) throw new Error("Bad messages");
    const meta = {}, text = await llm(m, { json: !!b.json, maxTokens: Math.min(+b.maxTokens || 1200, 3000), search: !!b.search, meta });
    return send(res, 200, { text, sources: meta.sources || [], searched: !!b.search && !meta.searchFailed });
  }
  if (p === "/api/research" && req.method === "POST") {
    const b = await readBody(req), t = +b.t;
    if (typeof b.title !== "string" || b.title.length > 90 || !["USD", "EUR", "GBP", "JPY", "AUD", "NZD", "CAD", "CHF"].includes(b.cur) || !Number.isFinite(t)) throw new Error("Bad event");
    return send(res, 200, await research({ title: b.title, cur: b.cur, impact: String(b.impact || "").slice(0, 10), t, forecast: String(b.forecast || "").slice(0, 20), previous: String(b.previous || "").slice(0, 20) }));
  }
  if (p === "/api/preds") {
    if (req.method === "GET") { const r = await upstash(["GET", "chloe3:preds"]); let preds = []; try { preds = r ? JSON.parse(r) : []; } catch {} return send(res, 200, { preds }); }
    if (req.method === "PUT") { const b = await readBody(req, 400000); if (!Array.isArray(b.preds)) throw new Error("Bad predictions"); await upstash(["SET", "chloe3:preds", JSON.stringify(b.preds.slice(0, 200))]); return send(res, 200, { ok: true }); }
  }
  if (p === "/api/log") {
    if (req.method === "GET") { const r = await upstash(["GET", "chloe3:log"]); let log = []; try { log = r ? JSON.parse(r) : []; } catch {} return send(res, 200, { log }); }
    if (req.method === "PUT") { const b = await readBody(req, 400000); if (!Array.isArray(b.log)) throw new Error("Bad log"); await upstash(["SET", "chloe3:log", JSON.stringify(b.log.slice(0, 300))]); return send(res, 200, { ok: true }); }
  }
  return send(res, 404, { error: "Not found" });
}

const ICONS = new Set(["/icon-192.png", "/icon-512.png", "/apple-touch-icon.png", "/favicon-64.png"]);
const MANIFEST = { name: "Chloe 3", short_name: "Chloe 3", start_url: "/", display: "standalone", background_color: "#fdf5e6", theme_color: "#f6e0e1", icons: [{ src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" }, { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" }] };
function serveStatic(res, p) {
  if (p === "/manifest.webmanifest") return send(res, 200, MANIFEST, "application/manifest+json");
  if (ICONS.has(p)) return fs.readFile(path.join(__dirname, p.slice(1)), (err, data) => { if (err) return send(res, 404, "Not found", "text/plain"); res.writeHead(200, { "content-type": "image/png", "cache-control": "public, max-age=86400" }); res.end(data); });
  if (p === "/c3.js" || p === "/vendor/lwc.js") return fs.readFile(path.join(__dirname, p === "/vendor/lwc.js" && !fs.existsSync(path.join(__dirname, "vendor", "lwc.js")) ? "lwc.js" : p.slice(1)), (err, data) => { if (err) return send(res, 404, "Missing from the repo: " + p.slice(1), "text/plain"); res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": p === "/c3.js" ? "no-cache" : "public, max-age=86400" }); res.end(data); });
  if (p !== "/" && p !== "/index.html") return send(res, 404, "Not found", "text/plain");
  fs.readFile(path.join(__dirname, "index.html"), (err, data) => {
    if (err) return send(res, 404, "index.html is missing from the repo", "text/plain");
    res.writeHead(200, { "content-type": MIME[".html"], "cache-control": "no-cache" });
    res.end(data);
  });
}

http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://localhost");
  try {
    if (u.pathname === "/health") return send(res, 200, "ok", "text/plain");
    if (u.pathname === "/tv/hook" && req.method === "POST") return await tvRoute(req, res);
    if ((u.pathname === "/ea/poll" || u.pathname === "/ea/candles") && req.method === "POST") return await eaRoute(req, res, u.pathname);
    if (u.pathname.startsWith("/api/")) return await api(req, res, u);
    return serveStatic(res, u.pathname);
  } catch (e) {
    send(res, 502, { error: scrub(String(e && e.message || e)).slice(0, 240) });
  }
}).listen(PORT, () => console.log("Chloe 3 listening on " + PORT));
