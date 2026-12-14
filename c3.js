/* Chloe 3 chart: candles, instrument browser with favourites, drawing tools, indicators and replay.
   Uses the open-source lightweight-charts library (served from /vendor/lwc.js). */
(function () {
  "use strict";
  const LW = window.LightweightCharts;
  const el = id => document.getElementById(id);
  const OFF = -new Date().getTimezoneOffset() * 60;           // show candle times in the phone's own time zone
  const TFS = [["1m", "1m"], ["5m", "5m"], ["15m", "15m"], ["30m", "30m"], ["1h", "1h"], ["4h", "4h"], ["1d", "1D"], ["1w", "1W"]];
  const TFSEC = { "1m": 60, "5m": 300, "15m": 900, "30m": 1800, "1h": 3600, "4h": 14400, "1d": 86400, "1w": 604800 };
  const lsGet = (k, d) => { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } };
  const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };
  const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const css = n => getComputedStyle(document.documentElement).getPropertyValue(n).trim() || "#888";

  const S = {
    sym: lsGet("c3.sym", "GC=F"), name: "", tf: lsGet("c3.tf", "1h"), data: null, cs: [],
    ind: lsGet("c3.ind", { vol: true, ema20: false, ema50: false, ema200: false, sma20: false, bb: false, vwap: false, rsi: false, macd: false }),
    fav: lsGet("c3.fav", [{ sym: "GC=F", name: "Gold futures" }, { sym: "BTC-USD", name: "Bitcoin" }, { sym: "^NDX", name: "Nasdaq 100" }]),
    tool: "cursor", magnet: lsGet("c3.magnet", true), draws: [], sel: null, ephemeral: [],
    replay: { on: false, i: 0, playing: false, speed: 1000, timer: null, trade: null, done: [], slAtr: 1, tpAtr: 2 },
    ct: lsGet("c3.ct", "candles"), log: lsGet("c3.log", false), hide: false, chart: null, candle: null, series: [], shown: [], timer: null, ready: false, loading: false, dirty: true, sig: "", ai: [],
  };
  let ctx = null, cv = null, wrap = null;
  const api = (p, o) => window.api ? window.api(p, o) : fetch(p, o).then(r => r.json());

  /* ---------- data ---------- */
  const key = () => S.sym + "|" + S.tf;
  function visibleCs() { return S.replay.on ? S.cs.slice(0, S.replay.i + 1) : S.cs; }
  function mainData(cs) { const ct = S.ct; if (ct === "line" || ct === "area") return cs.map(c => ({ time: c[0] + OFF, value: c[4] })); return toBars(ct === "ha" ? heikin(cs) : cs); }
  function toBars(cs) { return cs.map(c => ({ time: c[0] + OFF, open: c[1], high: c[2], low: c[3], close: c[4] })); }
  function precisionOf(p) { return p < 2 ? 5 : p < 100 ? 3 : 2; }

  function sma(cs, n) { const o = []; let s = 0; for (let i = 0; i < cs.length; i++) { s += cs[i][4]; if (i >= n) s -= cs[i - n][4]; if (i >= n - 1) o.push({ time: cs[i][0] + OFF, value: s / n }); } return o; }
  function ema(cs, n) { const o = [], k = 2 / (n + 1); let e = null; for (let i = 0; i < cs.length; i++) { const c = cs[i][4]; e = e == null ? c : c * k + e * (1 - k); if (i >= n - 1) o.push({ time: cs[i][0] + OFF, value: e }); } return o; }
  function emaVals(arr, n) { const k = 2 / (n + 1); let e = null; return arr.map(v => (e = e == null ? v : v * k + e * (1 - k))); }
  function rsi(cs, n) {
    const o = []; let g = 0, l = 0;
    for (let i = 1; i < cs.length; i++) {
      const d = cs[i][4] - cs[i - 1][4], up = Math.max(d, 0), dn = Math.max(-d, 0);
      if (i <= n) { g += up; l += dn; if (i === n) { g /= n; l /= n; o.push({ time: cs[i][0] + OFF, value: l === 0 ? 100 : 100 - 100 / (1 + g / l) }); } }
      else { g = (g * (n - 1) + up) / n; l = (l * (n - 1) + dn) / n; o.push({ time: cs[i][0] + OFF, value: l === 0 ? 100 : 100 - 100 / (1 + g / l) }); }
    }
    return o;
  }
  function bb(cs, n, k) {
    const up = [], mid = [], lo = [];
    for (let i = n - 1; i < cs.length; i++) {
      let s = 0; for (let j = i - n + 1; j <= i; j++) s += cs[j][4]; const m = s / n; let v = 0; for (let j = i - n + 1; j <= i; j++) v += (cs[j][4] - m) ** 2; const sd = Math.sqrt(v / n), t = cs[i][0] + OFF;
      up.push({ time: t, value: m + k * sd }); mid.push({ time: t, value: m }); lo.push({ time: t, value: m - k * sd });
    }
    return { up, mid, lo };
  }
  function vwap(cs) {
    const o = []; let pv = 0, vv = 0, day = -1;
    for (const c of cs) { const d = Math.floor((c[0] + OFF) / 86400); if (d !== day) { day = d; pv = 0; vv = 0; } const v = c[5] || 0; if (!v) continue; pv += (c[2] + c[3] + c[4]) / 3 * v; vv += v; o.push({ time: c[0] + OFF, value: pv / vv }); }
    return o;
  }
  function macd(cs) {
    const cl = cs.map(c => c[4]), e12 = emaVals(cl, 12), e26 = emaVals(cl, 26), m = e12.map((v, i) => v - e26[i]), sg = emaVals(m, 9);
    const line = [], sig = [], hist = [];
    for (let i = 33; i < cs.length; i++) { const t = cs[i][0] + OFF; line.push({ time: t, value: m[i] }); sig.push({ time: t, value: sg[i] }); const h = m[i] - sg[i]; hist.push({ time: t, value: h, color: h >= 0 ? css("--buy") : css("--sell") }); }
    return { line, sig, hist };
  }
  function atrAt(cs, i, n) { n = n || 14; let s = 0, c = 0; for (let j = Math.max(1, i - n + 1); j <= i; j++) { const a = cs[j], p = cs[j - 1]; s += Math.max(a[2] - a[3], Math.abs(a[2] - p[4]), Math.abs(a[3] - p[4])); c++; } return c ? s / c : 0; }

  const T = (c) => c[0] + OFF;
  const wmaV = (a, n) => a.map((_, i) => { if (i < n - 1) return null; let s2 = 0, w = 0; for (let j = 0; j < n; j++) { s2 += a[i - j] * (n - j); w += n - j; } return s2 / w; });
  const smaV = (a, n) => { const o = []; let s2 = 0, c = 0; for (let i = 0; i < a.length; i++) { s2 += a[i]; c++; if (i >= n) { s2 -= a[i - n]; c--; } o.push(i >= n - 1 ? s2 / n : null); } return o; };
  const pack = (cs, v, from) => { const o = []; for (let i = from || 0; i < cs.length; i++) if (v[i] != null && isFinite(v[i])) o.push({ time: T(cs[i]), value: v[i] }); return o; };
  function trArr(cs) { return cs.map((c, i) => i ? Math.max(c[2] - c[3], Math.abs(c[2] - cs[i - 1][4]), Math.abs(c[3] - cs[i - 1][4])) : c[2] - c[3]); }
  function wilder(a, n) { const o = []; let p = null; for (let i = 0; i < a.length; i++) { if (i < n - 1) o.push(null); else if (i === n - 1) { p = a.slice(0, n).reduce((x, y) => x + y, 0) / n; o.push(p); } else { p = (p * (n - 1) + a[i]) / n; o.push(p); } } return o; }
  const hh = (cs, i, n) => { let m = -Infinity; for (let j = Math.max(0, i - n + 1); j <= i; j++) m = Math.max(m, cs[j][2]); return m; };
  const ll = (cs, i, n) => { let m = Infinity; for (let j = Math.max(0, i - n + 1); j <= i; j++) m = Math.min(m, cs[j][3]); return m; };
  function stoch(cs) { const k = cs.map((c, i) => { if (i < 13) return null; const a = hh(cs, i, 14), b = ll(cs, i, 14); return a === b ? 50 : (c[4] - b) / (a - b) * 100; }); const ks = smaV(k.map(v => v == null ? 0 : v), 3).map((v, i) => i < 15 ? null : v), d = smaV(ks.map(v => v == null ? 0 : v), 3).map((v, i) => i < 17 ? null : v); return { k: ks, d }; }
  function cci(cs, n) { const tp = cs.map(c => (c[2] + c[3] + c[4]) / 3), m = smaV(tp, n); return tp.map((v, i) => { if (m[i] == null) return null; let md = 0; for (let j = 0; j < n; j++) md += Math.abs(tp[i - j] - m[i]); md /= n; return md ? (v - m[i]) / (0.015 * md) : 0; }); }
  function obv(cs) { let o = 0; return cs.map((c, i) => { if (i) o += c[4] > cs[i - 1][4] ? (c[5] || 0) : c[4] < cs[i - 1][4] ? -(c[5] || 0) : 0; return o; }); }
  function adx(cs, n) { const pdm = [0], mdm = [0]; for (let i = 1; i < cs.length; i++) { const up = cs[i][2] - cs[i - 1][2], dn = cs[i - 1][3] - cs[i][3]; pdm.push(up > dn && up > 0 ? up : 0); mdm.push(dn > up && dn > 0 ? dn : 0); } const tr = wilder(trArr(cs), n), p = wilder(pdm, n), m = wilder(mdm, n); const pdi = tr.map((t, i) => t ? p[i] / t * 100 : null), mdi = tr.map((t, i) => t ? m[i] / t * 100 : null); const dx = pdi.map((v, i) => v == null ? 0 : (v + mdi[i] ? Math.abs(v - mdi[i]) / (v + mdi[i]) * 100 : 0)); const a = wilder(dx.slice(n - 1), n); const out = cs.map(() => null); a.forEach((v, i) => { if (v != null) out[i + n - 1] = v; }); return { adx: out, pdi, mdi }; }
  const willr = (cs, n) => cs.map((c, i) => { if (i < n - 1) return null; const a = hh(cs, i, n), b = ll(cs, i, n); return a === b ? -50 : (c[4] - a) / (a - b) * 100; });
  function supertrend(cs) { const n = 10, m = 3, atr = wilder(trArr(cs), n), out = []; let fu = 0, fl = 0, dir = 1; for (let i = 0; i < cs.length; i++) { if (atr[i] == null) continue; const mid = (cs[i][2] + cs[i][3]) / 2, bu = mid + m * atr[i], bl = mid - m * atr[i], pc = i ? cs[i - 1][4] : cs[i][4]; fu = (!out.length || bu < fu || pc > fu) ? bu : fu; fl = (!out.length || bl > fl || pc < fl) ? bl : fl; if (cs[i][4] > fu) dir = 1; else if (cs[i][4] < fl) dir = -1; out.push({ time: T(cs[i]), value: dir === 1 ? fl : fu, color: dir === 1 ? css("--buy") : css("--sell") }); } return out; }
  function ichimoku(cs) { const mid = (i, n) => (hh(cs, i, n) + ll(cs, i, n)) / 2, te = cs.map((_, i) => i >= 8 ? mid(i, 9) : null), ki = cs.map((_, i) => i >= 25 ? mid(i, 26) : null), sa = cs.map(() => null), sb = cs.map(() => null); for (let i = 0; i + 26 < cs.length; i++) { if (te[i] != null && ki[i] != null) sa[i + 26] = (te[i] + ki[i]) / 2; if (i >= 51) sb[i + 26] = mid(i, 52); } return { te, ki, sa, sb }; }
  function donchian(cs, n) { const u = [], l = [], m = []; cs.forEach((_, i) => { if (i < n - 1) { u.push(null); l.push(null); m.push(null); return; } const a = hh(cs, i, n), b = ll(cs, i, n); u.push(a); l.push(b); m.push((a + b) / 2); }); return { u, l, m }; }
  function heikin(cs) { const o = []; cs.forEach((c, i) => { const cl = (c[1] + c[2] + c[3] + c[4]) / 4, op = i ? (o[i - 1][1] + o[i - 1][4]) / 2 : (c[1] + c[4]) / 2; o.push([c[0], op, Math.max(c[2], op, cl), Math.min(c[3], op, cl), cl]); }); return o; }

  /* ---------- chart ---------- */
  function destroyChart() { if (S.chart) { try { S.chart.remove(); } catch {} } S.chart = null; S.candle = null; S.series = []; }
  /* candle look: colours, body / border / wick on-off, grid and background, saved on this device */
  const CN_PRESETS = { Classic: { bUp: "#26a69a", bDn: "#ef5350" }, TradingView: { bUp: "#089981", bDn: "#f23645" }, "Blue / red": { bUp: "#2962ff", bDn: "#f23645" }, "White / black": { bUp: "#ffffff", bDn: "#1e1e1e", brUp: "#9aa4ad", brDn: "#9aa4ad", wUp: "#9aa4ad", wDn: "#9aa4ad" }, "Yellow / purple": { bUp: "#ffd166", bDn: "#b388ff" } };
  const cndl = () => Object.assign({ body: true, border: true, wick: true, grid: true }, lsGet("c3.cndl", {}));
  function buildChart() {
    const box = el("c3Chart"); if (!box || !LW) return;
    let range = null; try { range = S.chart && S.chart.timeScale().getVisibleLogicalRange(); } catch {}
    destroyChart();
    const CN = cndl(); { const w = el("c3Wrap"); if (w) { const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(CN.bg || ""); if (m) w.dataset.cbg = (0.299 * parseInt(m[1], 16) + 0.587 * parseInt(m[2], 16) + 0.114 * parseInt(m[3], 16)) < 128 ? "dark" : "light"; else delete w.dataset.cbg; } } const fg = css("--fg"), line = css("--line"), bg = CN.bg || css("--bg"), muted = css("--muted");
    const chart = LW.createChart(box, {
      autoSize: true,
      layout: { background: { type: "solid", color: bg }, textColor: muted, fontFamily: "ui-monospace, Menlo, monospace", fontSize: 11, panes: { separatorColor: line } },
      grid: { vertLines: { color: CN.grid ? line + "55" : "rgba(0,0,0,0)" }, horzLines: { color: CN.grid ? line + "55" : "rgba(0,0,0,0)" } },
      crosshair: { mode: LW.CrosshairMode.Normal },
      rightPriceScale: { mode: S.log ? 1 : 0, borderColor: line, scaleMargins: { top: 0.08, bottom: S.ind.vol ? 0.2 : 0.08 } },
      timeScale: { borderColor: line, timeVisible: true, secondsVisible: false, rightOffset: 8, barSpacing: 8, minBarSpacing: 0.5 },
      handleScroll: { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: true },
      handleScale: { mouseWheel: true, pinch: true, axisPressedMouseMove: true },
      localization: { locale: "en" },
    });
    S.chart = chart;
    const last = S.cs.length ? S.cs[S.cs.length - 1][4] : 1;
    const pf = { type: "price", precision: precisionOf(last), minMove: Math.pow(10, -precisionOf(last)) }, B = CN.bUp || css("--buy"), D = CN.bDn || css("--sell"), ct = S.ct, T0 = "rgba(0,0,0,0)", brU = CN.border ? (CN.brUp || B) : T0, brD = CN.border ? (CN.brDn || D) : T0, wU = CN.wick ? (CN.wUp || B) : T0, wD = CN.wick ? (CN.wDn || D) : T0;
    if (ct === "line") S.candle = chart.addSeries(LW.LineSeries, { color: css("--accent"), lineWidth: 2, priceFormat: pf });
    else if (ct === "area") S.candle = chart.addSeries(LW.AreaSeries, { lineColor: css("--accent"), topColor: css("--accent") + "66", bottomColor: css("--accent") + "05", lineWidth: 2, priceFormat: pf });
    else if (ct === "bars") S.candle = chart.addSeries(LW.BarSeries, { upColor: B, downColor: D, priceFormat: pf });
    else if (ct === "hollow") S.candle = chart.addSeries(LW.CandlestickSeries, { upColor: T0, downColor: CN.body ? D : T0, borderUpColor: CN.border ? (CN.brUp || B) : B, borderDownColor: CN.border ? (CN.brDn || D) : D, wickUpColor: wU === T0 ? B : wU, wickDownColor: wD === T0 ? D : wD, priceFormat: pf });
    else S.candle = chart.addSeries(LW.CandlestickSeries, { upColor: CN.body ? B : T0, downColor: CN.body ? D : T0, borderUpColor: brU, borderDownColor: brD, wickUpColor: wU, wickDownColor: wD, priceFormat: pf });
    S.panes = 1; fillSeries();
    if (range) try { chart.timeScale().setVisibleLogicalRange(range); } catch {}
    chart.timeScale().subscribeVisibleLogicalRangeChange(() => { S.dirty = true; });
    chart.subscribeCrosshairMove(p => crossInfo(p));
    S.dirty = true;
  }
  function addLine(cs, color, width, pane, extra) {
    const s = S.chart.addSeries(LW.LineSeries, Object.assign({ color, lineWidth: width || 1, lastValueVisible: false, priceLineVisible: false, crosshairMarkerVisible: false }, extra || {}), pane || 0);
    S.series.push(s); s.setData(cs); return s;
  }
  function fillSeries() {
    const cs = visibleCs(); if (!S.chart) return;
    S.candle.setData(mainData(cs));
    // remove old indicator series then rebuild them
    S.series.forEach(s => { try { S.chart.removeSeries(s); } catch {} }); S.series = [];
    const I = S.ind, acc = css("--accent");
    if (I.vol && cs.some(c => c[5])) {
      const v = S.chart.addSeries(LW.HistogramSeries, { priceFormat: { type: "volume" }, priceScaleId: "vol", lastValueVisible: false, priceLineVisible: false }, 0);
      v.priceScale().applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
      v.setData(cs.map(c => ({ time: c[0] + OFF, value: c[5] || 0, color: (c[4] >= c[1] ? css("--buy") : css("--sell")) + "55" }))); S.series.push(v);
    }
    if (I.sma20) addLine(sma(cs, 20), "#e0b341", 1);
    if (I.ema20) addLine(ema(cs, 20), "#4cb7ff", 1);
    if (I.ema50) addLine(ema(cs, 50), "#c07bff", 1);
    if (I.ema200) addLine(ema(cs, 200), "#ff8a4c", 2);
    if (I.bb) { const b = bb(cs, 20, 2); addLine(b.up, "#7d8fa5", 1); addLine(b.lo, "#7d8fa5", 1); addLine(b.mid, "#7d8fa5", 1, 0, { lineStyle: LW.LineStyle.Dashed }); }
    if (I.vwap) addLine(vwap(cs), "#ffd166", 2);
    const cl = cs.map(c => c[4]), lineOf = (v, col, w, pn, ex) => addLine(pack(cs, v), col, w, pn, ex);
    if (I.ema9) addLine(ema(cs, 9), "#7bd88f", 1);
    if (I.ema100) addLine(ema(cs, 100), "#e86bd0", 1.5);
    if (I.sma50) addLine(sma(cs, 50), "#f0a35e", 1);
    if (I.sma200) addLine(sma(cs, 200), "#e5534b", 2);
    if (I.wma20) lineOf(wmaV(cl, 20), "#5ec8c8", 1);
    if (I.dc) { const d = donchian(cs, 20); lineOf(d.u, "#4c8bf5", 1); lineOf(d.l, "#4c8bf5", 1); lineOf(d.m, "#4c8bf5", 1, 0, { lineStyle: LW.LineStyle.Dashed }); }
    if (I.st) addLine(supertrend(cs), "#4cb7ff", 2, 0, { color: "#4cb7ff" });
    if (I.ichi) { const k = ichimoku(cs); lineOf(k.te, "#2962ff", 1); lineOf(k.ki, "#b71c1c", 1); lineOf(k.sa, "#43a047", 1); lineOf(k.sb, "#e53935", 1); }
    let pane = 1;
    if (I.rsi) {
      const r = addLine(rsi(cs, 14), "#b388ff", 1.5, pane, { lastValueVisible: true });
      r.createPriceLine({ price: 70, color: css("--muted"), lineWidth: 1, lineStyle: LW.LineStyle.Dotted, axisLabelVisible: false });
      r.createPriceLine({ price: 30, color: css("--muted"), lineWidth: 1, lineStyle: LW.LineStyle.Dotted, axisLabelVisible: false }); pane++;
    }
    if (I.macd) {
      const m = macd(cs);
      const h = S.chart.addSeries(LW.HistogramSeries, { lastValueVisible: false, priceLineVisible: false }, pane); h.setData(m.hist); S.series.push(h);
      addLine(m.line, "#4cb7ff", 1.5, pane); addLine(m.sig, "#ff8a4c", 1.5, pane); pane++;
    }
    if (I.stoch) { const k = stoch(cs); const a = lineOf(k.k, "#4cb7ff", 1.5, pane, { lastValueVisible: true }); lineOf(k.d, "#ff8a4c", 1.5, pane); a.createPriceLine({ price: 80, color: css("--muted"), lineWidth: 1, lineStyle: LW.LineStyle.Dotted, axisLabelVisible: false }); a.createPriceLine({ price: 20, color: css("--muted"), lineWidth: 1, lineStyle: LW.LineStyle.Dotted, axisLabelVisible: false }); pane++; }
    if (I.atr) { lineOf(wilder(trArr(cs), 14), "#ffd166", 1.5, pane, { lastValueVisible: true }); pane++; }
    if (I.cci) { const a = lineOf(cci(cs, 20), "#e86bd0", 1.5, pane, { lastValueVisible: true }); a.createPriceLine({ price: 100, color: css("--muted"), lineWidth: 1, lineStyle: LW.LineStyle.Dotted, axisLabelVisible: false }); a.createPriceLine({ price: -100, color: css("--muted"), lineWidth: 1, lineStyle: LW.LineStyle.Dotted, axisLabelVisible: false }); pane++; }
    if (I.obv && cs.some(c => c[5])) { lineOf(obv(cs), "#5ec8c8", 1.5, pane, { lastValueVisible: true }); pane++; }
    if (I.adx) { const a = adx(cs, 14); lineOf(a.adx, "#ffffff", 1.5, pane, { lastValueVisible: true }); lineOf(a.pdi, css("--buy"), 1, pane); lineOf(a.mdi, css("--sell"), 1, pane); pane++; }
    if (I.willr) { lineOf(willr(cs, 14), "#b388ff", 1.5, pane, { lastValueVisible: true }); pane++; }
    if (I.mom) { lineOf(cl.map((v, i) => i >= 10 ? v - cl[i - 10] : null), "#4cb7ff", 1.5, pane, { lastValueVisible: true }); pane++; }
    try { const ps = S.chart.panes(); ps.forEach((p, i) => p.setStretchFactor(i === 0 ? 3 : 1)); } catch {}
    S.dirty = true;
  }
  function crossInfo(p) {
    const box = el("c3Ohlc"); if (!box) return;
    let c = null;
    if (p && p.time) { const t = p.time - OFF, cs = visibleCs(); const i = findIdx(cs, t); if (i >= 0) c = cs[i]; }
    if (!c) { const cs = visibleCs(); c = cs[cs.length - 1]; }
    if (!c) { box.textContent = ""; return; }
    const d = precisionOf(c[4]), up = c[4] >= c[1];
    box.innerHTML = `<span>O ${c[1].toFixed(d)}</span> <span>H ${c[2].toFixed(d)}</span> <span>L ${c[3].toFixed(d)}</span> <span style="color:var(--${up ? "buy" : "sell"})">C ${c[4].toFixed(d)}</span>`;
  }
  function findIdx(cs, t) { let lo = 0, hi = cs.length - 1, r = -1; while (lo <= hi) { const m = (lo + hi) >> 1; if (cs[m][0] <= t) { r = m; lo = m + 1; } else hi = m - 1; } return r; }

  /* ---------- time and price <-> screen ---------- */
  function xOf(t) {            // real time in seconds -> x pixel, also for times in the future or between bars
    const cs = visibleCs(), n = cs.length; if (!S.chart || !n) return null;
    const ts = S.chart.timeScale(), step = TFSEC[S.tf] || 60; let L;
    const i = findIdx(cs, t);
    if (i < 0) L = (t - cs[0][0]) / step;
    else if (i >= n - 1) L = n - 1 + (t - cs[n - 1][0]) / step;
    else L = i + (t - cs[i][0]) / (cs[i + 1][0] - cs[i][0]);
    const x = ts.logicalToCoordinate(L); return x == null ? null : x;
  }
  function tOf(x) {
    const cs = visibleCs(), n = cs.length; if (!S.chart || !n) return null;
    const L = S.chart.timeScale().coordinateToLogical(x); if (L == null) return null; const step = TFSEC[S.tf] || 60;
    if (L <= 0) return cs[0][0] + L * step;
    if (L >= n - 1) return cs[n - 1][0] + (L - (n - 1)) * step;
    const i = Math.floor(L); return cs[i][0] + (L - i) * (cs[i + 1][0] - cs[i][0]);
  }
  const yOf = p => (S.candle ? S.candle.priceToCoordinate(p) : null);
  const pOf = y => (S.candle ? S.candle.coordinateToPrice(y) : null);

  /* ---------- drawings ---------- */
  const COLORS = { trend: "#4cb7ff", ray: "#4cb7ff", hline: "#ffd166", rect: "#b388ff", fib: "#ffb84c", text: "#ffffff" };
  const FIB = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1];
  const uid = () => Math.random().toString(36).slice(2, 9);
  function saveDraws() { lsSet("c3.draw." + S.sym, S.draws.filter(d => !d.ai && !d.live)); }
  function loadDraws() { S.draws = lsGet("c3.draw." + S.sym, []); S.sel = null; }
  const allDraws = () => S.hide ? S.ephemeral.slice() : S.draws.concat(S.ai.filter(d => d.sym === S.sym), S.ephemeral);

  function geom(d) {                 // screen points for a drawing
    const W = cv.width / (window.devicePixelRatio || 1);
    const pt = q => { const x = xOf(q.t), y = yOf(q.p); return x == null || y == null ? null : { x, y }; };
    if (d.type === "hline") { const y = yOf(d.pts[0].p); return y == null ? null : { y, x1: 0, x2: W }; }
    if (d.type === "long" || d.type === "short") {
      const e = pt({ t: d.pts[0].t, p: d.pts[0].p }), xr = xOf(d.pts[0].t + d.w), ys = yOf(d.sl), yt = yOf(d.tp);
      if (!e || xr == null || ys == null || yt == null) return null; return { x1: e.x, x2: xr, ye: e.y, ys, yt };
    }
    if (d.type === "brush") { const L = d.pts.map(pt); return L.some(q => !q) ? null : { L }; }
    const a = pt(d.pts[0]); if (!a) return null; if (d.type === "text" || ONE_PT[d.type]) return { a };
    const b = pt(d.pts[1]); if (!b) return null;
    if (THREE[d.type]) { const c = pt(d.pts[2] || d.pts[1]); return c ? { a, b, c } : null; }
    return { a, b };
  }
  function drawAll() {
    if (!cv) return; const dpr = window.devicePixelRatio || 1, W = cv.width / dpr, H = cv.height / dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H);
    if (!S.chart || !S.candle) return;
    const plotW = S.chart.timeScale().width();
    ctx.save(); ctx.beginPath(); ctx.rect(0, 0, plotW, H); ctx.clip();
    for (const d of allDraws()) drawOne(d, plotW, d === S.sel);
    ctx.restore();
    if (S.pending) drawPending(plotW);
  }
  let LFS = 11;
  function label(txt, x, y, color, align) { ctx.font = LFS + "px ui-monospace, Menlo, monospace"; ctx.textAlign = align || "left"; ctx.textBaseline = "middle"; const w = ctx.measureText(txt).width + 8; const lx = align === "right" ? x - w : x; ctx.fillStyle = css("--bg") + "cc"; ctx.fillRect(lx, y - 8, w, 16); ctx.fillStyle = color; ctx.fillText(txt, align === "right" ? x - 4 : x + 4, y); }
  const H0 = () => cv.height / (window.devicePixelRatio || 1);
  function drawOne(d, plotW, sel) {
    const g = geom(d); if (!g) return; const col = d.color || COLORS[d.type] || "#4cb7ff"; const LW0 = d.lw || 1.6; ctx.lineWidth = sel ? LW0 + 1 : LW0; ctx.strokeStyle = col; ctx.fillStyle = col; LFS = d.fs || 11; const fa = def => (d.fa != null ? d.fa : def), ls = d.ls != null ? d.ls : d.dash ? 1 : 0, dashArr = ls === 1 ? [LW0 * 4 + 2, LW0 * 2 + 2] : ls === 2 ? [LW0, LW0 * 2 + 2] : []; ctx.setLineDash(dashArr);
    if (d.type === "trend" || d.type === "ray") {
      let { a, b } = g; if (d.type === "ray") { const dx = b.x - a.x, dy = b.y - a.y; if (Math.abs(dx) > 0.01) { const k = (plotW + 50 - a.x) / dx; b = { x: a.x + dx * k, y: a.y + dy * k }; } }
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke(); if (d.label) label(d.label, a.x + 4, a.y - 12, col);
    } else if (d.type === "hline") {
      ctx.beginPath(); ctx.moveTo(0, g.y); ctx.lineTo(plotW, g.y); ctx.stroke();
      label((d.label ? d.label + " " : "") + d.pts[0].p.toFixed(precisionOf(d.pts[0].p)), plotW, g.y - 9, col, "right");
    } else if (d.type === "rect") {
      const x = Math.min(g.a.x, g.b.x), y = Math.min(g.a.y, g.b.y), w = Math.abs(g.a.x - g.b.x), h = Math.abs(g.a.y - g.b.y);
      ctx.globalAlpha = fa(0.16); ctx.fillRect(x, y, w, h); ctx.globalAlpha = 1; ctx.strokeRect(x, y, w, h); if (d.label) label(d.label, x + 2, y + 10, col);
    } else if (d.type === "fib") {
      const p1 = d.pts[0].p, p2 = d.pts[1].p, xs = Math.min(g.a.x, g.b.x), xe = plotW;
      let prevY = null;
      FIB.forEach((l, i) => {
        const p = p2 - (p2 - p1) * l, y = yOf(p); if (y == null) return;
        if (prevY != null) { ctx.globalAlpha = i % 2 ? 0.07 : 0.13; ctx.fillRect(xs, Math.min(y, prevY), xe - xs, Math.abs(y - prevY)); ctx.globalAlpha = 1; }
        prevY = y; ctx.beginPath(); ctx.moveTo(xs, y); ctx.lineTo(xe, y); ctx.lineWidth = 1; ctx.stroke(); label(`${l} (${p.toFixed(precisionOf(p))})`, xs, y - 8, col);
      });
      ctx.lineWidth = 1; ctx.setLineDash([4, 4]); ctx.beginPath(); ctx.moveTo(g.a.x, g.a.y); ctx.lineTo(g.b.x, g.b.y); ctx.stroke();
    } else if (d.type === "extended" || d.type === "arrow" || d.type === "measure") {
      const { a, b } = g; let a2 = a, b2 = b;
      if (d.type === "extended") { const dx = b.x - a.x, dy = b.y - a.y, L = Math.hypot(dx, dy) || 1, k = (plotW + 2000) / L; a2 = { x: a.x - dx * k, y: a.y - dy * k }; b2 = { x: b.x + dx * k, y: b.y + dy * k }; }
      if (d.type === "measure") { const up = d.pts[1].p >= d.pts[0].p, mc = d.uc ? col : (up ? css("--buy") : css("--sell")); ctx.fillStyle = mc; ctx.strokeStyle = mc; ctx.globalAlpha = fa(0.14); ctx.fillRect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y)); ctx.globalAlpha = 1; }
      ctx.beginPath(); ctx.moveTo(a2.x, a2.y); ctx.lineTo(b2.x, b2.y); ctx.stroke();
      if (d.type === "arrow" || d.type === "measure") { const an = Math.atan2(b.y - a.y, b.x - a.x); ctx.beginPath(); ctx.moveTo(b.x, b.y); ctx.lineTo(b.x - 12 * Math.cos(an - 0.45), b.y - 12 * Math.sin(an - 0.45)); ctx.lineTo(b.x - 12 * Math.cos(an + 0.45), b.y - 12 * Math.sin(an + 0.45)); ctx.closePath(); ctx.fill(); }
      if (d.type === "measure") { const dp = d.pts[1].p - d.pts[0].p, pc = dp / d.pts[0].p * 100, bars = Math.round((d.pts[1].t - d.pts[0].t) / (TFSEC[S.tf] || 60)), sec = Math.abs(d.pts[1].t - d.pts[0].t), dur = sec >= 86400 ? (sec / 86400).toFixed(1) + " d" : sec >= 3600 ? (sec / 3600).toFixed(1) + " h" : Math.round(sec / 60) + " min"; label(`${dp >= 0 ? "+" : ""}${dp.toFixed(precisionOf(d.pts[0].p))} (${pc >= 0 ? "+" : ""}${pc.toFixed(2)}%)  ${bars} bars, ${dur}`, (a.x + b.x) / 2, Math.min(a.y, b.y) - 10, css("--fg"), "center"); }
    } else if (d.type === "vline") { ctx.beginPath(); ctx.moveTo(g.a.x, 0); ctx.lineTo(g.a.x, H0()); ctx.stroke();
    } else if (d.type === "hray") { ctx.beginPath(); ctx.moveTo(g.a.x, g.a.y); ctx.lineTo(plotW, g.a.y); ctx.stroke(); label(d.pts[0].p.toFixed(precisionOf(d.pts[0].p)), plotW, g.a.y - 9, col, "right");
    } else if (d.type === "cross") { ctx.beginPath(); ctx.moveTo(g.a.x, 0); ctx.lineTo(g.a.x, H0()); ctx.moveTo(0, g.a.y); ctx.lineTo(plotW, g.a.y); ctx.stroke();
    } else if (d.type === "arrowUp" || d.type === "arrowDn") { const up = d.type === "arrowUp", x = g.a.x, y = g.a.y, s0 = up ? 1 : -1; ctx.fillStyle = up ? css("--buy") : css("--sell"); ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x - 11, y + 18 * s0); ctx.lineTo(x - 4, y + 18 * s0); ctx.lineTo(x - 4, y + 34 * s0); ctx.lineTo(x + 4, y + 34 * s0); ctx.lineTo(x + 4, y + 18 * s0); ctx.lineTo(x + 11, y + 18 * s0); ctx.closePath(); ctx.fill();
    } else if (d.type === "brush") { ctx.lineJoin = "round"; ctx.lineCap = "round"; ctx.beginPath(); g.L.forEach((q, i) => i ? ctx.lineTo(q.x, q.y) : ctx.moveTo(q.x, q.y)); ctx.stroke();
    } else if (d.type === "ellipse") { const cx = (g.a.x + g.b.x) / 2, cy = (g.a.y + g.b.y) / 2, rx = Math.abs(g.a.x - g.b.x) / 2, ry = Math.abs(g.a.y - g.b.y) / 2; ctx.beginPath(); ctx.ellipse(cx, cy, Math.max(rx, 1), Math.max(ry, 1), 0, 0, 7); ctx.globalAlpha = fa(0.14); ctx.fill(); ctx.globalAlpha = 1; ctx.stroke();
    } else if (d.type === "triangle") { ctx.beginPath(); ctx.moveTo(g.a.x, g.a.y); ctx.lineTo(g.b.x, g.b.y); ctx.lineTo(g.c.x, g.c.y); ctx.closePath(); ctx.globalAlpha = fa(0.14); ctx.fill(); ctx.globalAlpha = 1; ctx.stroke();
    } else if (d.type === "channel") { const { a, b, c } = g, dx = b.x - a.x, yAt = Math.abs(dx) < 0.01 ? a.y : a.y + (b.y - a.y) * (c.x - a.x) / dx, off = c.y - yAt; ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke(); ctx.beginPath(); ctx.moveTo(a.x, a.y + off); ctx.lineTo(b.x, b.y + off); ctx.stroke(); ctx.globalAlpha = fa(0.1); ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.lineTo(b.x, b.y + off); ctx.lineTo(a.x, a.y + off); ctx.closePath(); ctx.fill(); ctx.globalAlpha = 1; ctx.setLineDash([5, 4]); ctx.beginPath(); ctx.moveTo(a.x, a.y + off / 2); ctx.lineTo(b.x, b.y + off / 2); ctx.stroke();
    } else if (d.type === "prange") { const x1 = Math.min(g.a.x, g.b.x), w = Math.abs(g.a.x - g.b.x), up = d.pts[1].p >= d.pts[0].p, mc = d.uc ? col : (up ? css("--buy") : css("--sell")); ctx.fillStyle = mc; ctx.strokeStyle = mc; ctx.globalAlpha = fa(0.16); ctx.fillRect(x1, Math.min(g.a.y, g.b.y), w, Math.abs(g.a.y - g.b.y)); ctx.globalAlpha = 1; ctx.strokeRect(x1, Math.min(g.a.y, g.b.y), w, Math.abs(g.a.y - g.b.y)); const dp = d.pts[1].p - d.pts[0].p; label(`${dp >= 0 ? "+" : ""}${dp.toFixed(precisionOf(d.pts[0].p))} (${(dp / d.pts[0].p * 100).toFixed(2)}%)`, x1 + w / 2, (g.a.y + g.b.y) / 2, css("--fg"), "center");
    } else if (d.type === "drange") { const x1 = Math.min(g.a.x, g.b.x), x2 = Math.max(g.a.x, g.b.x), bars = Math.round(Math.abs(d.pts[1].t - d.pts[0].t) / (TFSEC[S.tf] || 60)), sec = Math.abs(d.pts[1].t - d.pts[0].t), dur = sec >= 86400 ? (sec / 86400).toFixed(1) + " d" : sec >= 3600 ? (sec / 3600).toFixed(1) + " h" : Math.round(sec / 60) + " min"; ctx.globalAlpha = fa(0.12); ctx.fillRect(x1, 0, x2 - x1, H0()); ctx.globalAlpha = 1; ctx.beginPath(); ctx.moveTo(x1, 0); ctx.lineTo(x1, H0()); ctx.moveTo(x2, 0); ctx.lineTo(x2, H0()); ctx.stroke(); label(`${bars} bars, ${dur}`, (x1 + x2) / 2, 40, css("--fg"), "center");
    } else if (d.type === "text") {
      label(d.text || "Text", g.a.x, g.a.y, col);
    } else if (d.type === "long" || d.type === "short") {
      const x = g.x1, w = g.x2 - g.x1, buy = d.type === "long", e = d.pts[0].p, reward = Math.abs(d.tp - e), risk = Math.abs(e - d.sl), rr = risk > 0 ? reward / risk : 0;
      ctx.globalAlpha = fa(0.22); ctx.fillStyle = css("--buy"); ctx.fillRect(x, Math.min(g.ye, g.yt), w, Math.abs(g.yt - g.ye)); ctx.fillStyle = css("--sell"); ctx.fillRect(x, Math.min(g.ye, g.ys), w, Math.abs(g.ys - g.ye)); ctx.globalAlpha = 1;
      ctx.setLineDash([]); ctx.strokeStyle = css("--fg"); ctx.lineWidth = 1.2; ctx.beginPath(); ctx.moveTo(x, g.ye); ctx.lineTo(x + w, g.ye); ctx.stroke();
      const pr = precisionOf(e), pc = v => ((v - e) / e * 100 * (buy ? 1 : -1)).toFixed(2) + "%";
      label(`${buy ? "Buy" : "Sell"} ${e.toFixed(pr)}  RR ${rr.toFixed(2)}`, x, g.ye, css("--fg"));
      label(`TP ${d.tp.toFixed(pr)} (${pc(d.tp)})`, x, g.yt + (d.tp > e ? -9 : 9), css("--buy"));
      label(`SL ${d.sl.toFixed(pr)} (${pc(d.sl)})`, x, g.ys + (d.sl > e ? -9 : 9), css("--sell"));
      if (d.res) label(d.res, x + w, g.ye, css("--fg"), "right");
    }
    ctx.setLineDash([]); LFS = 11;
    if (sel) for (const h of handles(d)) { ctx.beginPath(); ctx.arc(h.x, h.y, 7, 0, 7); ctx.fillStyle = css("--bg"); ctx.fill(); ctx.lineWidth = 2; ctx.strokeStyle = css("--accent"); ctx.stroke(); }
  }
  function handles(d) {
    const g = geom(d); if (!g || d.locked) return [];
    if (d.type === "brush") return [];
    if (THREE[d.type]) return [{ k: "a", x: g.a.x, y: g.a.y }, { k: "b", x: g.b.x, y: g.b.y }, { k: "c", x: g.c.x, y: g.c.y }];
    if (ONE_PT[d.type]) return [{ k: "a", x: g.a.x, y: g.a.y }];
    if (d.type === "trend" || d.type === "ray" || d.type === "rect" || d.type === "fib" || LINEY[d.type] || BOXY[d.type]) return [{ k: "a", x: g.a.x, y: g.a.y }, { k: "b", x: g.b.x, y: g.b.y }];
    if (d.type === "hline") return [{ k: "m", x: 24, y: g.y }];
    if (d.type === "text") return [{ k: "a", x: g.a.x, y: g.a.y }];
    if (d.type === "long" || d.type === "short") { const mx = (g.x1 + g.x2) / 2; return [{ k: "e", x: g.x1, y: g.ye }, { k: "sl", x: mx, y: g.ys }, { k: "tp", x: mx, y: g.yt }, { k: "w", x: g.x2, y: g.ye }]; }
    return [];
  }
  function segDist(px, py, a, b) { const dx = b.x - a.x, dy = b.y - a.y, l2 = dx * dx + dy * dy; let t = l2 ? ((px - a.x) * dx + (py - a.y) * dy) / l2 : 0; t = Math.max(0, Math.min(1, t)); return Math.hypot(px - (a.x + t * dx), py - (a.y + t * dy)); }
  function hit(d, x, y) {
    const g = geom(d); if (!g) return false; const W = cv.width / (window.devicePixelRatio || 1);
    if (d.type === "hline") return Math.abs(y - g.y) < 14;
    if (d.type === "trend" || d.type === "arrow" || d.type === "measure") return segDist(x, y, g.a, g.b) < 14 || (d.type === "measure" && x >= Math.min(g.a.x, g.b.x) && x <= Math.max(g.a.x, g.b.x) && y >= Math.min(g.a.y, g.b.y) && y <= Math.max(g.a.y, g.b.y));
    if (d.type === "extended") { const dx = g.b.x - g.a.x, dy = g.b.y - g.a.y, L = Math.hypot(dx, dy) || 1, k = 4000 / L; return segDist(x, y, { x: g.a.x - dx * k, y: g.a.y - dy * k }, { x: g.b.x + dx * k, y: g.b.y + dy * k }) < 14; }
    if (d.type === "vline") return Math.abs(x - g.a.x) < 14;
    if (d.type === "hray") return Math.abs(y - g.a.y) < 14 && x >= g.a.x - 8;
    if (d.type === "cross") return Math.abs(x - g.a.x) < 14 || Math.abs(y - g.a.y) < 14;
    if (d.type === "arrowUp" || d.type === "arrowDn") return Math.abs(x - g.a.x) < 20 && Math.abs(y - g.a.y - (d.type === "arrowUp" ? 17 : -17)) < 24;
    if (d.type === "brush") { for (let i = 1; i < g.L.length; i++) if (segDist(x, y, g.L[i - 1], g.L[i]) < 14) return true; return false; }
    if (d.type === "triangle") return segDist(x, y, g.a, g.b) < 14 || segDist(x, y, g.b, g.c) < 14 || segDist(x, y, g.c, g.a) < 14;
    if (d.type === "channel") { const dx = g.b.x - g.a.x, yAt = Math.abs(dx) < 0.01 ? g.a.y : g.a.y + (g.b.y - g.a.y) * (g.c.x - g.a.x) / dx, off = g.c.y - yAt; return segDist(x, y, g.a, g.b) < 14 || segDist(x, y, { x: g.a.x, y: g.a.y + off }, { x: g.b.x, y: g.b.y + off }) < 14; }
    if (d.type === "drange") return x >= Math.min(g.a.x, g.b.x) - 8 && x <= Math.max(g.a.x, g.b.x) + 8;
    if (d.type === "ellipse" || d.type === "prange") { const x1 = Math.min(g.a.x, g.b.x), x2 = Math.max(g.a.x, g.b.x), y1 = Math.min(g.a.y, g.b.y), y2 = Math.max(g.a.y, g.b.y); return x >= x1 - 8 && x <= x2 + 8 && y >= y1 - 8 && y <= y2 + 8; }
    if (d.type === "ray") { const dx = g.b.x - g.a.x, dy = g.b.y - g.a.y; if (Math.abs(dx) < 0.01) return segDist(x, y, g.a, g.b) < 14; const k = (W + 50 - g.a.x) / dx; return segDist(x, y, g.a, { x: g.a.x + dx * k, y: g.a.y + dy * k }) < 14; }
    if (d.type === "rect") { const x1 = Math.min(g.a.x, g.b.x), x2 = Math.max(g.a.x, g.b.x), y1 = Math.min(g.a.y, g.b.y), y2 = Math.max(g.a.y, g.b.y); return x >= x1 - 8 && x <= x2 + 8 && y >= y1 - 8 && y <= y2 + 8; }
    if (d.type === "fib") { const x1 = Math.min(g.a.x, g.b.x); return x >= x1 - 8 && FIB.some(l => { const yy = yOf(d.pts[1].p - (d.pts[1].p - d.pts[0].p) * l); return yy != null && Math.abs(y - yy) < 12; }); }
    if (d.type === "text") return Math.abs(x - g.a.x) < 60 && Math.abs(y - g.a.y) < 16;
    if (d.type === "long" || d.type === "short") return x >= g.x1 - 8 && x <= g.x2 + 8 && y >= Math.min(g.ys, g.yt, g.ye) - 8 && y <= Math.max(g.ys, g.yt, g.ye) + 8;
    return false;
  }
  function topHit(x, y) { const L = allDraws(); for (let i = L.length - 1; i >= 0; i--) if (hit(L[i], x, y)) return L[i]; return null; }

  /* pointer handling for drawing and editing */
  function pointerPos(e) { const r = wrap.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }
  function snap(pos) {       // magnet: stick to the open, high, low or close of the nearest candle
    let t = tOf(pos.x), p = pOf(pos.y); if (t == null || p == null) return null;
    if (S.magnet) { const cs = visibleCs(), i = findIdx(cs, t); if (i >= 0) { const j = (i + 1 < cs.length && Math.abs(cs[i + 1][0] - t) < Math.abs(t - cs[i][0])) ? i + 1 : i, c = cs[j]; let best = null, bd = 18; for (const v of [c[1], c[2], c[3], c[4]]) { const y = yOf(v); if (y != null && Math.abs(y - pos.y) < bd) { bd = Math.abs(y - pos.y); best = v; } } if (best != null) { p = best; t = c[0]; } } }
    return { t, p };
  }
  let drag = null;
  function onDown(e) {
    const pos = pointerPos(e);
    if (S.tool !== "cursor") { e.preventDefault(); cv.setPointerCapture(e.pointerId); startDraw(pos); return; }
    if (S.sel) {
      const hs = handles(S.sel); let h = null; for (const q of hs) if (Math.hypot(q.x - pos.x, q.y - pos.y) < 22) { h = q; break; }
      if (h) { e.preventDefault(); cv.setPointerCapture(e.pointerId); drag = { k: h.k, d: S.sel, start: pos, orig: JSON.parse(JSON.stringify(S.sel)) }; return; }
      if (!S.sel.locked && hit(S.sel, pos.x, pos.y)) { e.preventDefault(); cv.setPointerCapture(e.pointerId); drag = { k: "move", d: S.sel, start: pos, orig: JSON.parse(JSON.stringify(S.sel)) }; return; }
      S.sel = null; syncPointer(); S.dirty = true; updateSelUi();
    }
  }
  function onMove(e) {
    const pos = pointerPos(e);
    if (S.pending && S.tool !== "cursor") { moveDraw(pos); return; }
    if (!drag) return; e.preventDefault();
    const d = drag.d, o = drag.orig, dx = pos.x - drag.start.x, dy = pos.y - drag.start.y;
    const tp = (q, x, y) => { const t = tOf(xOf(q.t) + x), p = pOf(yOf(q.p) + y); return t == null || p == null ? q : { t, p }; };
    if (drag.k === "move") {
      if (d.type === "hline") { const p = pOf(yOf(o.pts[0].p) + dy); if (p != null) d.pts[0].p = p; }
      else if (d.type === "long" || d.type === "short") { const e0 = tp(o.pts[0], dx, dy); d.pts[0] = e0; const dp = e0.p - o.pts[0].p; d.sl = o.sl + dp; d.tp = o.tp + dp; }
      else d.pts = o.pts.map(q => tp(q, dx, dy));
    } else if (drag.k === "a") { const s = snap(pos); if (s) d.pts[0] = s; }
    else if (drag.k === "b") { const s = snap(pos); if (s) d.pts[1] = s; }
    else if (drag.k === "c") { const s = snap(pos); if (s) d.pts[2] = s; }
    else if (drag.k === "m") { const p = pOf(pos.y); if (p != null) d.pts[0].p = p; }
    else if (drag.k === "e") { const t = tOf(pos.x); if (t != null) { const tail = o.pts[0].t + o.w; d.pts[0].t = t; d.w = Math.max(TFSEC[S.tf] * 2, tail - t); } }
    else if (drag.k === "sl") { const p = pOf(pos.y); if (p != null) d.sl = p; }
    else if (drag.k === "tp") { const p = pOf(pos.y); if (p != null) d.tp = p; }
    else if (drag.k === "w") { const t = tOf(pos.x); if (t != null) d.w = Math.max(TFSEC[S.tf] * 2, t - d.pts[0].t); }
    S.dirty = true;
  }
  function onUp(e) {
    if (S.pending && S.tool !== "cursor") { endDraw(pointerPos(e)); return; }
    if (drag) { drag = null; saveDraws(); S.dirty = true; }
  }
  /* creating */
  const ONE_TAP = { hline: 1, text: 1, long: 1, short: 1, vline: 1, hray: 1, cross: 1, arrowUp: 1, arrowDn: 1 };
  function startDraw(pos) {
    const s = snap(pos); if (!s) return;
    if (S.pending && S.pending.third) { S.pending.pts[2] = s; commit(S.pending); return; }
    if (S.pending && S.pending.second) { S.pending.pts[1] = s; if (THREE[S.pending.type]) { S.pending.third = true; S.pending.pts[2] = s; S.dirty = true; el("c3Hint").textContent = "Tap the third point"; return; } commit(S.pending); return; }
    if (ONE_TAP[S.tool]) { commit(newDrawing(S.tool, [s], s)); return; }
    if (S.tool === "brush") { S.pending = { type: "brush", pts: [s], down: pos, moved: false, id: uid() }; S.dirty = true; return; }
    S.pending = { type: S.tool, pts: THREE[S.tool] ? [s, s, s] : [s, s], down: pos, moved: false, id: uid() }; S.dirty = true;
  }
  function moveDraw(pos) { const s = snap(pos); if (!s || !S.pending) return; if (S.pending.third) { S.pending.pts[2] = s; S.dirty = true; return; } if (S.pending.type === "brush") { const L = S.pending.pts, q = L[L.length - 1], a = xOf(q.t), b = yOf(q.p); if (a == null || Math.hypot(pos.x - a, pos.y - b) > 4) L.push(s); S.pending.moved = true; S.dirty = true; return; } if (Math.hypot(pos.x - S.pending.down.x, pos.y - S.pending.down.y) > 8) S.pending.moved = true; S.pending.pts[1] = s; S.dirty = true; }
  function endDraw(pos) {
    const p = S.pending; if (!p) return; const s = snap(pos);
    if (p.type === "brush") { if (p.pts.length > 2) commit(p); else S.pending = null; S.dirty = true; return; }
    if (p.third) return;
    if (p.moved && s && THREE[p.type]) { p.pts[1] = s; p.pts[2] = s; p.third = true; S.dirty = true; el("c3Hint").textContent = "Tap the third point"; }
    else if (p.moved && s) { p.pts[1] = s; commit(p); }
    else if (!p.second) { p.second = true; S.dirty = true; el("c3Hint").textContent = "Tap where the line ends"; }
  }
  function newDrawing(type, pts, s) {
    const d = { id: uid(), type, pts, color: COLORS[type] };
    if (type === "text") { const t = window.prompt("Text for the chart", ""); if (!t) return null; d.text = t; }
    if (type === "long" || type === "short") {
      const cs = visibleCs(), i = Math.max(1, findIdx(cs, s.t)), a = atrAt(cs, Math.min(i, cs.length - 1)) || s.p * 0.002, buy = type === "long";
      d.sl = buy ? s.p - a : s.p + a; d.tp = buy ? s.p + 2 * a : s.p - 2 * a; d.w = (TFSEC[S.tf] || 60) * 20;
    }
    return d;
  }
  function commit(d) {
    if (!d) { S.pending = null; return; }
    { const df = lsGet("c3.dstyle." + d.type, null); if (df) for (const k of Object.keys(df)) if (d[k] == null || k === "color") d[k] = df[k]; }
    if (!d.id) d.id = uid(); delete d.second; delete d.moved; delete d.down; delete d.third;
    S.draws.push(d); S.pending = null; S.sel = d; setTool("cursor"); saveDraws(); syncPointer(); updateSelUi(); S.dirty = true; el("c3Hint").textContent = "";
  }
  function drawPending(plotW) { const p = S.pending; if (!p || ONE_TAP[p.type]) return; const d = { type: p.type, pts: p.pts, color: COLORS[p.type] }; ctx.save(); ctx.beginPath(); ctx.rect(0, 0, plotW, cv.height); ctx.clip(); drawOne(d, plotW, false); ctx.restore(); }
  function onTap(pos) {
    const d = topHit(pos.x, pos.y);
    S.sel = d && !d.live ? d : null; syncPointer(); updateSelUi(); S.dirty = true;
  }
  function syncPointer() { if (cv) cv.style.pointerEvents = (S.tool !== "cursor" || S.sel) ? "auto" : "none"; }
  function setTool(t) {
    S.tool = t; S.pending = null; if (t !== "cursor") S.sel = null; syncPointer();
    const hints = { extended: "Press and drag, or tap two points", arrow: "Press and drag, or tap two points", measure: "Drag from the start to the end of the move", prange: "Drag across the price range", drange: "Drag across the dates", ellipse: "Drag to size the ellipse", triangle: "Drag for two points, then tap the third", channel: "Drag the first line, then tap where the parallel line goes", brush: "Press and draw freely", vline: "Tap the time", hray: "Tap the price level", cross: "Tap the spot", arrowUp: "Tap the spot", arrowDn: "Tap the spot", trend: "Press and drag, or tap two points", ray: "Press and drag, or tap two points", rect: "Press and drag, or tap two corners", fib: "Press and drag from the swing start to its end", hline: "Tap the price level", text: "Tap where the text goes", long: "Tap the entry price", short: "Tap the entry price" };
    el("c3Hint").textContent = hints[t] || ""; updateSelUi(); S.dirty = true;
  }
  function updateSelUi() { const b = el("c3Del"); if (b) b.disabled = !S.sel; const sb = el("c3StyBtn"); if (sb) sb.disabled = !S.sel; const m = el("c3Mini"); if (m) m.hidden = !(S.sel || S.tool !== "cursor"); if (!S.sel) closeStyle(); else if (!el("c3Style").hidden) drawStyle(); }
  /* ---------- style panel: colour, thickness, line style, fill, text, lock, clone ---------- */
  const SWATCH = ["#ffffff", "#9aa4ad", "#ff5252", "#ff8a4c", "#ffd166", "#7bd88f", "#26a69a", "#4cb7ff", "#2962ff", "#b388ff", "#e86bd0", "#000000"];
  const FILLY = { rect: 1, ellipse: 1, triangle: 1, channel: 1, prange: 1, drange: 1, measure: 1, fib: 1, long: 1, short: 1 }, LINEW = { text: 1, arrowUp: 1, arrowDn: 1, long: 1, short: 1 }, TEXTY = { text: 1 }, NOLS = { text: 1, arrowUp: 1, arrowDn: 1, brush: 0 };
  function closeStyle() { const p = el("c3Style"); if (p) p.hidden = true; }
  function setStyle(patch) { const d = S.sel; if (!d || d.locked && !("locked" in patch)) return; Object.assign(d, patch); if (patch.color) d.uc = true; const keep = {}; for (const k of ["color", "lw", "ls", "fa", "fs", "uc"]) if (d[k] != null && k in patch || (k === "uc" && patch.color)) keep[k] = d[k]; if (Object.keys(keep).length) { const old = lsGet("c3.dstyle." + d.type, {}); lsSet("c3.dstyle." + d.type, Object.assign(old, keep)); } saveDraws(); S.dirty = true; }
  function drawStyle() {
    const p = el("c3Style"), d = S.sel; if (!p || !d) return; p.hidden = false; const col = d.color || COLORS[d.type] || "#4cb7ff", chip = (on, attr, t, extra) => `<button type="button" class="c3chip${on ? " on" : ""}" ${attr}${extra || ""}>${t}</button>`;
    let h = `<div class="stH"><b>${(TOOLS.find(t => t[0] === d.type) || [0, d.type])[1]}</b><button type="button" class="c3chip" id="stX">Done</button></div>`;
    if (!(d.type === "long" || d.type === "short")) h += `<div class="stR"><span>Colour</span><div class="stSw">${SWATCH.map(c => `<i data-sc="${c}" style="background:${c};${c.toLowerCase() === String(col).toLowerCase() ? "outline:3px solid var(--accent);outline-offset:1px" : ""}"></i>`).join("")}<label class="stCu"><input type="color" id="stCol" value="${/^#[0-9a-f]{6}$/i.test(col) ? col : "#4cb7ff"}"></label></div></div>`;
    if (!LINEW[d.type]) h += `<div class="stR"><span>Thickness</span><div>${[1, 2, 3, 4, 6].map(w => chip((d.lw || 1.6) === w || (!d.lw && w === 2 && false), `data-lw="${w}"`, w + "px")).join("")}</div></div>`;
    if (!NOLS[d.type] && !LINEW[d.type]) h += `<div class="stR"><span>Line</span><div>${[["Solid", 0], ["Dashed", 1], ["Dotted", 2]].map(([n, v]) => chip((d.ls != null ? d.ls : d.dash ? 1 : 0) === v, `data-ls="${v}"`, n)).join("")}</div></div>`;
    if (FILLY[d.type]) h += `<div class="stR"><span>Fill</span><input type="range" id="stFa" min="0" max="60" value="${Math.round((d.fa != null ? d.fa : 0.15) * 100)}" style="flex:1"></div>`;
    if (TEXTY[d.type]) h += `<div class="stR"><span>Text</span><input class="inp" id="stTx" maxlength="80" value="${esc(d.text || "")}" style="flex:1;min-width:0"></div>`;
    else if (["trend", "ray", "rect", "hline", "extended", "arrow"].includes(d.type)) h += `<div class="stR"><span>Label</span><input class="inp" id="stLb" maxlength="40" value="${esc(d.label || "")}" style="flex:1;min-width:0"></div>`;
    h += `<div class="stR"><span>Text size</span><div>${[["S", 11], ["M", 14], ["L", 18], ["XL", 24]].map(([n, v]) => chip((d.fs || 11) === v, `data-fs="${v}"`, n)).join("")}</div></div>`;
    h += `<div class="stR"><span></span><div>${chip(false, 'id="stClone"', "Clone")}${chip(false, 'id="stFront"', "To front")}${chip(!!d.locked, 'id="stLock"', d.locked ? "Unlock" : "Lock")}${chip(false, 'id="stDel"', "Delete")}</div></div>`;
    p.innerHTML = h;
  }
  function wireStyle() {
    const p = el("c3Style"); if (!p) return;
    p.addEventListener("click", e => {
      const d = S.sel; if (!d) return; const t = e.target;
      if (t.id === "stX") { closeStyle(); return; }
      if (t.dataset.sc) { setStyle({ color: t.dataset.sc }); drawStyle(); return; }
      if (t.dataset.lw) { setStyle({ lw: +t.dataset.lw }); drawStyle(); return; }
      if (t.dataset.ls) { setStyle({ ls: +t.dataset.ls, dash: false }); drawStyle(); return; }
      if (t.dataset.fs) { setStyle({ fs: +t.dataset.fs }); drawStyle(); return; }
      if (t.id === "stLock") { d.locked = !d.locked; saveDraws(); S.dirty = true; drawStyle(); return; }
      if (t.id === "stFront") { S.draws = S.draws.filter(x => x !== d).concat([d]); saveDraws(); S.dirty = true; return; }
      if (t.id === "stClone") { const c = JSON.parse(JSON.stringify(d)), sh = (TFSEC[S.tf] || 60) * 4; c.id = uid(); c.ai = false; c.locked = false; c.pts = c.pts.map(q => ({ t: q.t + sh, p: q.p })); S.draws.push(c); S.sel = c; saveDraws(); S.dirty = true; drawStyle(); return; }
      if (t.id === "stDel") { S.draws = S.draws.filter(x => x !== d); S.ai = S.ai.filter(x => x !== d); S.sel = null; saveDraws(); syncPointer(); updateSelUi(); S.dirty = true; }
    });
    p.addEventListener("input", e => { const t = e.target, d = S.sel; if (!d) return; if (t.id === "stCol") setStyle({ color: t.value }); else if (t.id === "stFa") setStyle({ fa: t.value / 100 }); else if (t.id === "stTx") { d.text = t.value; saveDraws(); S.dirty = true; } else if (t.id === "stLb") { d.label = t.value; saveDraws(); S.dirty = true; } });
  }

  function resizeOverlay() {
    if (!wrap || !cv) return; const r = wrap.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
    const w = Math.round(r.width * dpr), h = Math.round(r.height * dpr);
    if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; cv.style.width = r.width + "px"; cv.style.height = r.height + "px"; S.dirty = true; }
  }
  function loop() {
    if (!S.running) return;
    try {
      resizeOverlay();
      if (S.chart && S.candle) {
        const ts = S.chart.timeScale(), sig = [ts.logicalToCoordinate(0), ts.logicalToCoordinate(1), S.candle.priceToCoordinate(100), S.candle.priceToCoordinate(101), cv.width, cv.height, S.cs.length, S.replay.i].join("|");
        if (sig !== S.sig) { S.sig = sig; S.dirty = true; }
      }
      if (S.dirty) { S.dirty = false; drawAll(); }
    } catch (e) { /* never stop the loop */ }
    requestAnimationFrame(loop);
  }

  /* ---------- loading ---------- */
  const GOLDY = /^(GC=F|SI=F|XAUUSD=X|XAGUSD=X)$/;
  let basisAt = 0;
  async function basisUpdate() {
    const b = el("c3Basis"); if (!b) return; if (!GOLDY.test(S.sym) || (S.data && S.data.spot)) { b.textContent = ""; return; }
    if (Date.now() - basisAt < 60000) return; basisAt = Date.now();
    try { const r = await api("/api/c3/basis?sym=" + encodeURIComponent(S.sym)), x = r.basis; if (!x || x.error) { b.textContent = ""; return; } const g = x.basis, sg = (g >= 0 ? "+" : "") + g.toFixed(2); b.innerHTML = `Fut ${x.fut.toFixed(2)} · Spot ${x.spot.toFixed(2)} · gap <b>${sg}</b>`; b.title = (g >= 0 ? "Subtract " : "Add ") + Math.abs(g).toFixed(2) + " to futures levels for spot/Exness"; } catch { b.textContent = ""; }
  }
  async function load(force) {
    if (S.loading) return; S.loading = true; const k = key(), box = el("c3Status");
    try {
      if (!S.data || force !== "quiet") box.textContent = "Loading " + S.sym + "…";
      const wantSpot = lsGet("c3.spot", false) && GOLDY.test(S.sym) && !S.replay.on && S.resume == null, d = await api(`/api/c3/candles?sym=${encodeURIComponent(S.sym)}&tf=${S.tf}${S.resume != null && S.replay.on ? "&around=" + Math.floor(S.resume) : ""}${wantSpot ? "&spot=1" : ""}`);
      if (d.spotErr) hint("Spot feed not available (" + d.spotErr + "). Showing futures.");
      if (k !== key()) return;
      const changed = !S.cs.length || d.cs.length !== S.cs.length || (d.cs.length && S.cs.length && (d.cs[d.cs.length - 1][4] !== S.cs[S.cs.length - 1][4] || d.cs[d.cs.length - 1][0] !== S.cs[S.cs.length - 1][0]));
      S.data = d; S.name = d.name || S.sym; S.cs = d.cs; box.textContent = "";
      if (S.resume != null && S.replay.on) {
        const R = S.replay; let i = findIdx(S.cs, S.resume); S.resume = null;
        let fell = false; if (i < 30) { fell = true; i = Math.min(30, S.cs.length - 1); hint(d.deepErr ? "No " + S.tf + " candles that far back (" + d.deepErr + "). Replay starts at the earliest bars available." : "This timeframe has no older data, so replay starts at its first bars"); }
        R.i = i; el("c3Rs").min = 30; el("c3Rs").max = S.cs.length - 1; el("c3Rs").value = R.i; force = force === "quiet" ? undefined : force; S.keepRange = false;
        buildChart(); S.keepT = fell; replayRefresh(true); S.keepT = false; S.keepRange = false; header(); crossInfo(null); S.dirty = true; S.ready = true; return;
      }
      if (!S.chart || force !== "quiet") buildChart(); else if (changed && !S.replay.on) fillSeries();
      if (force !== "quiet" && !S.keepRange) { try { const n = S.cs.length; S.chart.timeScale().setVisibleLogicalRange({ from: Math.max(0, n - 120), to: n + 10 }); } catch {} }
      S.keepRange = false; header(); crossInfo(null); S.dirty = true; S.ready = true;
    } catch (e) { if (k !== key()) return; box.textContent = (e && e.message) || "Could not load prices"; if (e && e.locked && window.showUnlock) window.showUnlock(); }
    finally { S.loading = false; }
  }
  function header() {
    const d = S.data; if (!d) return; el("c3Sym").textContent = S.name; el("c3BarSym").textContent = S.sym.replace(/=F$|-USD$|=X$|^\^/g, ""); el("c3BarTf").textContent = (TFS.find(t => t[0] === S.tf) || [0, S.tf])[1];
    const p = S.replay.on ? visibleCs()[S.replay.i][4] : d.price, pc = d.prevClose; let ch = "";
    if (p != null) { const dp = precisionOf(p); el("c3Price").textContent = p.toFixed(dp); if (pc && !S.replay.on) { const df = p - pc, pct = df / pc * 100; ch = (df >= 0 ? "+" : "") + df.toFixed(dp) + " (" + (pct >= 0 ? "+" : "") + pct.toFixed(2) + "%)"; el("c3Price").style.color = df >= 0 ? css("--buy") : css("--sell"); el("c3Chg").textContent = ch; el("c3Chg").style.color = el("c3Price").style.color; } else { el("c3Chg").textContent = S.replay.on ? "replay" : ""; el("c3Price").style.color = ""; } }
    basisUpdate(); el("c3Price").style.color = el("c3Price").style.color; const star = el("c3Star"); const on = S.fav.some(f => f.sym === S.sym); star.textContent = on ? "★" : "☆"; star.classList.toggle("on", on);
  }
  function setSym(sym, name) {
    if (sym === S.sym && S.cs.length) { closeSheet(); return; }
    stopReplay(true); S.sym = sym; S.name = name || sym; lsSet("c3.sym", sym); S.cs = []; S.data = null; S.sel = null; S.pending = null; S.ai = S.ai.filter(d => d.sym === sym); loadDraws(); closeSheet(); renderFavBar(); load(); document.dispatchEvent(new CustomEvent("c3:symbol", { detail: { sym } }));
  }
  function setTf(tf) { if (tf === S.tf) return; if (S.replay.on) { const R = S.replay, c = S.cs[R.i]; S.resume = R.t || (c && c[0]); pauseReplay(); } S.tf = tf; lsSet("c3.tf", tf); S.cs = []; S.keepRange = false; renderTfs(); load(); }
  function renderTfs() { el("c3Tfs").innerHTML = TFS.map(([k, l]) => `<button type="button" class="c3chip${k === S.tf ? " on" : ""}" data-tf="${k}">${l}</button>`).join(""); const b = el("c3BarTf"); if (b) b.textContent = (TFS.find(t => t[0] === S.tf) || [0, S.tf])[1]; }

  /* ---------- favourites and instrument sheet ---------- */
  async function saveFav() { lsSet("c3.fav", S.fav); try { await api("/api/c3/fav", { method: "PUT", body: JSON.stringify({ fav: S.fav }) }); } catch {} }
  function toggleFav(sym, name) { const i = S.fav.findIndex(f => f.sym === sym); if (i >= 0) S.fav.splice(i, 1); else S.fav.push({ sym, name: name || sym }); saveFav(); renderFavBar(); header(); if (!el("c3Sheet").hidden) renderList(); }
  function renderFavBar() { if (window.c3WatchRender) window.c3WatchRender(); }
  const shortName = f => (f.name || f.sym).replace(/ (futures|Futures)$/, "").slice(0, 14);
  let catalog = null, cat = "fav", results = null, searchTimer = null;
  let sheetMode = "pick";
  async function openSheet(mode) { sheetMode = mode || "pick"; if (sheetMode === "add") cat = cat === "fav" ? "indices" : cat; el("c3Sheet").hidden = false; el("c3Q").value = ""; results = null; if (!catalog) { try { catalog = (await api("/api/c3/catalog")).cats; } catch { catalog = []; } } renderCats(); renderList(); }
  function closeSheet() { el("c3Sheet").hidden = true; if (window.c3WatchRender) { window.c3WatchRender(); wlLoad(); } }
  function renderCats() { const all = [{ id: "fav", name: "★ Favourites" }].concat((catalog || []).map(c => ({ id: c.id, name: c.name }))); el("c3Cats").innerHTML = all.map(c => `<button type="button" class="c3chip${c.id === cat ? " on" : ""}" data-cat="${c.id}">${esc(c.name)}</button>`).join(""); }
  function renderList() {
    let items = [], note = "";
    if (results) { items = results; if (!items.length) note = "Nothing found. Try the ticker, for example TSLA, BTC-USD, or ^GSPC."; }
    else if (cat === "fav") { items = S.fav; if (!items.length) note = "No favourites yet. Tap the star next to an instrument to add it."; }
    else { const c = (catalog || []).find(x => x.id === cat); items = c ? c.items : []; }
    el("c3List").innerHTML = (note ? `<p class="note" style="padding:12px 4px">${esc(note)}</p>` : "") + items.map(x => { const on = S.fav.some(f => f.sym === x.sym); return `<div class="c3row" data-sym="${esc(x.sym)}" data-name="${esc(x.name)}"><div class="c3rn"><b>${esc(x.name)}</b><span>${esc(x.sym)}${x.exch ? " · " + esc(x.exch) : ""}${x.type ? " · " + esc(x.type.toLowerCase()) : ""}</span></div><button type="button" class="c3s${on ? " on" : ""}" data-star="1" aria-label="${on ? "Remove from" : "Add to"} favourites">${on ? "★" : "☆"}</button></div>`; }).join("");
  }
  async function doSearch(q) { if (!q) { results = null; renderList(); return; } try { results = (await api("/api/c3/search?q=" + encodeURIComponent(q))).results || []; } catch { results = []; } renderList(); }

  /* ---------- indicators sheet ---------- */
  const INDS = [["On the price chart", [["vol", "Volume"], ["ema9", "EMA 9"], ["ema20", "EMA 20"], ["ema50", "EMA 50"], ["ema100", "EMA 100"], ["ema200", "EMA 200"], ["sma20", "SMA 20"], ["sma50", "SMA 50"], ["sma200", "SMA 200"], ["wma20", "WMA 20"], ["bb", "Bollinger bands"], ["vwap", "VWAP (resets each day)"], ["dc", "Donchian channel 20"], ["st", "Supertrend 10, 3"], ["ichi", "Ichimoku cloud"]]], ["In their own panel", [["rsi", "RSI 14"], ["macd", "MACD"], ["stoch", "Stochastic 14, 3, 3"], ["atr", "ATR 14"], ["cci", "CCI 20"], ["adx", "ADX 14 with DI+ and DI-"], ["willr", "Williams %R 14"], ["mom", "Momentum 10"], ["obv", "On balance volume"]]]];
  const CTYPES = [["candles", "Candles"], ["hollow", "Hollow"], ["bars", "Bars"], ["line", "Line"], ["area", "Area"], ["ha", "Heikin Ashi"]];
  function renderCn() {
    const C = cndl(), B = C.bUp || css("--buy"), D = C.bDn || css("--sell"), hex = v => /^#[0-9a-f]{6}$/i.test(v) ? v : "#888888";
    const row = (lbl, tg, a, av, b, bv) => `<div class="cnR"><label class="cnT"><input type="checkbox" data-tg="${tg}"${C[tg] ? " checked" : ""}> ${lbl}</label><span><input type="color" data-col="${a}" value="${hex(av)}"> <input type="color" data-col="${b}" value="${hex(bv)}"></span></div>`;
    el("c3CnBody").innerHTML = `<div class="c3sec">Presets</div><div class="c3grid">${Object.keys(CN_PRESETS).map(n => `<button type="button" class="c3chip" data-pre="${n}">${n}</button>`).join("")}</div>
      <div class="cnH"><span></span><span>Up &nbsp; Down</span></div>
      ${row("Body", "body", "bUp", B, "bDn", D)}${row("Borders", "border", "brUp", C.brUp || B, "brDn", C.brDn || D)}${row("Wick", "wick", "wUp", C.wUp || B, "wDn", C.wDn || D)}
      <div class="c3sec">Gold and silver price source</div>
      <div class="c3grid"><button type="button" class="c3chip${lsGet("c3.spot", false) ? "" : " on"}" data-spot="0">Futures (free, steady)</button><button type="button" class="c3chip${lsGet("c3.spot", false) ? " on" : ""}" data-spot="1">Spot (Twelve Data)</button></div>
      <p class="note" style="margin:4px 0 8px">Spot matches your broker's gold price and refreshes about once a minute. It needs TWELVE_KEY on the server. Replay always uses the futures history.</p>
      <div class="c3sec">Chart</div>
      <div class="cnR"><label class="cnT"><input type="checkbox" data-tg="grid"${C.grid ? " checked" : ""}> Grid lines</label></div>
      <div class="cnR"><span class="cnT">Background</span><span><input type="color" data-col="bg" value="${hex(C.bg || css("--bg"))}"> <button type="button" class="c3chip" id="cnBgReset">Default</button></span></div>
      <p class="note" style="margin:8px 0">Turn Body off for a wick-only look, or pick Hollow under Indicators, Chart type, for hollow candles.</p>
      <div style="display:flex;gap:8px"><button type="button" class="btn small ghost" id="cnReset">Reset all</button><button type="button" class="btn small" id="cnX" style="flex:1">Done</button></div>`;
  }
  function renderInds() {
    el("c3IndList").innerHTML = `<div class="c3sec">Chart type</div><div class="c3grid">${CTYPES.map(([k, n]) => `<button type="button" class="c3chip${S.ct === k ? " on" : ""}" data-ct="${k}">${n}</button>`).join("")}</div><label class="c3ind"><input type="checkbox" data-log="1"${S.log ? " checked" : ""}> Log price scale</label>`
      + INDS.map(([h, l]) => `<div class="c3sec">${h}</div>` + l.map(([k, n]) => `<label class="c3ind"><input type="checkbox" data-ind="${k}"${S.ind[k] ? " checked" : ""}> ${n}</label>`).join("")).join("");
  }

  /* ---------- replay and practice trades ---------- */
  function startReplay(idx) {
    if (!S.cs.length) return; const R = S.replay; R.on = true; R.i = idx != null ? Math.max(30, Math.min(S.cs.length - 1, idx)) : Math.max(30, S.cs.length - 1 - Math.min(150, Math.floor(S.cs.length / 3))); R.playing = false; R.trade = null; R.done = [];
    el("c3Replay").hidden = false; el("c3Rtrd").hidden = !showTrade; el("c3Rs").min = 30; el("c3Rs").max = S.cs.length - 1; el("c3Rs").value = R.i; replayRefresh(true); el("c3Rp").textContent = "Play"; el("c3RepBtn").classList.add("on");
  }
  let showTrade = true, rpMode = "random";
  function replaySheet() {
    let sh = el("c3RpSheet");
    if (!sh) { sh = document.createElement("div"); sh.className = "c3bs"; sh.id = "c3RpSheet"; sh.hidden = true; sh.innerHTML = `<div class="in" style="padding:0"></div>`; document.body.appendChild(sh); sh.addEventListener("click", e => { if (e.target === sh) sh.hidden = true; }); }
    const ic = { bar: "⇤", date: "📅", first: "⚑", random: "🎲" }, rows = [["bar", "Select bar"], ["date", "Select date…"], ["first", "Select the first available date"], ["random", "Random bar"]];
    sh.firstChild.innerHTML = rows.map(([k, t]) => `<button type="button" class="rpRow" data-k="${k}"><span class="rd${rpMode === k ? " on" : ""}"></span><span>${t}</span><i>${ic[k]}</i></button>`).join("")
      + `<div id="rpDate" class="rpRow" hidden style="gap:8px"><input type="date" id="rpDateIn" class="inp" style="flex:1"><button type="button" class="c3chip" id="rpDateGo">Start</button></div>`
      + `<div class="rpRow" style="gap:8px;border-top:1px solid var(--line)"><span style="white-space:nowrap">Strategy name</span><input class="inp" id="rpStrat" maxlength="40" value="${(lsGet("c3.strat", "My strategy") + "").replace(/"/g, "&quot;")}" style="flex:1;min-width:0"></div>`
      + `<button type="button" class="rpRow" id="rpAuto" style="border-top:1px solid var(--line)"><span class="ck">${autoShots() ? "✓" : ""}</span><span>Screenshot every trade (entry and exit)</span></button>`
      + `<button type="button" class="rpRow" id="rpTrd" style="border-top:1px solid var(--line)"><span class="ck">${showTrade ? "✓" : ""}</span><span>Show trading buttons</span></button>`;
    sh.hidden = false;
    const sn = el("rpStrat"); if (sn) sn.oninput = () => lsSet("c3.strat", sn.value.trim() || "My strategy");
    sh.firstChild.onclick = e => {
      const t = e.target.closest("button, .rpRow"); if (!t) return;
      if (t.id === "rpAuto") { lsSet("c3.autoshot", !autoShots()); replaySheet(); return; }
      if (t.id === "rpTrd") { showTrade = !showTrade; if (S.replay.on) el("c3Rtrd").hidden = !showTrade; replaySheet(); return; }
      if (t.id === "rpDateGo") { const v = el("rpDateIn").value; if (!v) return; const ts = Date.parse(v + "T00:00:00Z") / 1000; let i = S.cs.findIndex(c => c[0] >= ts); if (i < 0) i = S.cs.length - 1; sh.hidden = true; stopReplay(true); startReplay(i); return; }
      const k = t.dataset && t.dataset.k; if (!k) return; rpMode = k;
      if (k === "date") { replaySheet(); el("rpDate").hidden = false; return; }
      sh.hidden = true; stopReplay(true);
      if (k === "first") startReplay(30); else if (k === "random") startReplay(30 + Math.floor(Math.random() * Math.max(1, S.cs.length - 60))); else { startReplay(Math.floor(S.cs.length / 2)); hint("Drag the slider to pick the bar"); }
    };
  }
  function hint(t) { const h = el("c3Hint"); if (!h) return; h.textContent = t; h.style.display = "block"; setTimeout(() => { h.style.display = ""; }, 2500); }
  function stopReplay(silent) {
    const R = S.replay; if (!R.on) return; if (R.trade && S.cs[R.i]) closeTrade(S.cs[R.i][4], "replay ended", true); R.on = false; R.playing = false; clearInterval(R.timer); R.trade = null; S.ephemeral = []; el("c3Replay").hidden = true;
    if (S.data && S.data.deep) { S.cs = []; S.data = null; load(); return; }
    if (!silent) { fillSeries(); header(); crossInfo(null); }
  }
  function replayRefresh(rebuild) {
    const R = S.replay; if (!S.keepT && S.cs[R.i]) R.t = S.cs[R.i][0]; fillSeries(); header(); crossInfo(null); el("c3Rs").value = R.i;
    if (rebuild) { try { const n = R.i + 1; S.chart.timeScale().setVisibleLogicalRange({ from: Math.max(0, n - 100), to: n + 12 }); } catch {} }
    const t = R.trade, done = R.done, tot = done.reduce((a, x) => a + x.r, 0), w = done.filter(x => x.r > 0).length;
    el("c3Rsum").textContent = (done.length ? `${done.length} trades, ${w} won, total ${(tot >= 0 ? "+" : "") + tot.toFixed(2)}R` : "No practice trades yet") + (t ? ` · ${t.dir} open` : "");
    S.ephemeral = t ? [t.box] : []; S.dirty = true;
    if (R.pendShot) { const ps = R.pendShot; R.pendShot = null; setTimeout(() => { try { const id = takeShot(ps.note); if (id) ps.shots.push(id); } catch {} }, 90); }
  }
  function replayStep(n) {
    const R = S.replay; const next = Math.min(S.cs.length - 1, Math.max(30, R.i + n)); if (next === R.i && n > 0) { pauseReplay(); return; }
    const fwd = next > R.i; R.i = next;
    if (fwd && R.trade) checkTrade(S.cs[R.i]);
    replayRefresh(false);
    try { const ts = S.chart.timeScale(), n2 = R.i + 1, vr = ts.getVisibleLogicalRange(); if (vr && n2 > vr.to - 3) ts.scrollToPosition(10, false); } catch {}
  }
  function pauseReplay() { const R = S.replay; R.playing = false; clearInterval(R.timer); el("c3Rp").textContent = "Play"; }
  function toggleReplay() { const R = S.replay; if (R.playing) { pauseReplay(); return; } R.playing = true; el("c3Rp").textContent = "Pause"; R.timer = setInterval(() => replayStep(1), R.speed); }
  function openTrade(dir) {
    const R = S.replay; if (R.trade) { closeTrade(visibleCs()[R.i][4], "closed by you"); }
    const cs = S.cs, c = cs[R.i], a = atrAt(cs, R.i) || c[4] * 0.002, buy = dir === "BUY", e = c[4];
    const sl = buy ? e - R.slAtr * a : e + R.slAtr * a, tp = buy ? e + R.tpAtr * a : e - R.tpAtr * a;
    R.trade = { dir, e, sl, tp, shots: [], openT: c[0], box: { id: "rt", live: true, type: buy ? "long" : "short", pts: [{ t: c[0], p: e }], sl, tp, w: (TFSEC[S.tf] || 60) * 25 } };
    replayRefresh(false);
    if (autoShots()) setTimeout(() => { try { const id = takeShot(`${dir} entry ${e.toFixed(precisionOf(e))}`); if (id && R.trade) R.trade.shots.push(id); } catch {} }, 90);
  }
  function checkTrade(c) {
    const R = S.replay, t = R.trade; if (!t) return; const buy = t.dir === "BUY", risk = Math.abs(t.e - t.sl);
    const slHit = buy ? c[3] <= t.sl : c[2] >= t.sl, tpHit = buy ? c[2] >= t.tp : c[3] <= t.tp;
    if (slHit) closeTrade(t.sl, "stopped out"); else if (tpHit) closeTrade(t.tp, "target hit");
  }
  function closeTrade(px, why, now) {
    const R = S.replay, t = R.trade; if (!t) return; const buy = t.dir === "BUY", risk = Math.abs(t.e - t.sl), r = ((buy ? px - t.e : t.e - px) / risk);
    R.done.push({ dir: t.dir, r, why });
    try { document.dispatchEvent(new CustomEvent("c3:bt", { detail: { sym: S.sym, name: S.name, tf: S.tf, strat: lsGet("c3.strat", "My strategy"), dir: t.dir, e: t.e, sl: t.sl, tp: t.tp, r: Math.round(r * 100) / 100, why, openT: t.openT, closeT: (S.cs[S.replay.i] || [0])[0], at: Date.now(), shots: t.shots || [] } })); } catch {}
    if (autoShots()) { const note = `${t.dir} exit ${px.toFixed(precisionOf(px))} (${why}) ${r >= 0 ? "+" : ""}${r.toFixed(2)}R`; if (now) { const id = takeShot(note); if (id) t.shots.push(id); } else R.pendShot = { note, shots: t.shots }; } t.box.res = `${r >= 0 ? "+" : ""}${r.toFixed(2)}R ${why}`; S.draws.push(Object.assign({}, t.box, { id: uid(), live: true, ephemeralDone: true })); R.trade = null;
  }

  /* ---------- screenshots (kept on this device in IndexedDB) ---------- */
  const idb = () => new Promise((res, rej) => { try { const r = indexedDB.open("c3shots", 1); r.onupgradeneeded = () => r.result.createObjectStore("s", { keyPath: "id" }); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); } catch (e) { rej(e); } });
  const shotPut = async o => { try { const db = await idb(); await new Promise(res => { const tx = db.transaction("s", "readwrite"); tx.objectStore("s").put(o); tx.oncomplete = () => res(); tx.onerror = () => res(); }); shotPrune(); } catch {} };
  const shotGet = async id => { try { const db = await idb(); return await new Promise(res => { const r = db.transaction("s").objectStore("s").get(id); r.onsuccess = () => res(r.result || null); r.onerror = () => res(null); }); } catch { return null; } };
  const shotAll = async () => { try { const db = await idb(); return await new Promise(res => { const out = [], r = db.transaction("s").objectStore("s").openCursor(); r.onsuccess = () => { const c = r.result; if (c) { const v = c.value; out.push({ id: v.id, t: v.t, loose: v.loose, label: v.label, sym: v.sym, tf: v.tf }); c.continue(); } else res(out); }; r.onerror = () => res(out); }); } catch { return []; } };
  const shotDel = async ids => { try { const db = await idb(); await new Promise(res => { const tx = db.transaction("s", "readwrite"), st = tx.objectStore("s"); (Array.isArray(ids) ? ids : [ids]).forEach(i => st.delete(i)); tx.oncomplete = () => res(); tx.onerror = () => res(); }); } catch {} };
  async function shotPrune() { const all = await shotAll(); if (all.length > 400) { all.sort((a, b) => a.t - b.t); await shotDel(all.slice(0, all.length - 400).map(x => x.id)); } }
  function snapCanvas(label) {
    if (!S.chart || !cv) return null; try { drawAll(); } catch {}
    const base = S.chart.takeScreenshot(), sc = Math.min(1, 760 / base.width), out = document.createElement("canvas"); out.width = Math.round(base.width * sc); out.height = Math.round(base.height * sc) + 26;
    const g = out.getContext("2d"); g.fillStyle = css("--bg"); g.fillRect(0, 0, out.width, out.height);
    g.drawImage(base, 0, 26, out.width, out.height - 26); g.drawImage(cv, 0, 26, out.width, out.height - 26);
    g.fillStyle = css("--fg"); g.font = "600 13px ui-monospace, Menlo, monospace"; g.textBaseline = "middle"; g.fillText(label.slice(0, 90), 8, 13);
    return out.toDataURL("image/jpeg", 0.72);
  }
  function takeShot(note, loose) {
    const R = S.replay, c = S.cs[R.on ? R.i : S.cs.length - 1], when = c ? new Date(c[0] * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "";
    const lab = `${S.sym.replace(/=F$|-USD$|=X$|^\^/g, "")} ${(TFS.find(t => t[0] === S.tf) || [0, S.tf])[1]} · ${note} · ${when}`, data = snapCanvas(lab); if (!data) return null;
    const id = "s" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    shotPut({ id, data, t: Date.now(), sym: S.sym, tf: S.tf, label: note, loose: !!loose }); return id;
  }
  window.c3Shot = { get: shotGet, all: shotAll, del: shotDel, take: takeShot };
  const autoShots = () => lsGet("c3.autoshot", true);

  /* ---------- tool bar ---------- */
  const TOOLS = [["cursor", "Select"], ["trend", "Trend line"], ["ray", "Ray"], ["extended", "Extended line"], ["arrow", "Arrow"], ["hline", "Horizontal line"], ["hray", "Horizontal ray"], ["vline", "Vertical line"], ["cross", "Cross line"], ["channel", "Parallel channel"], ["brush", "Brush"], ["rect", "Rectangle"], ["ellipse", "Ellipse"], ["triangle", "Triangle"], ["fib", "Fib retracement"], ["measure", "Measure"], ["prange", "Price range"], ["drange", "Date range"], ["long", "Long position"], ["short", "Short position"], ["text", "Text"], ["arrowUp", "Arrow up"], ["arrowDn", "Arrow down"]];
  const TGROUPS = [["Lines", ["trend", "ray", "extended", "arrow", "hline", "hray", "vline", "cross", "channel", "brush"]], ["Shapes", ["rect", "ellipse", "triangle"]], ["Fibonacci", ["fib"]], ["Measure", ["measure", "prange", "drange"]], ["Positions", ["long", "short"]], ["Notes and marks", ["text", "arrowUp", "arrowDn"]]];
  const ONE_PT = { vline: 1, hray: 1, cross: 1, arrowUp: 1, arrowDn: 1 }, THREE = { channel: 1, triangle: 1 }, LINEY = { trend: 1, extended: 1, arrow: 1, measure: 1 }, BOXY = { rect: 1, prange: 1, drange: 1, ellipse: 1 };

  /* ---------- wiring ---------- */
  const openBs = id => { el(id).hidden = false; }, closeBs = id => { el(id).hidden = true; };
  function mount() {
    wrap = el("c3Wrap"); cv = el("c3Draw"); ctx = cv.getContext("2d");
    for (const id of ["c3TfSheet", "c3DrawSheet", "c3Ind", "c3Cn"]) el(id).addEventListener("click", e => { if (e.target === el(id)) closeBs(id); });
    el("c3TfBtn").onclick = () => openBs("c3TfSheet");
    el("c3Tfs").onclick = e => { const b = e.target.closest("[data-tf]"); if (b) { closeBs("c3TfSheet"); setTf(b.dataset.tf); } };
    el("c3DrawBtn").onclick = () => openBs("c3DrawSheet");
    el("c3Tools").innerHTML = TGROUPS.map(([h, l]) => `<div class="c3sec" style="grid-column:1/-1">${h}</div>` + l.map(k => `<button type="button" class="c3chip" data-t="${k}">${TOOLS.find(t => t[0] === k)[1]}</button>`).join("")).join("") + `<div class="c3sec" style="grid-column:1/-1">Manage</div><button type="button" class="c3chip" id="c3Undo">Undo last</button><button type="button" class="c3chip" id="c3Hide">Hide drawings</button><button type="button" class="c3chip" id="c3Clr">Clear all</button>`;
    el("c3Tools").onclick = e => {
      const b = e.target.closest("button"); if (!b) return;
      if (b.dataset.t) { closeBs("c3DrawSheet"); S.hide = false; setTool(b.dataset.t); return; }
      if (b.id === "c3Undo") { const l = S.draws.filter(d => !d.live); const d = l[l.length - 1]; if (d) { S.draws = S.draws.filter(x => x !== d); if (S.sel === d) S.sel = null; saveDraws(); syncPointer(); updateSelUi(); S.dirty = true; } return; }
      if (b.id === "c3Hide") { S.hide = !S.hide; b.textContent = S.hide ? "Show drawings" : "Hide drawings"; S.dirty = true; return; }
      if (b.id === "c3Clr") { if (b.dataset.arm) { S.draws = []; S.ai = S.ai.filter(d => d.sym !== S.sym); S.sel = null; saveDraws(); syncPointer(); updateSelUi(); S.dirty = true; b.textContent = "Clear all"; delete b.dataset.arm; closeBs("c3DrawSheet"); } else { b.dataset.arm = 1; b.textContent = "Tap again"; setTimeout(() => { if (b.dataset.arm) { delete b.dataset.arm; b.textContent = "Clear all"; } }, 3000); } }
    };
    el("c3Mag").onclick = () => { S.magnet = !S.magnet; lsSet("c3.magnet", S.magnet); el("c3Mag").textContent = "Magnet " + (S.magnet ? "on" : "off"); };
    el("c3Mag").textContent = "Magnet " + (S.magnet ? "on" : "off");
    el("c3Del").onclick = () => { if (S.sel) { S.draws = S.draws.filter(d => d !== S.sel); S.ai = S.ai.filter(d => d !== S.sel); S.sel = null; saveDraws(); syncPointer(); updateSelUi(); S.dirty = true; } };
    el("c3Done").onclick = () => { S.sel = null; setTool("cursor"); };
    el("c3StyBtn").onclick = () => { if (S.sel) drawStyle(); }; wireStyle();
    cv.addEventListener("pointerdown", onDown); cv.addEventListener("pointermove", onMove); cv.addEventListener("pointerup", onUp); cv.addEventListener("pointercancel", onUp);
    let down = null;
    wrap.addEventListener("pointerdown", e => { if (e.target === cv || e.target.closest("#c3Over,#c3Mini,#c3Style")) return; down = { ...pointerPos(e), t: Date.now() }; }, true);
    wrap.addEventListener("pointerup", e => { if (!down || S.tool !== "cursor") { down = null; return; } const p = pointerPos(e); if (Math.hypot(p.x - down.x, p.y - down.y) < 8 && Date.now() - down.t < 500) onTap(p); down = null; }, true);
    el("c3Sym").onclick = () => openSheet("pick"); el("c3Close").onclick = closeSheet;
    el("c3Cats").onclick = e => { const b = e.target.closest("[data-cat]"); if (b) { cat = b.dataset.cat; results = null; el("c3Q").value = ""; renderCats(); renderList(); } };
    el("c3Q").oninput = e => { clearTimeout(searchTimer); const q = e.target.value.trim(); searchTimer = setTimeout(() => doSearch(q), 350); };
    el("c3List").onclick = e => { const row = e.target.closest(".c3row"); if (!row) return; if (e.target.closest("[data-star]")) { toggleFav(row.dataset.sym, row.dataset.name); return; } if (sheetMode === "add") { if (!S.fav.some(f => f.sym === row.dataset.sym)) toggleFav(row.dataset.sym, row.dataset.name); closeSheet(); return; } setSym(row.dataset.sym, row.dataset.name); };
    el("c3Star").onclick = () => toggleFav(S.sym, S.name);
    el("c3Cfg").onclick = () => { renderCn(); openBs("c3Cn"); };
    el("c3Cn").addEventListener("click", e => { if (e.target === el("c3Cn")) closeBs("c3Cn"); });
    let cnT = 0; const cnApply = () => { cancelAnimationFrame(cnT); cnT = requestAnimationFrame(() => buildChart()); };
    el("c3CnBody").addEventListener("input", e => { const k = e.target.dataset.col; if (!k) return; const c = lsGet("c3.cndl", {}); c[k] = e.target.value; lsSet("c3.cndl", c); cnApply(); });
    el("c3CnBody").addEventListener("change", e => { const k = e.target.dataset.tg; if (!k) return; const c = lsGet("c3.cndl", {}); c[k] = e.target.checked; lsSet("c3.cndl", c); buildChart(); });
    el("c3CnBody").addEventListener("click", e => { const t = e.target; if (t.dataset.spot != null) { lsSet("c3.spot", t.dataset.spot === "1"); basisAt = 0; S.cs = []; S.data = null; load(); renderCn(); } else if (t.dataset.pre) { const c = Object.assign({}, lsGet("c3.cndl", {})); for (const k of ["bUp", "bDn", "brUp", "brDn", "wUp", "wDn"]) delete c[k]; Object.assign(c, CN_PRESETS[t.dataset.pre]); lsSet("c3.cndl", c); buildChart(); renderCn(); } else if (t.id === "cnReset") { lsSet("c3.cndl", {}); buildChart(); renderCn(); } else if (t.id === "cnBgReset") { const c = lsGet("c3.cndl", {}); delete c.bg; lsSet("c3.cndl", c); buildChart(); renderCn(); } else if (t.id === "cnX") closeBs("c3Cn"); });
    el("c3IndBtn").onclick = () => { renderInds(); openBs("c3Ind"); };
    el("c3IndList").onclick = e => { const b = e.target.closest("[data-ct]"); if (!b) return; S.ct = b.dataset.ct; lsSet("c3.ct", S.ct); buildChart(); renderInds(); };
    el("c3IndList").onchange = e => { if (e.target.dataset.log) { S.log = e.target.checked; lsSet("c3.log", S.log); buildChart(); return; } const k = e.target.dataset.ind; if (!k) return; S.ind[k] = e.target.checked; lsSet("c3.ind", S.ind); buildChart(); };
    el("c3RepBtn").onclick = () => { if (S.replay.on) { stopReplay(); el("c3RepBtn").classList.remove("on"); } else replaySheet(); };
    el("c3Rset").onclick = replaySheet;
    el("c3Cam").onclick = () => { const R = S.replay; const open = R.on && R.trade; const id = takeShot(open ? "manual (trade open)" : R.on ? "manual (replay)" : "manual", !open); if (!id) { hint("Could not take the screenshot"); return; } if (open) R.trade.shots.push(id); hint(open ? "Screenshot saved with this trade" : "Screenshot saved. Find it in Log, then Backtests"); };
    const setMax = on => { document.body.classList.toggle("c3max", on); el("c3Unmax").hidden = !on; lsSet("c3.max", on); S.dirty = true; setTimeout(() => { try { window.dispatchEvent(new Event("resize")); } catch {} }, 60); };
    el("c3Max").onclick = () => setMax(true); el("c3Unmax").onclick = () => setMax(false); window.c3ExitMax = () => setMax(false);
    const setRmin = on => { el("c3Replay").classList.toggle("min", on); el("c3Rmin").textContent = on ? "⌃" : "⌄"; lsSet("c3.rmin", on); S.dirty = true; };
    el("c3Rmin").onclick = () => setRmin(!el("c3Replay").classList.contains("min")); setRmin(!!lsGet("c3.rmin", false));
    try { const mq = matchMedia("(orientation:landscape) and (max-height:560px)"), f = () => { if (mq.matches) setRmin(true); }; mq.addEventListener("change", f); f(); } catch {}
    el("c3Rp").onclick = toggleReplay; el("c3Rn").onclick = () => { pauseReplay(); replayStep(1); }; el("c3Rb").onclick = () => { pauseReplay(); replayStep(-1); }; el("c3Rx").onclick = () => { stopReplay(); el("c3RepBtn").classList.remove("on"); };
    el("c3Rs").oninput = e => { pauseReplay(); const R = S.replay; R.i = +e.target.value; R.trade = null; replayRefresh(true); };
    el("c3Rsp").onchange = e => { S.replay.speed = +e.target.value; if (S.replay.playing) { clearInterval(S.replay.timer); S.replay.timer = setInterval(() => replayStep(1), S.replay.speed); } };
    el("c3Rbuy").onclick = () => openTrade("BUY"); el("c3Rsell").onclick = () => openTrade("SELL"); el("c3Rclose").onclick = () => { const R = S.replay; if (R.trade) { closeTrade(S.cs[R.i][4], "closed by you"); replayRefresh(false); } };
    el("c3Rsl").onchange = e => { S.replay.slAtr = Math.max(0.2, +e.target.value || 1); }; el("c3Rtp").onchange = e => { S.replay.tpAtr = Math.max(0.2, +e.target.value || 2); };
    renderTfs(); loadDraws();
    window.addEventListener("resize", () => { S.dirty = true; });
    api("/api/c3/fav").then(r => { if (r && Array.isArray(r.fav) && r.fav.length) { S.fav = r.fav; lsSet("c3.fav", S.fav); renderFavBar(); header(); } }).catch(() => {});
  }

  let mounted = false;
  function ensureMount() { if (!mounted && LW) { mounted = true; mount(); } }
  /* ---------- watchlist ---------- */
  let wlQ = {}, wlEditing = false, wlTimer = null, wlOn = false;
  const logoText = s => s.replace(/=F$|-USD$|=X$|^\^/g, "").slice(0, 8);
  const FLAG = { USD: "🇺🇸", EUR: "🇪🇺", GBP: "🇬🇧", JPY: "🇯🇵", AUD: "🇦🇺", NZD: "🇳🇿", CAD: "🇨🇦", CHF: "🇨🇭", CNY: "🇨🇳", CNH: "🇨🇳", HKD: "🇭🇰", SGD: "🇸🇬", SEK: "🇸🇪", NOK: "🇳🇴", DKK: "🇩🇰", MXN: "🇲🇽", ZAR: "🇿🇦", TRY: "🇹🇷", INR: "🇮🇳", BRL: "🇧🇷", PLN: "🇵🇱", KRW: "🇰🇷", RUB: "🇷🇺", ILS: "🇮🇱", THB: "🇹🇭", UGX: "🇺🇬", KES: "🇰🇪", NGN: "🇳🇬" };
  const COIN = { BTC: ["#f7931a", "₿"], ETH: ["#627eea", "Ξ"], SOL: ["#9945ff", "S"], XRP: ["#23292f", "X"], BNB: ["#f3ba2f", "B"], DOGE: ["#c2a633", "Ð"], ADA: ["#0033ad", "₳"], AVAX: ["#e84142", "A"], LINK: ["#2a5ada", "L"], LTC: ["#345d9d", "Ł"], DOT: ["#e6007a", "●"], MATIC: ["#8247e5", "M"], TRX: ["#eb0029", "T"], SHIB: ["#e4491c", "S"] };
  const BRAND = { AAPL: "#555555", MSFT: "#00a4ef", NVDA: "#76b900", TSLA: "#e31937", AMZN: "#ff9900", GOOGL: "#4285f4", GOOG: "#4285f4", META: "#0866ff", NFLX: "#e50914", AMD: "#ed1c24", PLTR: "#101010", COIN: "#0052ff", MSTR: "#d9232e", XOM: "#ed1b2d", CVX: "#0054a4", INTC: "#0071c5", DIS: "#113ccf", BA: "#1d439c", JPM: "#117aca", V: "#1a1f71", MA: "#eb001b", KO: "#f40009", NKE: "#111111", UBER: "#111111", PYPL: "#003087", SPY: "#c0392b", QQQ: "#0a8dc6" };
  const IDXF = { "^NDX": "🇺🇸", "^GSPC": "🇺🇸", "^DJI": "🇺🇸", "^RUT": "🇺🇸", "^VIX": "🇺🇸", "^IXIC": "🇺🇸", "NQ=F": "🇺🇸", "ES=F": "🇺🇸", "YM=F": "🇺🇸", "RTY=F": "🇺🇸", "^FTSE": "🇬🇧", "^GDAXI": "🇩🇪", "^FCHI": "🇫🇷", "^N225": "🇯🇵", "^HSI": "🇭🇰", "^STOXX50E": "🇪🇺", "^AXJO": "🇦🇺", "^BSESN": "🇮🇳", "^GSPTSE": "🇨🇦" };
  const MET = { "GC=F": ["#d4a017", "Au"], "SI=F": ["#9aa4ad", "Ag"], "HG=F": ["#b87333", "Cu"], "PL=F": ["#6c7a89", "Pt"], "PA=F": ["#5b6b7a", "Pd"], "XAUUSD=X": ["#d4a017", "Au"], "XAGUSD=X": ["#9aa4ad", "Ag"] };
  const ENG = { "CL=F": ["#1c1c1c", "🛢️"], "BZ=F": ["#1c1c1c", "🛢️"], "NG=F": ["#1565c0", "🔥"], "HO=F": ["#8d4b1f", "⛽"], "RB=F": ["#2e7d32", "⛽"] };
  function hue(s) { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 360; return `hsl(${h},55%,42%)`; }
  function c3Icon(sym, big) {
    const a = String(sym || ""), u = a.toUpperCase(), z = big ? "ic big" : "ic", one = (bg, inner, fs) => `<span class="${z}" style="background:${bg}${fs ? ";font-size:" + fs : ""}">${inner}</span>`;
    const fx = /^([A-Z]{3})([A-Z]{3})=X$/.exec(u);
    if (MET[u]) return one(MET[u][0], MET[u][1]);
    if (fx) return `<span class="${z} two"><span style="background:#2a2e39">${FLAG[fx[1]] || fx[1][0]}</span><span style="background:#2a2e39">${FLAG[fx[2]] || fx[2][0]}</span></span>`;
    const cr = /^([A-Z0-9]{2,6})-USD$/.exec(u); if (cr) { const c = COIN[cr[1]]; return one(c ? c[0] : hue(cr[1]), c ? c[1] : cr[1][0], "20px"); }
    if (ENG[u]) return one(ENG[u][0], ENG[u][1], "20px");
    if (IDXF[u]) return one("#2a2e39", IDXF[u], "22px");
    if (/=F$/.test(u)) return one(hue(u), logoText(a).slice(0, 2));
    const t = logoText(a).slice(0, 4); return one(BRAND[u] || hue(u), t, t.length > 3 ? "11px" : "14px");
  }
  window.c3Icon = c3Icon;
  const dispSym = s => { const u = String(s).toUpperCase(); const fx = /^([A-Z]{3})([A-Z]{3})=X$/.exec(u); if (fx) return fx[1] + fx[2]; return logoText(s); };
  window.c3DispSym = dispSym;
  window.c3WatchRender = function () {
    const box = document.getElementById("wlList"); if (!box) return;
    box.innerHTML = S.fav.map(f => { const q = wlQ[f.sym], pr = q ? q.price : null, ch = q && q.prev ? pr - q.prev : null, pc = ch != null ? ch / q.prev * 100 : null, up = ch >= 0, d = pr != null ? precisionOf(pr) : 2;
      return `<div class="wl" data-sym="${esc(f.sym)}" data-name="${esc(f.name)}">${c3Icon(f.sym)}<div class="nm"><b>${esc(dispSym(f.sym))}</b><span>${esc(f.name)}</span></div><div class="pr">${pr != null ? pr.toLocaleString("en", { minimumFractionDigits: d, maximumFractionDigits: d }) : "…"}${ch != null ? `<span style="color:var(--${up ? "buy" : "sell"})">${(up ? "+" : "") + ch.toFixed(d)} &nbsp;${(up ? "+" : "") + pc.toFixed(2)}%</span>` : ""}</div>${wlEditing ? `<button type="button" class="rm" data-rm="1" aria-label="Remove">✕</button>` : ""}</div>`; }).join("");
    document.getElementById("wlNote").textContent = S.fav.length ? "" : "Nothing here yet. Tap Add symbol to pick instruments.";
    document.getElementById("wlEdit").textContent = wlEditing ? "Done" : "Edit";
  };
  async function wlLoad() {
    if (!S.fav.length) return;
    try { const r = await api("/api/c3/quotes?syms=" + encodeURIComponent(S.fav.map(f => f.sym).join(","))); (r.quotes || []).forEach(q => { wlQ[q.sym] = q; }); } catch {}
    if (wlOn) window.c3WatchRender();
  }
  let wlMounted = false;
  window.c3WatchShow = function () {
    ensureMount(); wlOn = true;
    if (!wlMounted) {
      wlMounted = true;
      document.getElementById("wlAdd").onclick = () => openSheet("add");
      document.getElementById("wlEdit").onclick = () => { wlEditing = !wlEditing; window.c3WatchRender(); };
      document.getElementById("wlList").onclick = e => { const row = e.target.closest(".wl"); if (!row) return; if (e.target.closest("[data-rm]")) { toggleFav(row.dataset.sym, row.dataset.name); return; } if (wlEditing) return; setSym(row.dataset.sym, row.dataset.name); location.hash = "#chart"; };
    }
    window.c3WatchRender(); wlLoad(); clearInterval(wlTimer); wlTimer = setInterval(() => { if (!document.hidden) wlLoad(); }, 20000);
  };
  window.c3WatchHide = function () { wlOn = false; clearInterval(wlTimer); };
  window.c3Show = function () {
    if (!LW) { el("c3Status").textContent = "The chart library did not load. Check that vendor/lwc.js is in the repo."; return; }
    ensureMount();
    S.running = true; requestAnimationFrame(loop);
    if (!S.ready) load(); else load("quiet");
    clearInterval(S.timer); S.timer = setInterval(() => { if (!S.replay.on && !document.hidden && !drag && !S.pending) load("quiet"); }, 20000);
  };
  window.c3Hide = function () { S.running = false; clearInterval(S.timer); if (S.replay.playing) pauseReplay(); };
  window.c3Theme = function () { if (S.chart) buildChart(); };
  window.c3 = {   // used by the analysis stage
    state: S, pick: () => openSheet("pick"), candles: () => S.cs, tf: () => S.tf, sym: () => S.sym, tfSec: TFSEC, atrAt,
    addDrawings(list) { S.ai = S.ai.filter(d => d.sym !== S.sym).concat(list.map(d => Object.assign({ id: uid(), ai: true, sym: S.sym }, d))); S.dirty = true; },
    clearAi() { S.ai = []; S.dirty = true; },
    refresh() { S.dirty = true; },
  };
  const v = el("v-chart"); if (v && v.classList.contains("on")) window.c3Show();
  const w = el("v-watch"); if (w && w.classList.contains("on")) window.c3WatchShow();
})();

