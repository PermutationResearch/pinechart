// Subscribe to the core like the browser does and report latency percentiles.
// usage: node scripts/latency-probe.mjs [SYMBOL] [INTERVAL_SECS] [SECONDS]
const [symbol = "BTCUSDT", interval = "1", seconds = "20"] = process.argv.slice(2);
const url = process.env.PINECHART_CORE ?? "ws://127.0.0.1:7171/ws";

const exch = [];
const core = [];
let frames = 0;
let levelFrames = 0;
let footprintBars = 0;
let snapshotBars = 0;
let snapshotMs = 0;
const t0 = performance.now();

const ws = new WebSocket(url);
ws.binaryType = "arraybuffer";
ws.onopen = () => ws.send(JSON.stringify({ op: "sub", id: 1, symbol, interval: Number(interval) }));
ws.onmessage = (ev) => {
  if (typeof ev.data === "string") return console.error("core error:", ev.data);
  const now = Date.now();
  const v = new DataView(ev.data);
  const kind = v.getUint8(0);
  if (kind === 2) {
    snapshotBars = v.getUint32(8, true);
    snapshotMs = performance.now() - t0;
    return;
  }
  if (kind === 4) return void (footprintBars = v.getUint32(8, true));
  if (kind === 3) return void levelFrames++;
  frames++;
  exch.push(now - v.getFloat64(80, true));
  core.push(now - v.getFloat64(88, true));
};

setTimeout(() => {
  ws.close();
  const pct = (a) => {
    const s = [...a].sort((x, y) => x - y);
    const at = (q) => s[Math.round((s.length - 1) * q)];
    return s.length ? { p50: at(0.5), p90: at(0.9), p99: at(0.99), max: s.at(-1) } : null;
  };
  console.log(JSON.stringify({
    symbol, interval: Number(interval), seconds: Number(seconds),
    snapshot: { bars: snapshotBars, ms: Math.round(snapshotMs) },
    frames, framesPerSec: +(frames / Number(seconds)).toFixed(1),
    footprint: { bars: footprintBars, levelFrames },
    exchangeToClientMs: pct(exch),
    coreToClientMs: pct(core),
  }, null, 2));
}, Number(seconds) * 1000);
