import { beforeEach, describe, expect, it } from "vitest";
import type { WorkerIn, WorkerOut } from "../src/pine/protocol";

/** Stands in for a Pine worker: records what it is sent, can answer. */
class FakeWorker {
  static all: FakeWorker[] = [];
  sent: WorkerIn[] = [];
  terminated = false;
  onmessage?: (ev: MessageEvent<WorkerOut>) => void;
  constructor() {
    FakeWorker.all.push(this);
  }
  postMessage(m: WorkerIn) {
    this.sent.push(structuredClone(m));
  }
  terminate() {
    this.terminated = true;
  }
  answer(run: Extract<WorkerIn, { type: "run" }>) {
    this.onmessage?.({ data: { type: "error", key: run.key, series: run.series, gen: run.gen, error: "x" } } as MessageEvent<WorkerOut>);
  }
  runs() {
    return this.sent.filter((m): m is Extract<WorkerIn, { type: "run" }> => m.type === "run");
  }
}

(globalThis as unknown as { Worker: unknown }).Worker = FakeWorker;
const { PineEngine } = await import("../src/pine/engine");

const bar = (time: number) => ({ time, open: 1, high: 1, low: 1, close: 1, vbuy: 0, vsell: 0, pv: 0, count: 0 });

describe("Pine engine with one series per chart", () => {
  let got: WorkerOut[];
  let engine: InstanceType<typeof PineEngine>;
  beforeEach(() => {
    FakeWorker.all = [];
    got = [];
    engine = new PineEngine((m) => got.push(m));
  });
  const live = () => FakeWorker.all.filter((w) => !w.terminated);
  const runsFor = (series: string) => live().flatMap((w) => w.runs().filter((r) => r.series === series));

  it("runs an indicator on each chart's own series and returns each result to its chart", () => {
    engine.reset("a", [bar(1)], "BTCUSDT", 60);
    engine.reset("b", [bar(1)], "ETHUSDT", 300);
    engine.run("a", "ind", "code", {});
    engine.run("b", "ind", "code", {});
    expect(runsFor("a").length).toBe(1);
    expect(runsFor("b").length).toBe(1);
    const w = live().find((x) => x.runs().length)!;
    for (const r of w.runs()) w.answer(r);
    expect(got.map((m) => m.series).sort()).toEqual(["a", "b"]);
  });

  it("drops a result computed on a chart's earlier data", () => {
    engine.reset("a", [bar(1)], "BTCUSDT", 60);
    engine.run("a", "ind", "code", {});
    const w = live().find((x) => x.runs().length)!;
    const stale = w.runs()[0];
    engine.reset("a", [bar(2)], "BTCUSDT", 300);
    w.answer(stale);
    expect(got).toEqual([]);
  });

  it("restarts only a worker busy with the reset chart, replays every series into it, and re-sends other charts' runs", () => {
    engine.reset("a", [bar(1)], "BTCUSDT", 60);
    engine.reset("b", [bar(1)], "ETHUSDT", 60);
    engine.run("a", "ind", "code", {});
    engine.run("b", "ind", "code", {});
    const busy = live().find((x) => x.runs().length)!;
    const idle = live().filter((x) => x !== busy);
    engine.reset("a", [bar(5)], "BTCUSDT", 900);
    expect(busy.terminated).toBe(true);
    expect(idle.every((w) => !w.terminated)).toBe(true);
    const fresh = live().find((w) => !idle.includes(w))!;
    const resets = fresh.sent.filter((m) => m.type === "reset") as Extract<WorkerIn, { type: "reset" }>[];
    expect(resets.map((r) => [r.series, r.interval])).toEqual([
      ["a", 900],
      ["b", 60],
    ]);
    // b's run was lost with the old worker and goes out again; a's stale run does not.
    expect(fresh.runs().map((r) => r.series)).toEqual(["b"]);
    // The idle workers just get the new reset.
    for (const w of idle) expect(w.sent.at(-1)).toMatchObject({ type: "reset", series: "a", interval: 900 });
  });

  it("keeps a restarted worker's copy of a series current with live bars", () => {
    engine.reset("a", [bar(1)], "BTCUSDT", 60);
    engine.bar("a", bar(2));
    engine.reset("b", [bar(1)], "ETHUSDT", 60);
    engine.run("b", "ind", "code", {});
    engine.reset("b", [bar(9)], "ETHUSDT", 60);
    const fresh = live().at(-1)!;
    const a = fresh.sent.find((m) => m.type === "reset" && m.series === "a") as Extract<WorkerIn, { type: "reset" }>;
    expect(a.bars.map((b) => b.time)).toEqual([1, 2]);
  });
});