/* ---------- Settings tab: themes, Google sign-in, signal alerts, AI connectors, about ---------- */
(function () {
  "use strict";
  const el = id => document.getElementById(id);
  const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const api = (p, o) => window.api(p, o);
  let ST = null, open = null, msg = {}, gisLoaded = false;
  const put = body => api("/api/c3/settings", { method: "PUT", body: JSON.stringify(body) }).then(r => { ST = r; render(); return r; });

  function themeHtml() {
    const cur = window.getTheme ? window.getTheme() : "";
    return `<div class="card"><h3>Appearance</h3><div class="thg">${(window.THEMES || []).map(t => `<button type="button" data-th="${t[0]}" aria-pressed="${t[0] === cur}"><span class="sw" style="background:linear-gradient(135deg,${t[2]} 50%,${t[3]} 50%)"></span>${esc(t[1])}</button>`).join("")}</div></div>`;
  }
  function googleHtml() {
    const g = ST.google, u = g.user;
    let body;
    if (u) body = `<div class="gProf">${u.picture ? `<img src="${esc(u.picture)}" alt="" referrerpolicy="no-referrer">` : ""}<div style="min-width:0"><b>${esc(u.name)}</b><div class="note" style="margin:0">${esc(u.email)}</div></div></div><div class="actions" style="margin-top:10px"><button class="btn small" id="gOut" type="button">Sign out</button></div>`;
    else if (!g.clientId) body = `<p class="note">Google sign-in needs a free Google client ID.</p><ol class="note" style="margin:6px 0 0 18px;padding:0"><li>Open console.cloud.google.com, create a project, then APIs and Services, Credentials, Create credentials, OAuth client ID, type Web application.</li><li>Under Authorised JavaScript origins add your Chloe 3 address.</li><li>Copy the client ID and add it on Render as <b>GOOGLE_CLIENT_ID</b>, then redeploy.</li></ol>`;
    else body = `<p class="note">Sign in so alerts know which email to send to.</p><div id="gBtn" style="margin-top:8px;min-height:44px"></div>${msg.g ? `<p class="status err">${esc(msg.g)}</p>` : ""}`;
    return `<div class="card"><h3>Google account</h3>${body}</div>`;
  }
  function alertsHtml() {
    const a = ST.alerts, u = ST.google.user;
    return `<div class="card"><h3>Signal alerts by email</h3>
      <p class="note">When Chloe's scorer finds a BUY or SELL at or above your score, it sends it to your Google email through a free Zapier webhook.</p>
      <label class="tgl" style="margin:8px 0"><input type="checkbox" id="alOn"${a.on ? " checked" : ""}> Send me alerts</label>
      <label class="note">Minimum score <input class="inp" id="alMin" type="number" min="40" max="95" value="${a.min}" style="width:80px;display:inline-block"></label>
      <p class="note" style="margin-top:10px">Zapier webhook address</p>
      <div class="composer"><input class="inp" id="alHook" type="url" inputmode="url" placeholder="https://hooks.zapier.com/hooks/catch/…" value="${esc(a.hook)}"><button class="btn" id="alSave" type="button">Save</button></div>
      <details style="margin-top:8px"><summary class="note">How to set the Zap up</summary><ol class="note" style="margin:6px 0 0 18px;padding:0"><li>In Zapier make a Zap: trigger Webhooks by Zapier, Catch Hook. Copy its address into the box above.</li><li>Action: Gmail, Send Email. To = the <b>email</b> field, Subject = <b>subject</b>, Body = <b>text</b>.</li><li>Tap Send test alert below, then publish the Zap.</li></ol></details>
      <div class="actions" style="margin-top:10px"><button class="btn small" id="alTest" type="button"${a.hook ? "" : " disabled"}>Send test alert</button></div>
      ${!u ? `<p class="note" style="color:var(--warn)">Sign in with Google above first, otherwise no email address is attached.</p>` : ""}
      ${!ST.persistent ? `<p class="note" style="color:var(--warn)">Upstash is not connected, so these settings reset when the server restarts.</p>` : ""}
      ${msg.al ? `<p class="status">${esc(msg.al)}</p>` : ""}</div>`;
  }
  function aiHtml() {
    return `<div class="card"><h3>AI connectors</h3><p class="note">Add your own key for any AI you pay for or use free. Chloe's analysts will use the one you pick. Keys are saved on your server, never in the app files.</p>${ST.providers.map(p => `<div class="aiRow" data-id="${p.id}"><div class="top2"><div><b>${esc(p.name)}</b> <span class="by">${esc(p.by)}</span></div><span class="chipS${p.connected ? " ok" : ""}">${p.connected ? "Connected " + esc(p.hint) : "Not connected"}</span></div>
      ${open === p.id ? `<div class="act"><input class="inp" type="password" autocomplete="off" placeholder="Paste API key" id="key_${p.id}"><button class="btn small primary" data-a="save" type="button">Save</button><a class="note" href="${esc(p.url)}" target="_blank" rel="noopener">Get a key</a></div>` : `<div class="act"><button class="btn small" data-a="${p.connected ? "test" : "add"}" type="button">${p.connected ? "Test" : "Add key"}</button>${p.connected ? `<button class="btn small" data-a="add" type="button">Change</button><button class="btn small" data-a="rm" type="button">Remove</button><label class="note"><input type="radio" name="aiuse" data-a="use"${ST.ai === p.id ? " checked" : ""}> Use for analysts</label>` : ""}</div>`}
      ${msg[p.id] ? `<p class="status${/^OK/.test(msg[p.id]) ? "" : " err"}">${esc(msg[p.id])}</p>` : ""}</div>`).join("")}</div>`;
  }
  function otherHtml() {
    return `<div class="card"><h3>Other connections</h3>
      <div class="aiRow"><div class="top2"><div><b>TradingView alerts</b></div><span class="chipS${ST.tvKey ? " ok" : ""}">${ST.tvKey ? "Key set" : "TV_KEY missing"}</span></div><p class="note" style="margin:4px 0 0">Alerts from your own TradingView script post to <b>/tv/hook</b> on this server and land in the Log. TradingView needs a paid plan for webhooks.</p></div>
      <div class="aiRow"><div class="top2"><div><b>Zapier</b></div><span class="chipS${ST.alerts.hook ? " ok" : ""}">${ST.alerts.hook ? "Webhook saved" : "Not set"}</span></div><p class="note" style="margin:4px 0 0">Used for email alerts above. The same Zap can also post to Telegram, Sheets or Slack.</p></div>
      <div class="aiRow"><div class="top2"><div><b>Prices</b></div><span class="chipS ok">Free feed</span></div><p class="note" style="margin:4px 0 0">Charts and the watchlist use the free Yahoo Finance feed. It is unofficial and can be delayed or stop without notice.</p></div></div>`;
  }
  function aboutHtml() {
    return `<div class="card"><h3>About Chloe 3</h3>
      <p class="note">Chloe 3 is your trading workspace: a TradingView-style chart with drawing tools, indicators and replay, a watchlist of any instrument, news with analysis, and a log of every signal she scores.</p>
      <p class="note"><b>Analysts.</b> Four analysts feed each view: macro (rates, data and the news calendar), technical (structure and indicators), liquidity (sweeps and session highs and lows) and sentiment (positioning and headlines). The Analyse button on the chart that draws the full plan is the next update.</p>
      <p class="note"><b>Auto trading.</b> Chloe 3 does not place trades. Chloe 2's auto trader needed a MetaTrader server that has expired, so the Bot and Trade challenge are switched off. Chloe 3 scores signals from the free feed and records how each one would have done in Proof. You place trades yourself.</p>
      <p class="note"><b>Be honest with yourself.</b> No edge is proven yet. The Proof tab shows the real numbers. Treat every signal as an idea to check, risk only what you can lose, and never trade money you need.</p>
      <div class="actions"><button class="btn small" id="stPf" type="button">Open Proof of results</button></div></div>`;
  }
  let page = null;
  const PAGES = { look: ["Appearance", () => themeHtml()], google: ["Google account", () => googleHtml()], alerts: ["Signal alerts", () => alertsHtml()], ai: ["AI connectors", () => aiHtml()], other: ["Other connections", () => otherHtml()], about: ["About", () => aboutHtml()] };
  if (!document.getElementById("c3stCss")) { const st = document.createElement("style"); st.id = "c3stCss"; st.textContent = ".stM{display:flex;flex-direction:column;gap:14px}.stM .pf{display:flex;align-items:center;gap:14px;background:var(--surface,#1c1c1e);border-radius:22px;padding:18px}.stM .av{width:56px;height:56px;border-radius:50%;background:#a5546b;color:#fff;display:grid;place-items:center;font-size:24px;font-weight:600;overflow:hidden;flex:none}.stM .av img{width:100%;height:100%;object-fit:cover}.stM .grp{background:var(--surface,#1c1c1e);border-radius:22px;overflow:hidden}.stM .row{display:flex;align-items:center;gap:14px;width:100%;padding:16px 18px;background:none;border:0;border-bottom:1px solid rgba(128,128,128,.25);color:inherit;font:inherit;font-size:17px;text-align:left;cursor:pointer}.stM .row:last-child{border-bottom:0}.stM .row span.r{margin-left:auto;font-size:13px;opacity:.6}.stM .row i{font-style:normal;opacity:.5}.stBack{display:flex;align-items:center;gap:8px;background:none;border:0;color:inherit;font:inherit;font-size:20px;font-weight:600;padding:6px 0 12px;cursor:pointer}"; document.head.appendChild(st); }
  function menuHtml() {
    const u = ST.google.user, a = ST.alerts, n = ST.providers.filter(p => p.connected).length;
    const row = (k, ic, t, r) => `<button class="row" type="button" data-pg="${k}"><span>${ic}</span><span>${t}</span><span class="r">${esc(r || "")}</span><i>›</i></button>`;
    return `<div class="stM"><div class="pf"><div class="av">${u && u.picture ? `<img src="${esc(u.picture)}" alt="" referrerpolicy="no-referrer">` : esc((u ? u.name : "C").charAt(0).toUpperCase())}</div><div style="min-width:0"><b style="font-size:20px">${u ? esc(u.name) : "Chloe 3"}</b><div class="note" style="margin:2px 0 0">${u ? esc(u.email) : "Not signed in"}</div></div></div>
    <div class="grp">${row("look", "🎨", "Appearance", "")}${row("google", "👤", "Google account", u ? "Signed in" : "Sign in")}${row("alerts", "🔔", "Signal alerts", a.on ? "On" : "Off")}${row("ai", "🤖", "AI connectors", n ? n + " added" : "")}${row("other", "🔌", "Other connections", "")}</div>
    <div class="grp">${row("about", "ℹ️", "About Chloe 3", "")}</div></div>`;
  }
  function render() {
    const box = el("stg"); if (!box || !ST) return;
    if (open && document.activeElement && /^key_/.test(document.activeElement.id)) return;
    if (page && PAGES[page]) {
      box.innerHTML = `<button class="stBack" type="button" id="stBack">‹ ${PAGES[page][0]}</button>` + PAGES[page][1]();
      if (page === "google" && !ST.google.user && ST.google.clientId) initGoogle();
    } else box.innerHTML = menuHtml();
  }
  function initGoogle() {
    const draw = () => { try { window.google.accounts.id.initialize({ client_id: ST.google.clientId, callback: async r => { try { ST = await api("/api/c3/google", { method: "POST", body: JSON.stringify({ credential: r.credential }) }); msg.g = ""; } catch (e) { msg.g = e.message; } render(); } }); window.google.accounts.id.renderButton(el("gBtn"), { theme: "outline", size: "large", text: "signin_with", width: 260 }); } catch (e) { msg.g = "Google sign-in could not load"; } };
    if (window.google && window.google.accounts) return draw();
    if (gisLoaded) return; gisLoaded = true;
    const sc = document.createElement("script"); sc.src = "https://accounts.google.com/gsi/client"; sc.async = true; sc.onload = draw; sc.onerror = () => { gisLoaded = false; msg.g = "Could not reach Google"; render(); }; document.head.appendChild(sc);
  }
  async function onClick(e) {
    const pg = e.target.closest("[data-pg]"); if (pg) { page = pg.dataset.pg; render(); window.scrollTo(0, 0); return; }
    if (e.target.id === "stBack") { page = null; open = null; render(); return; }
    const th = e.target.closest("[data-th]"); if (th) { window.applyTheme(th.dataset.th); render(); return; }
    if (e.target.id === "gOut") { ST = await api("/api/c3/google/out", { method: "POST", body: "{}" }); render(); return; }
    if (e.target.id === "stPf") { location.hash = "#proof"; return; }
    if (e.target.id === "alSave") { try { await put({ alerts: { hook: el("alHook").value, on: el("alOn").checked, min: el("alMin").value } }); msg.al = "Saved"; } catch (er) { msg.al = er.message; } render(); return; }
    if (e.target.id === "alTest") { msg.al = "Sending…"; render(); try { await api("/api/c3/alert-test", { method: "POST", body: "{}" }); msg.al = "Test sent. Check your Zap history and your inbox."; } catch (er) { msg.al = er.message; } render(); return; }
    const row = e.target.closest(".aiRow[data-id]"), a = e.target.dataset && e.target.dataset.a; if (!row || !a) return; const id = row.dataset.id;
    if (a === "add") { open = id; render(); const i = el("key_" + id); if (i) i.focus(); return; }
    if (a === "save") { const v = el("key_" + id).value.trim(); open = null; msg[id] = ""; try { await put({ key: { id, key: v } }); } catch (er) { msg[id] = er.message; render(); } return; }
    if (a === "rm") { msg[id] = ""; await put({ key: { id, key: "" } }); return; }
    if (a === "use") { await put({ ai: id }); return; }
    if (a === "test") { msg[id] = "Testing…"; render(); try { const r = await api("/api/c3/test", { method: "POST", body: JSON.stringify({ id }) }); msg[id] = r.ok ? `OK, answered in ${r.ms} ms` : r.error; } catch (er) { msg[id] = er.message; } render(); }
  }
  let wired = false;
  window.c3SettingsShow = async function () {
    page = null;
    if (!wired) { wired = true; el("stg").addEventListener("click", onClick); el("stg").addEventListener("change", e => { if (e.target.id === "alOn") { put({ alerts: { on: e.target.checked } }).catch(er => { msg.al = er.message; render(); }); } }); }
    try { ST = await api("/api/c3/settings"); } catch (e) { if (e && e.locked && window.showUnlock) window.showUnlock(); el("stg").innerHTML = `<div class="card"><p class="status err">${esc(e.message)}</p></div>`; return; }
    render();
  };
  const v = document.getElementById("v-settings"); if (v && v.classList.contains("on")) window.c3SettingsShow();
})();

