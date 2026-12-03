// Client for pinechart-core's binary websocket. Frame layouts are documented
// in core/src/proto.rs; the browser connects directly (no dev-server proxy hop).

import { CORE_URL } from "./config";
import type { FpBar, FpLevel, FpSnapshot } from "./orderflow/footprint";

export { CORE_HTTP, CORE_URL } from "./config";

export const INTERVALS = [
  ["1s", 1], ["5s", 5], ["15s", 15], ["30s", 30], ["1m", 60], ["5m", 300],
  ["15m", 900], ["1h", 3600], ["4h", 14400], ["1D", 86400], ["1W", 604800],
] as const;

export interface Candle {
  /** Bar open time, seconds since epoch. */
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  vbuy: number;
  vsell: number;
  /** Traded value, sum of price x qty; pv / (vbuy + vsell) is the bar's VWAP. */
  pv: number;
  /** Number of trades in the bar. */
  count: number;
}

export interface LiveBar {
  bar: Candle;
  closed: boolean;
  /** Exchange match time of the trade behind this update, ms. */
  exchangeMs: number;
  /** Core wall clock when it encoded the frame, ms. */
  sentMs: number;
}

export interface CoreHandlers {
  onSnapshot(bars: Candle[]): void;
  onBar(update: LiveBar, receivedMs: number): void;
  /** All footprint bars of the series; replaces what the client holds. */
  onFootprint(snapshot: FpSnapshot): void;
  /** New totals of one footprint level, after one trade. */
  onLevel(update: FpLevel): void;
  onStatus(status: "connecting" | "live" | "down", detail?: string): void;
}

function readBar(v: DataView, off: number): Candle {
  return {
    time: v.getFloat64(off, true),
    open: v.getFloat64(off + 8, true),
    high: v.getFloat64(off + 16, true),
    low: v.getFloat64(off + 24, true),
    close: v.getFloat64(off + 32, true),
    vbuy: v.getFloat64(off + 40, true),
    vsell: v.getFloat64(off + 48, true),
    pv: v.getFloat64(off + 56, true),
    count: v.getFloat64(off + 64, true),
  };
}

const BAR_LEN = 72;

export function decodeSnapshot(buf: ArrayBuffer): Candle[] {
  const v = new DataView(buf);
  const n = v.getUint32(8, true);
  const bars = new Array<Candle>(n);
  for (let i = 0; i < n; i++) bars[i] = readBar(v, 16 + i * BAR_LEN);
  return bars;
}

export function decodeCandle(buf: ArrayBuffer): LiveBar {
  const v = new DataView(buf);
  return { bar: readBar(v, 8), closed: v.getUint8(1) === 1, exchangeMs: v.getFloat64(80, true), sentMs: v.getFloat64(88, true) };
}

export function decodeLevel(buf: ArrayBuffer): FpLevel {
  const v = new DataView(buf);
  return { time: v.getFloat64(8, true), idx: v.getInt32(16, true), buy: v.getFloat64(24, true), sell: v.getFloat64(32, true) };
}

export function decodeFootprint(buf: ArrayBuffer): FpSnapshot {
  const v = new DataView(buf);
  const count = v.getUint32(8, true);
  const bars: FpBar[] = new Array(count);
  let off = 24;
  for (let i = 0; i < count; i++) {
    const time = v.getFloat64(off, true);
    const n = v.getUint32(off + 8, true);
    off += 16;
    const levels = new Map<number, [number, number]>();
    for (let j = 0; j < n; j++, off += 16) levels.set(v.getInt32(off, true), [v.getFloat32(off + 4, true), v.getFloat32(off + 8, true)]);
    bars[i] = { time, levels };
  }
  return { interval: v.getUint32(4, true), bin: v.getFloat64(16, true), bars };
}

/** One connection; `subscribe` switches series. Reconnects and resubscribes. */
export class CoreClient {
  private ws?: WebSocket;
  private subId = 0;
  private want?: { symbol: string; interval: number };
  private retry?: ReturnType<typeof setTimeout>;
  private closed = false;

  constructor(private h: CoreHandlers) {
    this.connect();
  }

  /** Disconnect for good: no reconnects, no more handler calls. */
  close() {
    this.closed = true;
    clearTimeout(this.retry);
    this.ws?.close();
  }

  subscribe(symbol: string, interval: number) {
    this.want = { symbol, interval };
    this.sendSub();
  }

  private sendSub() {
    if (!this.want || this.ws?.readyState !== WebSocket.OPEN) return;
    // Wraps at u16; frames carrying an older id are dropped.
    this.subId = (this.subId % 65535) + 1;
    this.ws.send(JSON.stringify({ op: "sub", id: this.subId, ...this.want }));
  }

  private connect() {
    this.h.onStatus("connecting");
    const ws = new WebSocket(CORE_URL);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    ws.onopen = () => {
      this.h.onStatus("live");
      this.sendSub();
    };
    ws.onmessage = (ev) => {
      const received = Date.now();
      if (typeof ev.data === "string") {
        const msg = JSON.parse(ev.data) as { id: number; error?: string };
        if (msg.error) this.h.onStatus("down", msg.error);
        return;
      }
      const buf = ev.data as ArrayBuffer;
      const head = new DataView(buf);
      if (head.getUint16(2, true) !== this.subId) return;
      switch (head.getUint8(0)) {
        case 1:
          return this.h.onBar(decodeCandle(buf), received);
        case 2:
          // Bars arrived, so an earlier subscription error (a rate-limited fetch, say) is over.
          this.h.onStatus("live");
          return this.h.onSnapshot(decodeSnapshot(buf));
        case 3:
          return this.h.onLevel(decodeLevel(buf));
        case 4:
          return this.h.onFootprint(decodeFootprint(buf));
      }
    };
    ws.onclose = () => {
      if (this.closed) return;
      this.h.onStatus("down", `The core isn't running at ${CORE_URL}, so charts can't load bars or switch timeframes. Start it in a terminal: npm run core`);
      clearTimeout(this.retry);
      this.retry = setTimeout(() => this.connect(), 1000);
    };
  }
}
