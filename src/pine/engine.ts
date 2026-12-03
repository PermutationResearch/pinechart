// Main-thread side of the Pine workers. Every chart on screen is a series
// (its own bars, symbol and timeframe) and runs the same indicators. A job is
// one indicator on one series; jobs are pinned to one of a few workers so a
// heavy script (e.g. many request.security() calls) cannot stall the others.
// At most one run per job is in flight; a request made meanwhile replaces any
// queued one, so a slow script never builds a backlog.
// A series reset (symbol or timeframe change) restarts any worker still busy
// with a run for that series' old data: that result would be thrown away, and
// a running script can't be interrupted any other way. Runs for other series
// that were on the restarted worker are sent again.

import type { Candle } from "../core";
import type { WorkerIn, WorkerOut } from "./protocol";

interface Job {
  series: string;
  key: string;
  code: string;
  inputs: Record<string, unknown>;
}

const POOL = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1));
const jobId = (series: string, key: string) => `${series}\u0000${key}`;

export class PineEngine {
  private workers: Worker[];
  /** Worker index per indicator key: an indicator's runs share a worker and its data cache. */
  private home = new Map<string, number>();
  private gens = new Map<string, number>();
  /** Last reset per series, to replay into a restarted worker. */
  private series = new Map<string, Extract<WorkerIn, { type: "reset" }>>();
  private inflight = new Map<string, Job>();
  private queued = new Map<string, Job>();

  constructor(private onMessage: (m: WorkerOut) => void) {
    this.workers = Array.from({ length: POOL }, () => this.spawn());
  }

  private spawn(): Worker {
    const w = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
    w.onmessage = (ev: MessageEvent<WorkerOut>) => {
      const m = ev.data;
      const id = jobId(m.series, m.key);
      this.inflight.delete(id);
      const next = this.queued.get(id);
      if (next) {
        this.queued.delete(id);
        this.post(next);
      }
      // Results computed on bars from an earlier version of the series are dropped.
      if (m.gen === this.gens.get(m.series)) this.onMessage(m);
    };
    for (const reset of this.series.values()) w.postMessage(reset);
    return w;
  }

  reset(series: string, bars: Candle[], symbol: string, interval: number) {
    const gen = (this.gens.get(series) ?? 0) + 1;
    this.gens.set(series, gen);
    for (const id of [...this.queued.keys()]) if (this.queued.get(id)!.series === series) this.queued.delete(id);
    // A copy: live bars are appended to it below, and the caller keeps its own array.
    const msg: WorkerIn = { type: "reset", series, gen, symbol, interval, bars: bars.slice() };
    this.series.set(series, msg);
    const restarted = new Set<number>();
    for (let i = 0; i < this.workers.length; i++) {
      const jobs = [...this.inflight.entries()].filter(([, j]) => this.home.get(j.key) === i);
      if (!jobs.some(([, j]) => j.series === series)) continue;
      this.workers[i].terminate();
      for (const [id] of jobs) this.inflight.delete(id);
      // spawn() replays every series' latest reset, this one included.
      this.workers[i] = this.spawn();
      restarted.add(i);
      for (const [, j] of jobs) if (j.series !== series) this.post(j);
    }
    for (const [i, w] of this.workers.entries()) if (!restarted.has(i)) w.postMessage(msg);
  }

  bar(series: string, bar: Candle) {
    const reset = this.series.get(series);
    if (reset) {
      // Keep the replay copy current for workers spawned later.
      const last = reset.bars[reset.bars.length - 1];
      if (last && last.time === bar.time) reset.bars[reset.bars.length - 1] = bar;
      else if (!last || bar.time > last.time) reset.bars.push(bar);
    }
    for (const w of this.workers) w.postMessage({ type: "bar", series, bar } satisfies WorkerIn);
  }

  /** Whether a run of `key` on `series` is in flight (its result has not arrived yet). */
  busy(series: string, key: string) {
    return this.inflight.has(jobId(series, key));
  }

  run(series: string, key: string, code: string, inputs: Record<string, unknown>) {
    const job = { series, key, code, inputs };
    const id = jobId(series, key);
    if (this.inflight.has(id)) this.queued.set(id, job);
    else this.post(job);
  }

  /** An indicator was removed. */
  forget(key: string) {
    for (const [id, j] of [...this.queued]) if (j.key === key) this.queued.delete(id);
    this.home.delete(key);
  }

  /** A chart was closed. */
  drop(series: string) {
    for (const [id, j] of [...this.queued]) if (j.series === series) this.queued.delete(id);
    this.series.delete(series);
    this.gens.delete(series);
    for (const w of this.workers) w.postMessage({ type: "drop", series } satisfies WorkerIn);
  }

  private post(job: Job) {
    let i = this.home.get(job.key);
    if (i === undefined) {
      // Least-loaded worker by number of pinned indicators.
      const load = this.workers.map((_, w) => [...this.home.values()].filter((h) => h === w).length);
      i = load.indexOf(Math.min(...load));
      this.home.set(job.key, i);
    }
    this.inflight.set(jobId(job.series, job.key), job);
    const gen = this.gens.get(job.series) ?? 0;
    this.workers[i].postMessage({ type: "run", key: job.key, series: job.series, gen, code: job.code, inputs: job.inputs } satisfies WorkerIn);
  }

}