/* ---------- Explore tab: news, world events and social posts that can move markets ---------- */
(function () {
  "use strict";
  const el = id => document.getElementById(id);
  const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  let topic = "all", data = null, busy = false, err = "";
  const ago = t => { if (!t) return ""; const m = Math.round((Date.now() - t) / 60000); return m < 1 ? "just now" : m < 60 ? m + " min ago" : m < 1440 ? Math.round(m / 60) + " h ago" : Math.round(m / 1440) + " d ago"; };
  const TN = { markets: "Markets", banks: "Central banks", world: "World", energy: "Energy", gold: "Metals", crypto: "Crypto", social: "Social" };
  function draw() {
    const box = el("xpBox"); if (!box) return;
    const chips = [["all", "All"], ["markets", "Markets"], ["banks", "Central banks"], ["world", "World events"], ["energy", "Oil & energy"], ["gold", "Gold & metals"], ["crypto", "Crypto"], ["social", "Social"]];
    let body = "";
    if (busy && !data) body = `<p class="note">Loading the latest headlines…</p>`;
    else if (err) body = `<p class="status err">${esc(err)}</p>`;
    else if (data) {
      const items = data.items || [];
      body = items.length ? items.map(i => `<a class="xpCard${i.kind === "social" ? " soc" : ""}" href="${esc(i.link)}" target="_blank" rel="noopener"><b>${esc(i.title)}</b><div class="m"><span>${esc(i.source)}</span><span>${esc(ago(i.t))}</span><span class="tg">${esc(TN[i.topic] || i.topic)}</span></div></a>`).join("") : `<p class="note">Nothing found for this topic yet.</p>`;
      if ((topic === "all" || topic === "social") && !data.social) body = `<p class="note">Social posts could not be reached right now (Reddit and Bluesky sometimes block servers), so this shows news only.</p>` + body;
    }
    box.innerHTML = `<div style="display:flex;align-items:center;justify-content:space-between"><h2 class="h-sec" style="margin:0">Explore</h2><button type="button" class="c3chip" id="xpRef">${busy ? "Loading…" : "Refresh"}</button></div>
      <div class="pkTabs" id="xpTabs">${chips.map(([k, n]) => `<button type="button" class="c3chip" data-k="${k}" aria-pressed="${topic === k}">${n}</button>`).join("")}</div>${body}
      <p class="foot">Headlines come from Google News and public Reddit and Bluesky posts. X (Twitter) posts need a paid X account key, so they are not included. A headline is a reason to look at the chart, not a trade signal.</p>`;
  }
  async function load(force) {
    if (busy) return; busy = true; err = ""; draw();
    try { data = await window.api("/api/c3/explore?topic=" + topic); } catch (e) { err = e.locked ? "Enter your access code first." : e.message; if (e.locked && window.showUnlock) window.showUnlock(); }
    busy = false; draw();
  }
  window.c3ExploreShow = function () { if (!el("xpBox").dataset.w) { el("xpBox").dataset.w = 1; el("xpBox").addEventListener("click", e => { const k = e.target.closest("[data-k]"); if (k) { topic = k.dataset.k; data = null; load(); return; } if (e.target.id === "xpRef") { data = null; load(true); } }); } if (!data || Date.now() - data.at > 300000) load(); else draw(); };
})();

/* ---------- Backtest log, strategy verdict and paper trading account ---------- */
(function () {
  "use strict";
  const el = id => document.getElementById(id);
  const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const lsGet = (k, d) => { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } };
  const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };
  const fx = (n, d) => (n == null || !isFinite(n) ? "-" : (+n).toFixed(d == null ? 2 : d));
  const sgn = (n, d) => (n >= 0 ? "+" : "") + fx(n, d);
  const pr = p => p >= 1000 ? 1 : p >= 100 ? 2 : p >= 1 ? 3 : 5;
  const timers = {};
  /* store: this device first, then the server so it survives a cleared browser */
  const stores = {};
  function store(key, init) {
    if (stores[key]) return stores[key];
    const st = stores[key] = { d: lsGet("c3." + key, null) || init(), t: null, loaded: false };
    st.save = () => { st.d.u = Date.now(); lsSet("c3." + key, st.d); clearTimeout(st.t); st.t = setTimeout(() => { window.api("/api/c3/kv?k=" + key, { method: "PUT", body: JSON.stringify({ v: st.d }) }).catch(() => {}); }, 800); };
    st.load = async cb => { if (st.loaded) return; st.loaded = true; try { const r = await window.api("/api/c3/kv?k=" + key); if (r && r.v && (r.v.u || 0) > (st.d.u || 0)) { st.d = r.v; lsSet("c3." + key, st.d); if (cb) cb(); } else if (!r.v && (st.d.u || 0)) st.save(); } catch {} };
    return st;
  }
  const BT = store("bt", () => ({ u: 0, rows: [] }));
  const PP = store("paper", () => ({ u: 0, start: 1000, bal: 1000, risk: 1, atrK: 1.5, rr: 2, pos: [], hist: [] }));

  /* ----- statistics ----- */
  function stats(rows) {
    const n = rows.length, rs = rows.map(x => x.r), tot = rs.reduce((a, b) => a + b, 0), w = rs.filter(r => r > 0), l = rs.filter(r => r <= 0);
    const avg = n ? tot / n : 0, sd = n > 1 ? Math.sqrt(rs.reduce((a, r) => a + (r - avg) ** 2, 0) / (n - 1)) : 0, se = n > 1 ? sd / Math.sqrt(n) : 0;
    let eq = 0, peak = 0, dd = 0, streak = 0, worst = 0; const curve = [0];
    for (const r of rs) { eq += r; curve.push(eq); peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq); if (r <= 0) { streak++; worst = Math.max(worst, streak); } else streak = 0; }
    const gw = w.reduce((a, b) => a + b, 0), gl = Math.abs(l.reduce((a, b) => a + b, 0));
    return { n, wins: w.length, win: n ? w.length / n * 100 : 0, avg, se, lo: avg - 1.96 * se, hi: avg + 1.96 * se, tot, pf: gl ? gw / gl : (gw ? Infinity : 0), dd, worst, curve, best: rs.length ? Math.max(...rs) : 0, wrst: rs.length ? Math.min(...rs) : 0 };
  }
  function verdict(st) {
    if (st.n < 30) return { c: "var(--muted)", h: "Too early to tell", t: `You have ${st.n} trade${st.n === 1 ? "" : "s"}. A strategy needs at least 30 trades (100 is better) before the numbers mean anything. Keep testing, ideally on different symbols and different months.` };
    if (st.lo > 0) return { c: "var(--buy)", h: "Looks like it is working", t: `Average ${sgn(st.avg)}R per trade, and even the cautious estimate (${sgn(st.lo)}R) is above zero. Next, confirm it on paper trading in live markets before risking real money.` };
    if (st.avg > 0) return { c: "#e0b341", h: "Promising, not proven", t: `Average ${sgn(st.avg)}R per trade, but the range of likely results (${sgn(st.lo)}R to ${sgn(st.hi)}R) still includes losing money. Get more trades before trusting it.` };
    return { c: "var(--sell)", h: "Not working yet", t: `Average ${sgn(st.avg)}R per trade, so over time it loses. Change one rule at a time (entry, stop or target) and test again, or drop the strategy.` };
  }
  function curveSvg(cv) {
    if (cv.length < 2) return ""; const W = 320, H = 90, mn = Math.min(...cv, 0), mx = Math.max(...cv, 0), sp = mx - mn || 1;
    const pts = cv.map((v, i) => `${(i / (cv.length - 1) * W).toFixed(1)},${(H - (v - mn) / sp * (H - 8) - 4).toFixed(1)}`).join(" "), z = (H - (0 - mn) / sp * (H - 8) - 4).toFixed(1);
    return `<svg viewBox="0 0 ${W} ${H}" style="width:100%;height:90px;margin:6px 0" role="img" aria-label="Equity curve in R"><line x1="0" y1="${z}" x2="${W}" y2="${z}" stroke="var(--line)" stroke-dasharray="4 4"/><polyline fill="none" stroke="var(--accent)" stroke-width="2" points="${pts}"/></svg>`;
  }
  function tiles(st, unit) {
    const t = [["Trades", st.n], ["Win rate", st.n ? fx(st.win, 0) + "%" : "-"], ["Average", st.n ? sgn(st.avg) + "R" : "-"], ["Profit factor", st.n ? (st.pf === Infinity ? "∞" : fx(st.pf)) : "-"], ["Total", st.n ? sgn(st.tot) + "R" : "-"], ["Max drawdown", st.n ? "-" + fx(st.dd) + "R" : "-"]];
    return `<div class="btT">${t.map(([k, v]) => `<div><b>${v}</b><span>${k}</span></div>`).join("")}</div>`;
  }
  const dt = t => t ? new Date(t * 1000).toISOString().slice(0, 16).replace("T", " ") : "";

  /* ----- backtests ----- */
  let btStrat = "all", btSess = "all", armClear = false;
  const SESS = [["asia", "Asia", 0, 7], ["london", "London", 7, 12], ["overlap", "London + New York", 12, 16], ["ny", "New York", 16, 21], ["late", "Late and quiet", 21, 24]], DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const sessOf = t => { if (!t) return null; const h = new Date(t * 1000).getUTCHours(); return (SESS.find(x => h >= x[2] && h < x[3]) || SESS[4])[0]; };
  const localRange = (a, b) => { const o = -new Date().getTimezoneOffset() / 60, f = h => { const x = ((h + o) % 24 + 24) % 24; return String(Math.floor(x)).padStart(2, "0") + ":" + String(Math.round((x % 1) * 60)).padStart(2, "0"); }; return f(a) + " to " + f(b); };
  function sessTable(rows) {
    const by = {}; SESS.forEach(x => { by[x[0]] = []; }); rows.forEach(r => { const k = sessOf(r.openT); if (k) by[k].push(r); });
    const list = SESS.map(x => ({ k: x[0], name: x[1], a: x[2], b: x[3], st: stats(by[x[0]]) })), cand = list.filter(x => x.st.n >= 5).sort((p, q) => q.st.avg - p.st.avg), best = cand[0] && cand[0].st.avg > 0 ? cand[0] : null;
    const day = DAYS.map((d, i) => { const rr = rows.filter(r => r.openT && new Date(r.openT * 1000).getUTCDay() === i); return { d, st: stats(rr) }; }).filter(x => x.st.n);
    let msg;
    if (!rows.some(r => r.openT)) msg = "No trade times yet.";
    else if (!cand.length) msg = "Take at least 5 trades in a session before comparing sessions.";
    else if (!best) msg = "No session has a positive average yet.";
    else { const q = best.st.n >= 20 && best.st.lo > 0 ? "This looks reliable." : best.st.n >= 10 ? "An early sign, not proof." : "Only a hint so far, you need more trades."; msg = `${best.name} is the best so far: ${sgn(best.st.avg)}R average over ${best.st.n} trades, ${fx(best.st.win, 0)}% wins. ${q}`; }
    const mx = Math.max(0.01, ...list.map(x => Math.abs(x.st.avg)));
    return `<h3 class="h-sec">Best session</h3><p style="margin:0 0 6px;line-height:1.45">${msg}</p>` + list.map(x => `<button type="button" class="ppRow" data-sess="${x.k}" style="width:100%;background:none;border-left:0;border-right:0;border-bottom:0;color:inherit;font:inherit;text-align:left;cursor:pointer${btSess === x.k ? ";outline:2px solid var(--accent);outline-offset:-2px" : ""}"><div style="min-width:0;flex:1"><b>${x.name}${best && best.k === x.k ? " ★" : ""}</b><div class="note">${String(x.a).padStart(2, "0")}:00 to ${String(x.b).padStart(2, "0")}:00 UTC (${localRange(x.a, x.b)} your time)</div>${x.st.n ? `<div style="height:6px;border-radius:3px;margin-top:5px;width:${Math.max(4, Math.abs(x.st.avg) / mx * 100).toFixed(0)}%;background:var(--${x.st.avg >= 0 ? "buy" : "sell"})"></div>` : ""}</div><div style="text-align:right"><b class="${x.st.avg >= 0 ? "trBuy" : "trSell"}">${x.st.n ? sgn(x.st.avg) + "R" : "-"}</b><div class="note">${x.st.n} trades${x.st.n ? ", " + fx(x.st.win, 0) + "% won" : ""}</div></div></button>`).join("")
      + (day.length ? `<div class="note" style="margin-top:8px">By day: ${day.map(x => `${x.d} ${sgn(x.st.avg)}R (${x.st.n})`).join(" · ")}</div>` : "") + `<p class="note">Tap a session to show only its trades. Times are when the trade was opened.</p>`;
  }
  document.addEventListener("c3:bt", e => { const row = Object.assign({ id: Math.random().toString(36).slice(2, 9) }, e.detail); BT.d.rows.push(row); if (BT.d.rows.length > 2000) BT.d.rows.shift(); BT.save(); setTimeout(() => { BT.save(); if (!el("btWrap").hidden) drawBt(); }, 900); if (!el("btWrap").hidden) drawBt(); });
  function lightbox(id, loose) {
    let lb = el("btLb"); if (!lb) { lb = document.createElement("div"); lb.id = "btLb"; lb.style.cssText = "position:fixed;inset:0;z-index:30;background:#000e;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;padding:12px"; document.body.appendChild(lb); lb.addEventListener("click", async ev => { if (ev.target.id === "btLbX" || ev.target === lb) lb.hidden = true; if (ev.target.id === "btLbDel") { await window.c3Shot.del(ev.target.dataset.id); lb.hidden = true; drawBt(); } }); }
    lb.hidden = false; lb.innerHTML = `<p class="note" style="color:#fff">Loading…</p>`;
    window.c3Shot.get(id).then(o => { if (!o) { lb.innerHTML = `<p style="color:#fff">This screenshot is no longer stored on this device.</p><button class="btn" id="btLbX" type="button">Close</button>`; return; } lb.innerHTML = `<img src="${o.data}" alt="Chart screenshot" style="max-width:100%;max-height:78vh;border-radius:8px"><div style="display:flex;gap:8px"><a class="btn" download="chloe3-${esc(o.sym)}-${o.id}.jpg" href="${o.data}">Save image</a>${loose ? `<button class="btn" id="btLbDel" data-id="${o.id}" type="button">Delete</button>` : ""}<button class="btn" id="btLbX" type="button">Close</button></div>`; });
  }
  async function hydrate() { document.querySelectorAll("#btWrap img[data-shot]").forEach(async im => { const o = await window.c3Shot.get(im.dataset.shot); if (o) im.src = o.data; else im.style.display = "none"; }); }
  function drawBt() {
    const box = el("btWrap"); if (!box) return;
    const all = BT.d.rows, strats = [...new Set(all.map(x => x.strat || "My strategy"))];
    if (btStrat !== "all" && !strats.includes(btStrat)) btStrat = "all";
    const rows0 = btStrat === "all" ? all : all.filter(x => (x.strat || "My strategy") === btStrat), rows = btSess === "all" ? rows0 : rows0.filter(x => sessOf(x.openT) === btSess), st = stats(rows0), v = verdict(st);
    box.innerHTML = `<p class="note" style="margin:0 0 8px">Every practice trade you close in Replay is logged here. Set the strategy name in Replay, then ⚙.</p>
      <div class="pkTabs"><button type="button" class="c3chip" data-s="all" aria-pressed="${btStrat === "all"}">All (${all.length})</button>${strats.map(s => `<button type="button" class="c3chip" data-s="${esc(s)}" aria-pressed="${btStrat === s}">${esc(s)}</button>`).join("")}</div>
      ${st.n ? `<div class="trv" style="border-left:4px solid ${v.c}"><b style="color:${v.c};font-size:17px">${v.h}</b><p style="margin:6px 0 0;line-height:1.45">${v.t}</p></div>${tiles(st)}${curveSvg(st.curve)}
      <p class="note">Average ${sgn(st.avg)}R, likely range ${sgn(st.lo)}R to ${sgn(st.hi)}R. Longest losing run ${st.worst}. Best ${sgn(st.best)}R, worst ${sgn(st.wrst)}R. 1R is the amount you risk on one trade.</p>
      ${sessTable(rows0)}
      <h3 class="h-sec">Trades${btSess !== "all" ? " (" + (SESS.find(x => x[0] === btSess) || [0, ""])[1] + " only, " + rows.length + ")" : ""}</h3>${rows.slice(-60).reverse().map(x => `<div class="ppRow"><div style="min-width:0"><b>${esc((x.sym || "").replace(/=F$|-USD$|=X$|^\^/g, ""))}</b> ${esc(x.tf || "")} <span class="${x.dir === "BUY" ? "trBuy" : "trSell"}">${esc(x.dir)}</span><div class="note">${esc(x.strat || "")} · ${esc(dt(x.openT))} · ${esc(((SESS.find(q => q[0] === sessOf(x.openT)) || [0, ""])[1]))} · ${esc(x.why || "")}</div>${(x.shots || []).length ? `<div style="display:flex;gap:6px;margin-top:6px;flex-wrap:wrap">${x.shots.map(id => `<img data-shot="${id}" alt="Trade screenshot" style="width:84px;height:56px;object-fit:cover;border-radius:6px;border:1px solid var(--line);cursor:pointer;background:var(--surface)">`).join("")}</div>` : ""}</div><b class="${x.r >= 0 ? "trBuy" : "trSell"}">${sgn(x.r)}R</b></div>`).join("")}
      <div id="btLoose"></div>
      <p class="foot">Screenshots are saved on this device only. Replay results are optimistic: you can see how the chart looked before and after. Treat a good result as a reason to test on paper, not as proof.</p>
      <div class="actions"><button class="btn small" id="btClr" type="button">Clear backtest log</button></div>` : `<p class="note">No backtest trades yet. Open the Chart tab, tap Replay, pick a start, then use Buy and Sell as the chart plays forward. Each closed trade appears here with the result in R. Use the camera button on the chart to save screenshots.</p>`}`;
    hydrate(); window.c3Shot.all().then(L => { const lb = el("btLoose"), loose = L.filter(x => x.loose).sort((a, b) => b.t - a.t).slice(0, 24); if (!lb) return; lb.innerHTML = loose.length ? `<h3 class="h-sec">Saved screenshots (${loose.length})</h3><div style="display:flex;gap:6px;flex-wrap:wrap">${loose.map(x => `<img data-loose="${x.id}" data-shot="${x.id}" alt="Screenshot ${esc(x.label || "")}" style="width:96px;height:64px;object-fit:cover;border-radius:6px;border:1px solid var(--line);cursor:pointer">`).join("")}</div>` : ""; hydrate(); });
  }
  document.addEventListener("click", e => {
    const lo = e.target.closest("#btLoose [data-loose]"); if (lo) { lightbox(lo.dataset.loose, true); return; }
    const im = e.target.closest("#btWrap img[data-shot]"); if (im) { lightbox(im.dataset.shot, false); return; }
    const se = e.target.closest("#btWrap [data-sess]"); if (se) { btSess = btSess === se.dataset.sess ? "all" : se.dataset.sess; drawBt(); return; }
    const b = e.target.closest("#btWrap [data-s]"); if (b) { btStrat = b.dataset.s; drawBt(); return; }
    if (e.target.id === "btClr") { if (!armClear) { armClear = true; e.target.textContent = "Tap again to clear"; setTimeout(() => { armClear = false; const x = el("btClr"); if (x) x.textContent = "Clear backtest log"; }, 3000); return; } armClear = false; const ids = BT.d.rows.flatMap(r => r.shots || []); window.c3Shot.del(ids); BT.d.rows = []; BT.save(); drawBt(); }
  });
  document.addEventListener("c3:btset", e => { const d = e.detail || {}; BT.d.rows = BT.d.rows.filter(x => !(x.strat === d.strat && x.sym === d.sym)); for (const r of d.rows || []) BT.d.rows.push(Object.assign({ id: Math.random().toString(36).slice(2, 9) }, r)); while (BT.d.rows.length > 2000) BT.d.rows.shift(); btStrat = d.strat; BT.save(); drawBt(); });
  window.c3BtShow = () => { drawBt(); BT.load(drawBt); };

  /* ----- paper account ----- */
  let ppMsg = "", ppQ = {}, ppBusy = false;
  async function quote(sym) { const r = await window.api("/api/c3/quotes?syms=" + encodeURIComponent(sym)); const q = (r.quotes || [])[0]; if (!q) throw new Error("No price for " + sym); return q; }
  async function atr1h(sym) { const d = await window.api(`/api/c3/candles?sym=${encodeURIComponent(sym)}&tf=1h`); const cs = d.cs || []; return cs.length > 20 ? window.c3.atrAt(cs, cs.length - 1) : null; }
  async function openPos(o) {
    const P = PP.d; const q = await quote(o.sym), e = q.price, buy = o.dir === "BUY"; let sl = o.sl, tp = o.tp;
    if (sl == null) { const a = await atr1h(o.sym); if (!a) throw new Error("Not enough price history to size the stop"); sl = buy ? e - P.atrK * a : e + P.atrK * a; }
    if (tp == null) tp = buy ? e + P.rr * Math.abs(e - sl) : e - P.rr * Math.abs(e - sl);
    if ((buy && !(sl < e && tp > e)) || (!buy && !(sl > e && tp < e))) throw new Error("Stop and target are on the wrong side of the price " + fx(e, pr(e)));
    const eq = equity(P).eq, riskUsd = eq * P.risk / 100, units = riskUsd / Math.abs(e - sl);
    P.pos.push({ id: Math.random().toString(36).slice(2, 9), sym: o.sym, name: o.name || q.name || o.sym, dir: o.dir, e, sl, tp, units, riskUsd, openAt: Date.now(), src: o.src || "manual" }); PP.save();
  }
  function closePos(p, px, why) {
    const P = PP.d, buy = p.dir === "BUY", pnl = (buy ? px - p.e : p.e - px) * p.units, r = pnl / p.riskUsd;
    P.bal += pnl; P.pos = P.pos.filter(x => x !== p); P.hist.push({ id: p.id, sym: p.sym, name: p.name, dir: p.dir, e: p.e, x: px, sl: p.sl, tp: p.tp, pnl, r: Math.round(r * 100) / 100, why, openAt: p.openAt, closeAt: Date.now(), src: p.src }); if (P.hist.length > 1000) P.hist.shift(); PP.save();
  }
  function openPl(p) { const q = ppQ[p.sym]; if (!q) return 0; return (p.dir === "BUY" ? q.price - p.e : p.e - q.price) * p.units; }
  function equity(P) { const open = P.pos.reduce((a, p) => a + openPl(p), 0); return { eq: P.bal + open, open }; }
  async function refresh() {
    const P = PP.d; if (ppBusy || !P.pos.length) { draw(); return; } ppBusy = true;
    try {
      for (const sym of [...new Set(P.pos.map(p => p.sym))]) {
        let d; try { d = await window.api(`/api/c3/candles?sym=${encodeURIComponent(sym)}&tf=5m`); } catch { continue; }
        ppQ[sym] = { price: d.price };
        for (const p of P.pos.filter(x => x.sym === sym)) {
          const buy = p.dir === "BUY";
          for (const c of d.cs || []) {
            if (c[0] * 1000 <= p.openAt) continue;
            const slHit = buy ? c[3] <= p.sl : c[2] >= p.sl, tpHit = buy ? c[2] >= p.tp : c[3] <= p.tp;
            if (slHit) { closePos(p, p.sl, "stop hit"); break; } if (tpHit) { closePos(p, p.tp, "target hit"); break; }
          }
        }
      }
    } finally { ppBusy = false; draw(); }
  }
  function draw() {
    const box = el("ppWrap"); if (!box || box.hidden) return; const P = PP.d, E = equity(P), ret = (E.eq - P.start) / P.start * 100;
    const fav = lsGet("c3.fav", []), cur = (window.c3 && window.c3.sym()) || "GC=F", opts = [{ sym: cur, name: (window.c3 && window.c3.state.name) || cur }].concat(fav.filter(f => f.sym !== cur));
    const st = stats(P.hist.map(h => ({ r: h.r }))), v = verdict(st);
    box.innerHTML = `<div class="btT"><div><b>$${fx(E.eq)}</b><span>Equity</span></div><div><b class="${E.open >= 0 ? "trBuy" : "trSell"}">${sgn(E.open)}</b><span>Open P/L $</span></div><div><b class="${ret >= 0 ? "trBuy" : "trSell"}">${sgn(ret)}%</b><span>Since start</span></div></div>
      <div class="trv"><b>New paper trade</b><div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px"><select id="ppSym" class="inp" style="flex:1;min-width:140px">${opts.map(o => `<option value="${esc(o.sym)}">${esc(o.name)} (${esc(o.sym)})</option>`).join("")}</select></div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin:8px 0;align-items:center"><label class="note">Risk % <input class="inp" id="ppRisk" type="number" step="0.25" min="0.1" max="10" value="${P.risk}" style="width:70px"></label><label class="note">Stop (ATR) <input class="inp" id="ppAtr" type="number" step="0.25" min="0.25" value="${P.atrK}" style="width:70px"></label><label class="note">Target (R) <input class="inp" id="ppRr" type="number" step="0.5" min="0.5" value="${P.rr}" style="width:70px"></label></div>
      <div class="actions"><button class="btn" id="ppBuy" type="button" style="color:var(--buy)">Buy</button><button class="btn" id="ppSell" type="button" style="color:var(--sell)">Sell</button></div>
      <p class="note" id="ppMsg" role="status">${esc(ppMsg)}</p><p class="note">Fills at the latest price from the free feed, which can be delayed. Position size is your risk % of equity divided by the stop distance.</p></div>
      <h3 class="h-sec">Open positions (${P.pos.length})</h3>${P.pos.length ? P.pos.map(p => { const pl = openPl(p), d = pr(p.e); return `<div class="ppRow"><div><b>${esc(p.name)}</b> <span class="${p.dir === "BUY" ? "trBuy" : "trSell"}">${p.dir}</span><div class="note">Entry ${fx(p.e, d)} · SL ${fx(p.sl, d)} · TP ${fx(p.tp, d)} · risk $${fx(p.riskUsd)}</div></div><div style="text-align:right"><b class="${pl >= 0 ? "trBuy" : "trSell"}">${ppQ[p.sym] ? sgn(pl) : "…"}</b><div><button class="c3chip" data-cl="${p.id}" type="button">Close</button></div></div></div>`; }).join("") : `<p class="note">No open paper trades.</p>`}
      <h3 class="h-sec">Results</h3>${st.n ? `<div class="trv" style="border-left:4px solid ${v.c}"><b style="color:${v.c}">${v.h}</b><p style="margin:6px 0 0;line-height:1.45">${v.t}</p></div>${tiles(st)}${curveSvg(st.curve)}` : `<p class="note">Closed trades will show results here.</p>`}
      ${P.hist.slice(-30).reverse().map(h => `<div class="ppRow"><div><b>${esc(h.name)}</b> <span class="${h.dir === "BUY" ? "trBuy" : "trSell"}">${h.dir}</span><div class="note">${fx(h.e, pr(h.e))} to ${fx(h.x, pr(h.x))} · ${esc(h.why)}${h.src && h.src !== "manual" ? " · from " + esc(h.src) : ""}</div></div><div style="text-align:right"><b class="${h.pnl >= 0 ? "trBuy" : "trSell"}">${sgn(h.pnl)}</b><div class="note">${sgn(h.r)}R</div></div></div>`).join("")}
      <div class="trv" style="margin-top:14px"><b>Account</b><div style="display:flex;gap:8px;align-items:center;margin-top:8px;flex-wrap:wrap"><label class="note">Starting balance $ <input class="inp" id="ppStart" type="number" min="10" step="10" value="${P.start}" style="width:100px"></label><button class="btn small" id="ppReset" type="button">Reset account</button></div></div>`;
  }
  document.addEventListener("change", e => { if (!e.target.closest("#ppWrap")) return; const P = PP.d, v = +e.target.value; if (e.target.id === "ppRisk" && v > 0) P.risk = Math.min(10, v); if (e.target.id === "ppAtr" && v > 0) P.atrK = v; if (e.target.id === "ppRr" && v > 0) P.rr = v; PP.save(); });
  let armReset = false;
  document.addEventListener("click", async e => {
    const w = e.target.closest("#ppWrap"); if (!w) return; const P = PP.d;
    const cl = e.target.closest("[data-cl]"); if (cl) { const p = P.pos.find(x => x.id === cl.dataset.cl); if (p) { try { const q = await quote(p.sym); closePos(p, q.price, "closed by you"); } catch (er) { ppMsg = er.message; } draw(); } return; }
    if (e.target.id === "ppBuy" || e.target.id === "ppSell") { const sel = el("ppSym"), sym = sel.value, nm = (sel.selectedOptions[0].textContent || "").replace(/\s*\(.*\)$/, ""); ppMsg = "Placing…"; draw(); try { await openPos({ sym, name: nm, dir: e.target.id === "ppBuy" ? "BUY" : "SELL" }); ppMsg = "Paper trade opened."; ppQ[sym] = await quote(sym); } catch (er) { ppMsg = er.message || "Could not open the trade"; } draw(); return; }
    if (e.target.id === "ppReset") { if (!armReset) { armReset = true; e.target.textContent = "Tap again to reset"; setTimeout(() => { armReset = false; const x = el("ppReset"); if (x) x.textContent = "Reset account"; }, 3000); return; } armReset = false; const s = Math.max(10, +el("ppStart").value || 1000); PP.d = Object.assign({}, PP.d, { start: s, bal: s, pos: [], hist: [] }); stores.paper.d = PP.d; PP.save(); draw(); }
  });
  window.c3Paper = { open: async o => { await openPos(o); }, show: () => window.c3PaperShow() };
  window.c3PaperShow = () => { draw(); PP.load(() => { draw(); refresh(); }); refresh(); clearInterval(timers.pp); timers.pp = setInterval(() => { const w = el("ppWrap"); if (!w || w.hidden || document.hidden) return; refresh(); }, 20000); };
})();

/* ---------- Trinity: every connected AI, one brain ---------- */
(function () {
  "use strict";
  const el = id => document.getElementById(id);
  const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const lsGet = (k, d) => { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } };
  const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };
  let sym = null, name = "", provs = null, busy = false, step = "", res = null, err = "", question = "", hist = lsGet("c3.trinity", []);
  const fmt = p => p == null ? "-" : p >= 1000 ? (+p).toFixed(1) : p >= 100 ? (+p).toFixed(2) : p >= 1 ? (+p).toFixed(4) : (+p).toFixed(5);
  const tsf = t => new Date(t * 1000).toISOString().slice(5, 16).replace("T", " ");
  const blk = (label, cs, n) => `${label} (time UTC, open, high, low, close)\n` + cs.slice(-n).map(c => `${tsf(c[0])} ${fmt(c[1])} ${fmt(c[2])} ${fmt(c[3])} ${fmt(c[4])}`).join("\n");
  const ago = t => { const m = Math.round((Date.now() - t) / 60000); return m < 60 ? m + " min ago" : m < 1440 ? Math.round(m / 60) + " h ago" : Math.round(m / 1440) + " d ago"; };

  async function context() {
    const c = window.c3, s = sym || c.sym(), tfs = ["1d", "4h", "1h", "15m", "5m"], D = {};
    step = "Reading prices…"; draw();
    const rs = await Promise.all(tfs.map(tf => window.api(`/api/c3/candles?sym=${encodeURIComponent(s)}&tf=${tf}`).catch(() => null)));
    tfs.forEach((tf, i) => { D[tf] = rs[i] && rs[i].cs ? rs[i].cs : []; });
    const nm = (rs.find(r => r && r.name) || {}).name || name || s; name = nm;
    if (D["1h"].length < 30) throw new Error("Not enough price history for " + s);
    const price = (rs.find(r => r && r.price != null) || {}).price != null ? rs.find(r => r && r.price != null).price : D["1h"][D["1h"].length - 1][4];
    const a1h = c.atrAt(D["1h"], D["1h"].length - 1), d1 = D["1d"], hi20 = d1.length ? Math.max(...d1.slice(-20).map(x => x[2])) : null, lo20 = d1.length ? Math.min(...d1.slice(-20).map(x => x[3])) : null;
    const sma = (cs, n) => cs.length >= n ? cs.slice(-n).reduce((a, x) => a + x[4], 0) / n : null, s20 = sma(D["4h"], 20), s50 = sma(D["4h"], 50);
    let L = [`Instrument: ${nm} (${s}). Time now: ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC. Latest price: ${fmt(price)}.`, `1H ATR(14): ${fmt(a1h)}. 20-day high ${fmt(hi20)}, 20-day low ${fmt(lo20)}. 4H close vs SMA20: ${s20 ? (D["4h"][D["4h"].length - 1][4] > s20 ? "above" : "below") : "n/a"} (${fmt(s20)}), vs SMA50: ${s50 ? (D["4h"][D["4h"].length - 1][4] > s50 ? "above" : "below") : "n/a"} (${fmt(s50)}).`];
    if (d1.length) L.push(blk("Daily candles, last 25", d1, 25));
    L.push(blk("4H candles, last 36", D["4h"], 36), blk("1H candles, last 36", D["1h"], 36), blk("15M candles, last 30", D["15m"], 30));
    step = "Checking news and events…"; draw();
    let cal = []; try { cal = (await window.api("/api/calendar")).events || []; } catch {}
    let rules = null;
    const soon = cal.filter(x => x.t > Date.now() - 3600e3 && x.t < Date.now() + 48 * 3600e3 && x.impact !== "Low").slice(0, 12);
    L.push("Scheduled news in the next 48 hours: " + (soon.length ? soon.map(x => `${x.cur} ${x.title} (${x.impact}, ${tsf(x.t / 1000)} UTC, forecast ${x.forecast || "n/a"}, previous ${x.previous || "n/a"})`).join("; ") : "none in the feed."));
    let heads = []; try { heads = ((await window.api("/api/c3/explore?topic=all")).items || []).slice(0, 14); } catch {}
    L.push("Recent headlines: " + (heads.length ? heads.map(h => `${h.title} [${h.source}, ${ago(h.t)}]`).join(" | ") : "not available."));
    return { text: L.join("\n\n"), rules, price, sym: s };
  }
  async function load() { try { provs = (await window.api("/api/c3/settings")).providers; } catch { provs = null; } draw(); }
  async function run() {
    if (busy) return; busy = true; err = ""; res = null; draw();
    try {
      const c = await context(); step = "Asking your AIs… this can take up to a minute"; draw();
      res = await window.api("/api/c3/trinity", { method: "POST", body: JSON.stringify({ sym: c.sym, name, context: c.text, question }) });
      res.price = c.price; hist.unshift({ sym: res.sym, name: res.name, at: res.at, bias: res.consensus.bias, conf: res.consensus.conf, price: c.price, entry: res.consensus.entry, stop: res.consensus.stop, target: res.consensus.target }); hist = hist.slice(0, 20); lsSet("c3.trinity", hist);
    } catch (e) { err = e.locked ? "Enter your access code first." : e.message; if (e.locked && window.showUnlock) window.showUnlock(); }
    busy = false; step = ""; draw();
  }
  const cls = b => b === "BUY" ? "trBuy" : b === "SELL" ? "trSell" : "";
  const list = a => a && a.length ? `<ul class="trList">${a.map(x => `<li>${esc(x)}</li>`).join("")}</ul>` : "";
  function draw() {
    const box = el("trBox"); if (!box) return; const s = sym || (window.c3 && window.c3.sym()) || "GC=F", nm = (window.c3 && window.c3.state.sym === s && window.c3.state.name) || name || s;
    const on = provs ? provs.filter(p => p.connected) : [];
    let h = `<h2 class="h-sec" style="margin:0 0 4px">Trinity</h2><p class="note" style="margin:0 0 10px">One brain made of all your connected AIs. Each reads the same charts, news and events, votes, and a chairman writes the final brief.</p>
      <button type="button" class="pickBtn" id="trPick">${window.c3Icon ? window.c3Icon(s, true) : ""}<div><b>${esc(window.c3DispSym ? window.c3DispSym(s) : s)}</b><span class="s">${esc(nm)}</span></div><i>Change ▾</i></button>
      <div class="trv" style="margin-bottom:10px"><b>Panel</b><div style="margin-top:6px;display:flex;gap:6px;flex-wrap:wrap">${on.length ? on.map(p => `<span class="c3chip" style="pointer-events:none">${esc(p.name)}</span>`).join("") : `<span class="note">${provs ? "No AI connected yet." : "Loading…"}</span>`}</div>${on.length ? "" : `<p class="note">Add at least one key in Settings, AI connectors (Gemini, Groq and OpenRouter have free tiers). With more AIs the panel is stronger.</p>`}</div>
      <input class="inp" id="trQ" maxlength="200" placeholder="Optional: ask something (for example: will CPI push this up?)" value="${esc(question)}" style="width:100%;margin-bottom:8px"><div class="actions"><button class="btn primary" id="trRun" type="button"${busy ? " disabled" : ""}>${busy ? "Thinking…" : "Ask Trinity"}</button></div>`;
    if (busy) h += `<p class="note" role="status">${esc(step)}</p>`;
    if (err) h += `<p class="status err">${esc(err)}</p>`;
    if (res) {
      const C = res.consensus, B = res.brief, tot = C.total, bw = k => (C.votes[k] / tot * 100).toFixed(0) + "%";
      h += `<div class="trv" style="margin-top:12px;border-left:4px solid var(--${C.bias === "BUY" ? "buy" : C.bias === "SELL" ? "sell" : "line"})"><div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px"><div><div class="note">${esc(res.name)} · ${esc(new Date(res.at).toLocaleString())}</div><div class="trBig ${cls(C.bias)}">${C.bias}</div></div><div style="text-align:right"><div class="note">Agreement</div><b style="font-size:20px">${C.agree}/${tot}</b><div class="note">${C.bias === "WAIT" ? "" : "avg confidence " + C.conf}</div></div></div>
        <div class="trBar"><i style="width:${bw("BUY")};background:var(--buy)"></i><i style="width:${bw("WAIT")};background:var(--muted)"></i><i style="width:${bw("SELL")};background:var(--sell)"></i></div>
        <div class="note">${C.votes.BUY} buy · ${C.votes.WAIT} wait · ${C.votes.SELL} sell</div>
        ${C.entry != null ? `<div class="btT"><div><b>${fmt(C.entry)}</b><span>Entry</span></div><div><b class="trSell">${fmt(C.stop)}</b><span>Stop</span></div><div><b class="trBuy">${fmt(C.target)}</b><span>Target</span></div></div><div class="actions"><button class="btn small" id="trPaper" type="button">Practice this on paper</button></div><p class="note" id="trPaperMsg"></p>` : ""}
        ${B ? `<p style="font-weight:600;margin:10px 0 4px">${esc(B.headline)}</p><div class="note">What is likely to happen</div><p style="margin:2px 0 8px;line-height:1.45">${esc(B.likely)}</p><div class="note">Why</div>${list(B.why)}<div class="note" style="margin-top:8px">What to do</div>${list(B.action)}<div class="note" style="margin-top:8px">What would change the call</div>${list(B.watch)}${B.disagreement ? `<div class="note" style="margin-top:8px">Where the AIs disagree</div><p style="margin:2px 0;line-height:1.45">${esc(B.disagreement)}</p>` : ""}<p class="note">Brief written by ${esc(res.chair)}.</p>` : `<p class="note">The chairman could not write the final brief, so this is the raw vote and each analyst's reasons below.</p>`}</div>
        <h3 class="h-sec">Each analyst</h3><div class="trv" style="padding:6px 14px">${res.members.map(m => m.ok ? `<div class="trMem"><div class="h"><b>${esc(m.name)}</b><span><b class="${cls(m.bias)}">${m.bias}</b> <span class="note">${m.conf}</span></span></div>${m.likely ? `<p>${esc(m.likely)}</p>` : ""}<p class="note">${esc(m.why)}</p>${m.action ? `<p class="note">Do: ${esc(m.action)}</p>` : ""}${m.risks ? `<p class="note">Wrong if: ${esc(m.risks)}</p>` : ""}${m.entry != null && m.bias !== "WAIT" ? `<p class="note">Entry ${fmt(m.entry)} · Stop ${fmt(m.stop)} · Target ${fmt(m.target)}</p>` : ""}</div>` : `<div class="trMem"><div class="h"><b>${esc(m.name)}</b><span class="note">no answer</span></div><p class="note">${esc(m.error)}</p></div>`).join("")}</div>
        <p class="foot">Trinity is opinions from AI models reading data. They can all be wrong together and they have no proven edge. Use it to organise your thinking, check the result on paper first, and never risk money you cannot lose.</p>`;
    }
    if (hist.length) h += `<h3 class="h-sec">Recent calls</h3>${hist.slice(0, 8).map(x => `<div class="ppRow"><div><b>${esc(x.name)}</b> <span class="${cls(x.bias)}">${x.bias}</span><div class="note">${esc(new Date(x.at).toLocaleString())} · price then ${fmt(x.price)}</div></div><span class="note">${x.conf || ""}</span></div>`).join("")}`;
    box.innerHTML = h;
  }
  document.addEventListener("click", async e => {
    if (e.target.closest("#trPick")) { window.c3.pick(); return; }
    if (e.target.id === "trRun") { question = (el("trQ") && el("trQ").value.trim()) || ""; run(); return; }
    if (e.target.id === "trPaper" && res) { const C = res.consensus, m = el("trPaperMsg"); try { await window.c3Paper.open({ sym: res.sym, name: res.name, dir: C.bias, sl: C.stop, tp: C.target, src: "Trinity" }); m.textContent = "Opened on your paper account (Log, then Paper)."; } catch (er) { m.textContent = er.message; } }
  });
  document.addEventListener("c3:symbol", e => { sym = e.detail.sym; name = ""; res = null; if (document.getElementById("v-trinity").classList.contains("on")) draw(); });
  window.c3TrinityShow = () => { if (!sym && window.c3) sym = window.c3.sym(); else if (window.c3 && !res) sym = window.c3.sym(); load(); };
})();

/* views opened straight from the address (for example #trinity) before this file had loaded */
(function () { [["v-trinity", "c3TrinityShow"], ["v-explore", "c3ExploreShow"]].forEach(([id, fn]) => { const v = document.getElementById(id); if (v && v.classList.contains("on") && window[fn]) window[fn](); }); })();

/* ---------- Chart Analyse: the five analysts + ICT concepts drawn on the chart ---------- */
(function () {
  "use strict";
  const el = id => document.getElementById(id), esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const fmt = p => p == null ? "-" : p >= 1000 ? (+p).toFixed(1) : p >= 100 ? (+p).toFixed(2) : p >= 1 ? (+p).toFixed(4) : (+p).toFixed(5);
  function ict(cs, atrFn) {
    const n = cs.length, out = { draws: [], notes: [], bias: "range", fvg: [], ob: [] }; if (n < 40) return out;
    const A = Math.max(atrFn(cs, n - 1) || 0, 1e-9), last = cs[n - 1], px = last[4], T1 = last[0], step = (cs[n - 1][0] - cs[n - 21][0]) / 20 || 60;
    const sh = [], sl = [], K = 3;
    for (let i = K; i < n - K; i++) { let hi = true, lo = true; for (let j = 1; j <= K; j++) { if (cs[i][2] <= cs[i - j][2] || cs[i][2] <= cs[i + j][2]) hi = false; if (cs[i][3] >= cs[i - j][3] || cs[i][3] >= cs[i + j][3]) lo = false; } if (hi) sh.push({ i, p: cs[i][2], t: cs[i][0] }); if (lo) sl.push({ i, p: cs[i][3], t: cs[i][0] }); }
    const D = out.draws, push = d => D.push(d);
    // trend from the last two swings
    if (sh.length >= 2 && sl.length >= 2) {
      const h1 = sh[sh.length - 1], h0 = sh[sh.length - 2], l1 = sl[sl.length - 1], l0 = sl[sl.length - 2];
      if (h1.p > h0.p && l1.p > l0.p) { out.bias = "bull"; push({ type: "ray", pts: [{ t: l0.t, p: l0.p }, { t: l1.t, p: l1.p }], color: "#26a69a", label: "Uptrend (HH, HL)" }); out.notes.push("Trend is up: higher highs and higher lows."); }
      else if (h1.p < h0.p && l1.p < l0.p) { out.bias = "bear"; push({ type: "ray", pts: [{ t: h0.t, p: h0.p }, { t: h1.t, p: h1.p }], color: "#ef5350", label: "Downtrend (LH, LL)" }); out.notes.push("Trend is down: lower highs and lower lows."); }
      else out.notes.push("No clean trend: the last swings are mixed, so price is ranging.");
    }
    // liquidity: equal highs/lows and nearest swing pools
    const tol = A * 0.15, pools = [];
    for (let a = sh.length - 1; a >= 1; a--) for (let b = a - 1; b >= 0 && b >= a - 6; b--) if (Math.abs(sh[a].p - sh[b].p) < tol && sh[a].p > px) { pools.push({ p: Math.max(sh[a].p, sh[b].p), l: "BSL equal highs", up: 1 }); break; }
    for (let a = sl.length - 1; a >= 1; a--) for (let b = a - 1; b >= 0 && b >= a - 6; b--) if (Math.abs(sl[a].p - sl[b].p) < tol && sl[a].p < px) { pools.push({ p: Math.min(sl[a].p, sl[b].p), l: "SSL equal lows", up: 0 }); break; }
    const ah = sh.filter(s => s.p > px).sort((a, b) => a.p - b.p)[0], bl = sl.filter(s => s.p < px).sort((a, b) => b.p - a.p)[0];
    if (ah) pools.push({ p: ah.p, l: "BSL swing high", up: 1 }); if (bl) pools.push({ p: bl.p, l: "SSL swing low", up: 0 });
    const seen = []; pools.sort((a, b) => Math.abs(a.p - px) - Math.abs(b.p - px)).forEach(q => { if (seen.length < 4 && !seen.some(s => Math.abs(s.p - q.p) < tol)) { seen.push(q); push({ type: "hline", pts: [{ t: T1, p: q.p }], color: q.up ? "#ff8a4c" : "#4cb7ff", label: q.l, ls: 1 }); } });
    out.pools = seen;
    if (seen.length) out.notes.push("Liquidity: " + seen.map(q => q.l + " " + fmt(q.p)).join(", ") + ". Price tends to be pulled toward these pools.");
    // fair value gaps (unfilled)
    const gaps = [];
    for (let i = 2; i < n; i++) {
      const up = cs[i][3] - cs[i - 2][2], dn = cs[i - 2][3] - cs[i][2];
      if (up > A * 0.25) { let f = false; for (let k = i + 1; k < n; k++) if (cs[k][3] <= cs[i - 2][2]) { f = true; break; } if (!f) gaps.push({ i, lo: cs[i - 2][2], hi: cs[i][3], up: 1, t: cs[i - 2][0] }); }
      else if (dn > A * 0.25) { let f = false; for (let k = i + 1; k < n; k++) if (cs[k][2] >= cs[i - 2][3]) { f = true; break; } if (!f) gaps.push({ i, lo: cs[i][2], hi: cs[i - 2][3], up: 0, t: cs[i - 2][0] }); }
    }
    gaps.slice(-3).forEach(g => { out.fvg.push(g); push({ type: "rect", pts: [{ t: g.t, p: g.hi }, { t: T1 + step * 10, p: g.lo }], color: g.up ? "#26a69a" : "#ef5350", label: g.up ? "Bull FVG" : "Bear FVG", fa: 0.14 }); });
    if (gaps.length) out.notes.push("Fair value gaps still open: " + gaps.slice(-3).map(g => (g.up ? "bullish " : "bearish ") + fmt(g.lo) + "–" + fmt(g.hi)).join("; ") + ".");
    // order blocks: last opposite candle before a strong displacement that is not yet broken
    const obs = [];
    for (let i = 3; i < n - 1; i++) {
      const body = cs[i][4] - cs[i][1];
      if (body > A * 1.1) { for (let j = i - 1; j >= Math.max(0, i - 4); j--) if (cs[j][4] < cs[j][1]) { let br = false; for (let k = i + 1; k < n; k++) if (cs[k][4] < cs[j][3]) { br = true; break; } if (!br) obs.push({ lo: cs[j][3], hi: cs[j][2], up: 1, t: cs[j][0] }); break; } }
      else if (-body > A * 1.1) { for (let j = i - 1; j >= Math.max(0, i - 4); j--) if (cs[j][4] > cs[j][1]) { let br = false; for (let k = i + 1; k < n; k++) if (cs[k][4] > cs[j][2]) { br = true; break; } if (!br) obs.push({ lo: cs[j][3], hi: cs[j][2], up: 0, t: cs[j][0] }); break; } }
    }
    obs.sort((a, b) => Math.abs((a.lo + a.hi) / 2 - px) - Math.abs((b.lo + b.hi) / 2 - px)).slice(0, 2).forEach(o => { out.ob.push(o); push({ type: "rect", pts: [{ t: o.t, p: o.hi }, { t: T1 + step * 10, p: o.lo }], color: o.up ? "#4cb7ff" : "#e86bd0", label: o.up ? "Bull order block" : "Bear order block", fa: 0.2 }); });
    if (out.ob.length) out.notes.push("Order blocks: " + out.ob.map(o => (o.up ? "bullish " : "bearish ") + fmt(o.lo) + "–" + fmt(o.hi)).join("; ") + ".");
    // premium / discount from the last dealing range
    const rh = sh.length ? sh[sh.length - 1] : null, rl = sl.length ? sl[sl.length - 1] : null;
    if (rh && rl) { const lo = Math.min(rh.p, rl.p), hi = Math.max(rh.p, rl.p), eq = (lo + hi) / 2; push({ type: "hline", pts: [{ t: T1, p: eq }], color: "#9aa4ad", label: "EQ 50%", ls: 2 }); out.eq = eq; out.notes.push(`Price is in ${px > eq ? "premium (upper half)" : "discount (lower half)"} of the current range ${fmt(lo)}–${fmt(hi)}.`); }
    return out;
  }
  function levels(Z, R, px, A) {
    if (R.plan && R.verdict !== "WAIT") { const p = R.plan; return { src: "analysts", side: R.verdict, entry: p.entry, sl: p.sl, tp1: p.tp1, tp2: p.tp2 }; }
    const side = Z.bias === "bull" ? "BUY" : Z.bias === "bear" ? "SELL" : null; if (!side) return null;
    const zone = Z.ob.concat(Z.fvg).filter(z => (side === "BUY") === !!z.up).sort((a, b) => Math.abs((a.lo + a.hi) / 2 - px) - Math.abs((b.lo + b.hi) / 2 - px))[0];
    const entry = zone ? (zone.lo + zone.hi) / 2 : px, sl = side === "BUY" ? (zone ? zone.lo : px) - 0.3 * A : (zone ? zone.hi : px) + 0.3 * A, risk = Math.abs(entry - sl);
    const pool = (Z.pools || []).filter(q => side === "BUY" ? q.p > entry : q.p < entry).sort((a, b) => Math.abs(a.p - entry) - Math.abs(b.p - entry))[0];
    const tp1 = pool ? pool.p : entry + (side === "BUY" ? 1 : -1) * 1.5 * risk, tp2 = entry + (side === "BUY" ? 1 : -1) * Math.max(3 * risk, Math.abs(tp1 - entry) * 1.5);
    return { src: "ict", side, entry, sl, tp1, tp2 };
  }
  let busy = false;
  async function go() {
    if (busy) return; const c = window.c3, out = el("aiOut"); if (!c || !c.state.cs || c.state.cs.length < 40) { out.innerHTML = `<p class="status err">Load a chart first.</p>`; return; }
    busy = true; el("aiGo").disabled = true; out.innerHTML = `<p class="note">The five analysts are reading ${esc(c.state.name || c.sym())}… this takes a few seconds.</p>`;
    const q = el("aiQ").value.toLowerCase(), wantLv = el("aiLv").checked || /\b(tp|sl|tps|target|targets|stop|entry|take profit)\b/.test(q), wantIct = el("aiIct").checked;
    try {
      const R = await window.sigRun(c.sym(), c.state.name || c.sym()), cs = c.state.cs, Z = ict(cs, c.atrAt), px = cs[cs.length - 1][4], A = Math.max(c.atrAt(cs, cs.length - 1) || 0, 1e-9);
      let list = []; if (wantIct) list = list.concat(Z.draws);
      if (R.pdh != null) list.push({ type: "hline", pts: [{ t: cs[cs.length - 1][0], p: R.pdh }], color: "#9aa4ad", label: "PDH", ls: 2 }, { type: "hline", pts: [{ t: cs[cs.length - 1][0], p: R.pdl }], color: "#9aa4ad", label: "PDL", ls: 2 });
      const L = wantLv ? levels(Z, R, px, A) : null;
      if (L) { const T = cs[cs.length - 1][0], col = L.side === "BUY" ? "#26a69a" : "#ef5350", add = (p, l, cc, ls) => list.push({ type: "hline", pts: [{ t: T, p }], color: cc, label: l, ls }); add(L.entry, "Entry", "#4cb7ff", 1); add(L.sl, "SL", "#ef5350", 0); add(L.tp1, "TP1", col, 0); add(L.tp2, "TP2", col, 0); }
      c.addDrawings(list); if (c.state.sel) c.state.sel = null;
      const v = R.verdict, cl = v === "BUY" ? "buy" : v === "SELL" ? "sell" : "wait";
      out.innerHTML = `<div class="aiRow"><b>Analysts</b><span class="${cl}" style="font-weight:700">${v}</span> · conviction ${R.conv}%${R.agree ? ` · ${R.agree} of 4 agree` : ""}</div>` +
        R.council.map(m => `<div class="aiRow"><b>${esc(m.name)}</b>${esc(m.text)}</div>`).join("") +
        `<div class="aiRow"><b>Risk</b>${esc(R.riskText)}${R.blocked ? " Stand aside: " + esc(R.blocked) + "." : ""}</div>` +
        (wantIct ? Z.notes.map(n => `<div class="aiRow"><b>ICT</b>${esc(n)}</div>`).join("") : "") +
        (L ? `<div class="aiRow"><b>${L.side} idea</b>entry ${fmt(L.entry)}, stop ${fmt(L.sl)}, TP1 ${fmt(L.tp1)}, TP2 ${fmt(L.tp2)}. ${L.src === "ict" ? "The analysts say WAIT, so this is only an ICT idea from the trend and nearest zone, not a signal." : "From the analysts' plan."}</div>` : wantLv ? `<div class="aiRow"><b>Levels</b>No clear trend and the analysts say WAIT, so no entry is drawn.</div>` : `<div class="aiRow note">Ask for entry, stop and targets (tick the box or type it) to draw them.</div>`) +
        `<p class="note" style="margin-top:8px">Drawn on the chart. These are not guaranteed outcomes. Use Style to edit any line.</p>`;
    } catch (e) { out.innerHTML = `<p class="status err">${esc(e && e.message || e)}</p>`; }
    busy = false; el("aiGo").disabled = false;
  }
  const b = el("c3AiBtn"); if (b) { b.onclick = () => { el("c3AiSheet").hidden = false; }; el("aiX").onclick = () => { el("c3AiSheet").hidden = true; }; el("aiGo").onclick = go; el("c3AiSheet").addEventListener("click", e => { if (e.target.id === "c3AiSheet") e.target.hidden = true; }); }
})();

/* ---------- Trading Model engine: 4H bias, 1H liquidity, 15M setup (sweep, displacement, MSS, FVG), 5M execution. Rules follow the Trading Model Study Guide. ---------- */
const MODEL_DEF = { swing: 2, atrN: 14, eqBand: 0.1, disp: 1.5, fvgMin: 0.25, within: 8, slBuf: 0.1, minRun: 2, maxTrades: 2, dayLoss: -2, lookDays: 5, cost: 0.05, usOnly: false };
function modelRun(data, o) {
  o = Object.assign({}, MODEL_DEF, o || {}); const stat = { sweeps: 0, noDisp: 0, noMss: 0, smallFvg: 0, no5m: 0, offHours: 0, dayLimit: 0, shortRun: 0, notFilled: 0, trades: 0, open: 0 };
  const mk = (cs, sg) => { const n = cs.length, d = { n, t: new Array(n), o: new Array(n), h: new Array(n), l: new Array(n), c: new Array(n) }; for (let i = 0; i < n; i++) { const x = cs[i]; d.t[i] = x[0]; if (sg > 0) { d.o[i] = x[1]; d.h[i] = x[2]; d.l[i] = x[3]; d.c[i] = x[4]; } else { d.o[i] = -x[1]; d.h[i] = -x[3]; d.l[i] = -x[2]; d.c[i] = -x[4]; } } return d; };
  const atrOf = d => { const a = new Array(d.n).fill(null); let s = 0; const tr = []; for (let i = 0; i < d.n; i++) { tr.push(i ? Math.max(d.h[i] - d.l[i], Math.abs(d.h[i] - d.c[i - 1]), Math.abs(d.l[i] - d.c[i - 1])) : d.h[i] - d.l[i]); s += tr[i]; if (i >= o.atrN) s -= tr[i - o.atrN]; if (i >= o.atrN - 1) a[i] = s / o.atrN; } return a; };
  const swings = d => { const H = [], L = []; for (let j = 2; j < d.n - 2; j++) { if (d.h[j] > d.h[j - 1] && d.h[j] > d.h[j - 2] && d.h[j] > d.h[j + 1] && d.h[j] > d.h[j + 2]) H.push(j); if (d.l[j] < d.l[j - 1] && d.l[j] < d.l[j - 2] && d.l[j] < d.l[j + 1] && d.l[j] < d.l[j + 2]) L.push(j); } return { H, L }; };
  const TF = { h4: data.h4, h1: data.h1, m15: data.m15, m5: data.m5 }; if (!TF.h4 || !TF.h1 || !TF.m15 || !TF.m5 || TF.m15.length < 60 || TF.m5.length < 100 || TF.h4.length < 20) return { rows: [], stat, err: "Not enough candles" };
  const DS = {}; for (const sg of [1, -1]) { const D = { h4: mk(TF.h4, sg), h1: mk(TF.h1, sg), m15: mk(TF.m15, sg), m5: mk(TF.m5, sg) }; D.a1 = atrOf(D.h1); D.a15 = atrOf(D.m15); D.s4 = swings(D.h4); D.s1 = swings(D.h1); D.s15 = swings(D.m15); DS[sg] = D; }
  const bsearch = (arr, t) => { let lo = 0, hi = arr.length - 1, r = -1; while (lo <= hi) { const m = (lo + hi) >> 1; if (arr[m] <= t) { r = m; lo = m + 1; } else hi = m - 1; } return r; };
  // 4H bias state, per closed 4H candle. 1 = bullish, -1 = bearish, 0 = none (bias persists until a rule removes it)
  const bias = new Array(DS[1].h4.n).fill(0); { let b = 0; const cond = (D, k) => { let lh = -1, ll = -1; for (const j of D.s4.H) { if (j <= k - 2) lh = j; else break; } for (const j of D.s4.L) { if (j <= k - 2) ll = j; else break; } if (lh < 0 || ll < 0) return null; let below = false; for (let q = ll + 1; q <= k; q++) if (D.h4.c[q] < D.h4.l[ll]) { below = true; break; } return { up: D.h4.c[k] > D.h4.h[lh] && !below, lost: D.h4.c[k] < D.h4.l[ll] }; };
    for (let k = 0; k < bias.length; k++) { const u = cond(DS[1], k), v = cond(DS[-1], k); if (u && u.up) b = 1; else if (v && v.up) b = -1; else if ((b === 1 && u && u.lost) || (b === -1 && v && v.lost)) b = 0; bias[k] = b; } }
  const rows = [], dayN = {}, dayR = {}, dk = t => Math.floor(t / 86400);
  const inWin = (t) => { if (o.anyHour) return true; const m = (t % 86400) / 3600; const w2 = m >= 12.5 && m < 15.5, w1 = m >= 7 && m < 10; return o.usOnly ? w2 : (w1 || w2); };
  // nearest unswept 1H level beyond price p (below p for D-direction lows, i.e. 'lows' in D terms) : type 'low' uses D.l, type 'high' uses D.h
  function nearestLevel(D, now, p, kind) {
    const m15 = D.m15, last15 = bsearch(m15.t, now - 900) , ls = [], i1 = bsearch(D.h1.t, now - 3600), a1 = D.a1[i1] || 0, tFrom = now - o.lookDays * 86400, day0 = dk(now) * 86400;
    const val = kind === "low" ? m15.l : m15.h, sw = kind === "low" ? D.s1.L : D.s1.H, arr = kind === "low" ? D.h1.l : D.h1.h, better = kind === "low" ? (x => x < p) : (x => x > p);
    const ext = (f, ta, tb) => { let r = null; for (let q = bsearch(m15.t, ta - 1) + 1; q <= last15 && m15.t[q] < tb; q++) { const v = val[q]; if (r === null || f(v, r)) r = v; } return r; }, lo = (v, r) => kind === "low" ? v < r : v > r;
    const pd = ext(lo, day0 - 86400, day0); if (pd !== null) ls.push({ p: pd, ty: kind === "low" ? "previous day low" : "previous day high", ft: day0 });
    if (now >= day0 + 7 * 3600) { const as = ext(lo, day0, day0 + 7 * 3600); if (as !== null) ls.push({ p: as, ty: kind === "low" ? "Asia low" : "Asia high", ft: day0 + 7 * 3600 }); }
    const sj = []; for (const j of sw) { if (j > i1 - 2) break; if (D.h1.t[j] >= tFrom) sj.push(j); }
    for (const j of sj) ls.push({ p: arr[j], ty: kind === "low" ? "1H swing low" : "1H swing high", ft: D.h1.t[j] + 3600 });
    for (let x = 1; x < sj.length; x++) for (let y = Math.max(0, x - 6); y < x; y++) { if (Math.abs(arr[sj[x]] - arr[sj[y]]) <= o.eqBand * a1) { ls.push({ p: kind === "low" ? Math.min(arr[sj[x]], arr[sj[y]]) : Math.max(arr[sj[x]], arr[sj[y]]), ty: kind === "low" ? "equal lows" : "equal highs", ft: D.h1.t[sj[x]] + 3600 }); } }
    ls.sort((a, b) => kind === "low" ? b.p - a.p : a.p - b.p);
    for (const L of ls) { if (!better(L.p)) continue; let swept = false; for (let q = last15; q >= 0 && m15.t[q] >= L.ft; q--) { if (kind === "low" ? m15.l[q] < L.p : m15.h[q] > L.p) { swept = true; break; } } if (!swept) return L; }
    return null;
  }
  const from = o.from || 0; let i = 40;
  while (i < DS[1].m15.n - 20) {
    const t15 = DS[1].m15.t[i], now = t15 + 900; if (t15 < from) { i++; continue; }
    const k4 = bsearch(DS[1].h4.t, now - 14400), b = o.forceBias || (k4 >= 0 ? bias[k4] : 0); if (!b) { i++; continue; }
    const sg = b, D = DS[sg], d = dk(now); if ((dayN[d] || 0) >= o.maxTrades || (dayR[d] || 0) <= o.dayLoss) { i++; continue; }
    const m15 = D.m15, p = m15.c[i - 1], L = nearestLevel(D, t15, p, "low"); if (!L) { i++; continue; }
    if (!(m15.l[i] < L.p && m15.c[i] > L.p)) { i++; continue; }
    stat.sweeps++; const s = i, sweepLow = m15.l[i];
    // displacement within 8 candles, then MSS, then FVG
    let dI = -1, dead = false; for (let k = s + 1; k <= s + o.within && k < m15.n; k++) { if (m15.c[k] < sweepLow) { dead = true; break; } const a = D.a15[k - 1]; if (a && m15.c[k] > m15.o[k] && m15.c[k] - m15.o[k] >= o.disp * a) { dI = k; break; } }
    if (dI < 0) { stat.noDisp++; i = s + 1; continue; }
    let mI = -1; for (let k = dI; k <= dI + o.within && k < m15.n; k++) { if (m15.c[k] < sweepLow) break; let jh = -1; for (const j of D.s15.H) { if (j <= s) continue; if (j + 2 > k - 1) break; jh = j; } if (jh >= 0 && m15.c[k] > m15.h[jh]) { mI = k; break; } }
    if (mI < 0) { stat.noMss++; i = dI + 1; continue; }
    const cI = Math.max(mI, dI + 1); if (cI >= m15.n) break; const zl = m15.h[dI - 1], zh = m15.l[dI + 1], aD = D.a15[dI - 1] || D.a15[dI];
    if (!(zh > zl) || zh - zl < o.fvgMin * aD) { stat.smallFvg++; i = cI + 1; continue; }
    const Tc = m15.t[cI] + 900, sl = sweepLow - o.slBuf * (D.a15[cI] || aD);
    // cancel time: first 15M close below the FVG after the setup completes
    let cancelT = Infinity; for (let k = cI + 1; k < m15.n; k++) if (m15.c[k] < zl) { cancelT = m15.t[k] + 900; break; }
    const m5 = D.m5; let q = bsearch(m5.t, Tc - 300) + 1, ent = null, qI = -1; const waitEnd = Tc + o.within * 900;
    for (; q < m5.n && m5.t[q] + 300 <= Math.min(waitEnd, cancelT); q++) { if (q < 2) continue; const lo5 = m5.h[q - 2], hi5 = m5.l[q]; if (hi5 > lo5 && lo5 >= zl && hi5 <= zh && m5.t[q - 2] >= Tc - 300) { ent = (lo5 + hi5) / 2; qI = q; break; } }
    if (ent === null) { stat.no5m++; i = cI + 1; continue; }
    const Te = m5.t[qI] + 300, R = ent - sl; if (!(R > 0)) { i = cI + 1; continue; }
    if (!inWin(Te)) { stat.offHours++; i = cI + 1; continue; }
    if ((dayN[dk(Te)] || 0) >= o.maxTrades || (dayR[dk(Te)] || 0) <= o.dayLoss) { stat.dayLimit++; i = cI + 1; continue; }
    const tp1 = ent + R, T2 = nearestLevel(D, Te, ent, "high"); if (!T2 || T2.p - ent < o.minRun * R) { stat.shortRun++; i = cI + 1; continue; }
    const tp2 = T2.p, r2 = (tp2 - ent) / R;
    // wait for fill
    let fI = -1; for (let z = qI + 1; z < m5.n; z++) { const tz = m5.t[z]; if (tz >= cancelT || tz >= Te + o.within * 900) break; if (m5.h[z] >= tp1 && m5.l[z] > ent) break; if (m5.l[z] <= ent) { fI = z; break; } }
    if (fI < 0) { stat.notFilled++; i = cI + 1; continue; }
    // manage: conservative (stop first when stop and target share a candle)
    let res = null, stage = 1, endI = -1;
    if (m5.l[fI] <= sl) { res = -1; endI = fI; }
    else for (let z = fI + 1; z < m5.n; z++) { if (stage === 1) { if (m5.l[z] <= sl) { res = -1; endI = z; break; } if (m5.h[z] >= tp1) { stage = 2; if (m5.l[z] <= ent) { res = 0.5; endI = z; break; } if (m5.h[z] >= tp2) { res = 0.5 + 0.5 * r2; endI = z; break; } } } else { if (m5.l[z] <= ent) { res = 0.5; endI = z; break; } if (m5.h[z] >= tp2) { res = 0.5 + 0.5 * r2; endI = z; break; } } }
    if (res === null) { stat.open++; break; }
    const df = dk(m5.t[fI]), dc = dk(m5.t[endI]); dayN[df] = (dayN[df] || 0) + 1; dayR[dc] = (dayR[dc] || 0) + res - o.cost;
    const fl = x => sg > 0 ? x : x.replace(/low/g, "§").replace(/high/g, "low").replace(/§/g, "high"), px = v => +(sg * v).toPrecision(8), outc = res === -1 ? "stopped out" : res === 0.5 ? "TP1 then breakeven" : "TP1 then TP2";
    rows.push({ dir: sg > 0 ? "buy" : "sell", e: px(ent), sl: px(sl), tp: px(tp2), tp1: px(tp1), r: Math.round((res - o.cost) * 100) / 100, gross: Math.round(res * 100) / 100, why: `${outc}. Swept ${fl(L.ty)}; runner target ${fl(T2.ty)}`, level: fl(L.ty), openT: m5.t[fI], closeT: m5.t[endI], bias: sg > 0 ? "bullish" : "bearish" });
    stat.trades++; const nt = m5.t[endI] + 300; i = Math.max(cI + 1, bsearch(m15.t, nt) + 1);
  }
  return { rows, stat };
}

/* ---------- Trading Model auto-backtest (Log tab, Backtests) ---------- */
(function () {
  "use strict";
  const el = id => document.getElementById(id), esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const MODEL = "Trading Model (4H, 1H, 15M, 5M)", wait = ms => new Promise(r => setTimeout(r, ms));
  let days = 60, cost = 0.05, busy = false, last = null, msg = "";
  const fd = t => new Date(t * 1000).toISOString().slice(0, 10);
  function draw() {
    const box = el("mbBox"); if (!box) return; const c = window.c3, sym = c ? c.sym() : "", nm = c && c.state.name ? c.state.name : sym;
    box.innerHTML = `<div class="trv" style="border-left:4px solid var(--accent);margin-bottom:12px"><b style="font-size:16px">Auto-backtest your Trading Model</b>
      <p class="note" style="margin:6px 0">Runs your exact rules from the Study Guide (4H bias, 1H liquidity, 15M sweep + displacement + MSS + FVG, 5M limit entry at the 50% of the FVG, stop, 1R and 2R targets) over past candles of the symbol on your Chart tab, and logs every trade below.</p>
      <div class="note">Symbol: <b>${esc(nm)}</b> <span style="opacity:.7">(change it on the Chart tab)</span></div>
      <div class="c3grid" style="margin:8px 0">${[30, 60, 120, 180].map(d => `<button type="button" class="c3chip${days === d ? " on" : ""}" data-mbd="${d}">${d} days</button>`).join("")}</div>
      <label class="aiOpt" style="align-items:center">Cost per trade (R) <input class="inp" id="mbCost" type="number" min="0" max="1" step="0.01" value="${cost}" style="width:80px"></label>
      <div style="display:flex;gap:8px"><button type="button" class="btn" id="mbGo" style="flex:1"${busy ? " disabled" : ""}>${busy ? "Running…" : "Run model backtest"}</button></div>
      <div id="mbOut" style="margin-top:10px">${msg}</div>
      <details style="margin-top:8px"><summary class="note" style="cursor:pointer">What it assumes (read this)</summary><div class="note" style="line-height:1.5">
        • Fresh 5M and 15M history is free for about 60 days. Beyond that it comes from Twelve Data in chunks, about 17 days of 5M per request, and the free plan allows 8 requests a minute, so 120 and 180 days take a minute or two.<br>
        • High-impact news filter is NOT applied (no historical news feed). Everything else in your filters is: 07:00–10:00 and 12:30–15:30 UTC (US session only for Nasdaq and stocks), max 2 trades a day, stop for the day at −2R.<br>
        • ATR(14) is the average of the 14 candles before the one being tested. Equal levels and the 1H swing lows or highs look back 5 days. MSS may print up to 8 candles after the displacement. The 5M FVG must form after the 15M setup completes and an order not filled within 8 candles is cancelled.<br>
        • If the stop and a target are inside one 5M candle, the stop is counted first. Cost is taken off each trade in R.<br>
        • Your guide asks for 100 or more trades per market. This model is strict, so expect far fewer here; the verdict below says honestly when there are too few.</div></details></div>`;
  }
  function out(h) { msg = h; const o = el("mbOut"); if (o) o.innerHTML = h; }
  async function load(sym, tf, from, say) {
    const api = window.api, base = await api(`/api/c3/candles?sym=${encodeURIComponent(sym)}&tf=${tf}`); let cs = base.cs.slice(), note = "";
    if (tf === "5m" || tf === "15m") {
      const step = tf === "5m" ? 300 : 900, span = 5000 * step; let cover = cs.length ? cs[0][0] : 0, n = 0;
      while (cover > from && n < 9) {
        n++; say(`Fetching older ${tf} candles (${n})… back to ${fd(cover)}`); if (n > 1) await wait(9000);
        let d; try { d = await api(`/api/c3/candles?sym=${encodeURIComponent(sym)}&tf=${tf}&around=${Math.floor(cover - span * 0.35)}`); } catch (e) { note = "older " + tf + " candles stopped: " + (e.message || e); break; }
        if (!d.deep) { note = "older " + tf + " candles not available (" + (d.deepErr || "that period is still inside the free source or has no extra data") + ")"; break; }
        const have = new Set(cs.map(x => x[0])); let add = 0; for (const x of d.cs) if (!have.has(x[0])) { cs.push(x); add++; } cs.sort((a, b) => a[0] - b[0]);
        if (cs[0][0] >= cover) { note = "no older " + tf + " candles exist before " + fd(cover); break; } cover = cs[0][0];
      }
    }
    return { cs, note };
  }
  async function go() {
    if (busy) return; const c = window.c3; if (!c) return; const sym = c.sym(), now = Math.floor(Date.now() / 1000); cost = Math.max(0, Math.min(1, +el("mbCost").value || 0)); busy = true; draw();
    try {
      const from = now - days * 86400, say = t => out(`<p class="note">${esc(t)}</p>`), notes = [];
      say("Loading 4H and 1H…"); const h4 = await load(sym, "4h", from, say), h1 = await load(sym, "1h", from, say);
      const m15 = await load(sym, "15m", from, say); if (m15.note) notes.push(m15.note); const m5 = await load(sym, "5m", from, say); if (m5.note) notes.push(m5.note);
      say("Running your rules…"); await wait(30);
      const cov = Math.max(m5.cs.length ? m5.cs[0][0] : now, m15.cs.length ? m15.cs[0][0] : now), start = Math.max(from, cov + 86400), us = /^(\^NDX|NQ=F|QQQ|\^GSPC|ES=F|SPY|[A-Z]{1,5})$/.test(sym);
      const R = modelRun({ h4: h4.cs, h1: h1.cs, m15: m15.cs, m5: m5.cs }, { from: start, cost, usOnly: us });
      if (R.err) throw new Error(R.err);
      const nm = c.state.name || sym, rows = R.rows.map(x => ({ sym, name: nm, tf: "5m", strat: MODEL, dir: x.dir, e: x.e, sl: x.sl, tp: x.tp, r: x.r, why: x.why, openT: x.openT, closeT: x.closeT, at: Date.now(), shots: [] }));
      document.dispatchEvent(new CustomEvent("c3:btset", { detail: { strat: MODEL, sym, rows } }));
      last = { R, start, notes, n: rows.length, sym: nm, us };
      const st = R.stat, tot = rows.reduce((a, r) => a + r.r, 0), w = rows.filter(r => r.r > 0).length;
      out(`<div class="aiRow"><b>Tested</b>${esc(nm)}, ${fd(start)} to ${fd(now)} (${Math.round((now - start) / 86400)} days of 5M and 15M)${us ? ", US session only" : ""}</div>
        <div class="aiRow"><b>Trades</b>${rows.length}${rows.length ? ` · won ${w} (${Math.round(w / rows.length * 100)}%) · total ${(tot >= 0 ? "+" : "") + tot.toFixed(1)}R · average ${(tot / rows.length >= 0 ? "+" : "") + (tot / rows.length).toFixed(2)}R` : " · none passed every rule in this period"}</div>
        <div class="aiRow"><b>Where setups died</b>${st.sweeps} sweeps of a 1H level → ${st.noDisp} no displacement in 8 candles, ${st.noMss} no MSS, ${st.smallFvg} FVG too small, ${st.no5m} no 5M FVG inside it, ${st.offHours} outside session hours, ${st.dayLimit} daily limit, ${st.shortRun} runner under 2R, ${st.notFilled} order never filled → ${st.trades} trades</div>
        ${notes.length ? `<div class="aiRow note"><b>Note</b>${esc(notes.join("; "))}. The test covers only the period above.</div>` : ""}
        <p class="note">Every trade is in the list below, with win rate, expectancy, the range of likely results and a verdict. Pick the "${esc(MODEL)}" tab to see only these.</p>`);
    } catch (e) { out(`<p class="status err">${esc(e && e.message || e)}</p>`); }
    busy = false; const g = el("mbGo"); if (g) { g.disabled = false; g.textContent = "Run model backtest"; }
  }
  document.addEventListener("click", e => { const d = e.target.closest("[data-mbd]"); if (d) { days = +d.dataset.mbd; document.querySelectorAll("[data-mbd]").forEach(x => x.classList.toggle("on", x === d)); return; } if (e.target.id === "mbGo") go(); });
  window.c3ModelShow = () => { if (!busy) draw(); };
})();
