//! Ingest latency, measured on every trade, and feed-health counters: a
//! market-data system should say how often it reconnected, dropped
//! duplicates, missed trades and repaired them, instead of failing silently.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering::Relaxed};

use crate::clock::ClockSample;
use std::time::Instant;

use parking_lot::Mutex;
use serde::Serialize;

const WINDOW: usize = 8_192;

#[derive(Default)]
struct Window {
    /// (received at, exchange match -> core receive in ms, core processing in ns)
    samples: VecDeque<(Instant, f64, f64)>,
    total: u64,
}

#[derive(Default)]
pub struct Stats {
    w: Mutex<Window>,
    pub health: Health,
    /// Binance's clock minus this machine's, in µs, with its round trip; 0 until sampled.
    clock_offset_us: AtomicI64,
    clock_rtt_us: AtomicI64,
    clock_sampled_ms: AtomicI64,
}

/// The clock correction applied to exchange->core latency.
#[derive(Serialize, Debug)]
pub struct ClockReport {
    /// Positive: this machine's clock is behind Binance's by that much.
    pub offset_ms: f64,
    /// Round trip of the sample used; the offset is uncertain by up to half of it.
    pub rtt_ms: f64,
    pub sampled_at_ms: i64,
}

#[derive(Default, Serialize, Debug)]
pub struct Health {
    /// Websocket connections opened per venue; more than one means reconnects.
    pub binance_connects: AtomicU64,
    pub hyperliquid_connects: AtomicU64,
    /// Trades seen twice (resubscribe replays) and dropped.
    pub duplicates: AtomicU64,
    /// Skips in Binance's trade id sequence, and trades they covered.
    pub gaps: AtomicU64,
    pub gap_trades: AtomicU64,
    /// Missing trades fetched back from REST, and those that could not be.
    pub recovered_trades: AtomicU64,
    pub unrecovered_trades: AtomicU64,
    /// Subscribers that fell behind and were sent fresh snapshots.
    pub resyncs: AtomicU64,
}

impl Health {
    pub fn add(counter: &AtomicU64, n: u64) {
        counter.fetch_add(n, Relaxed);
    }
}

#[derive(Serialize, Debug)]
pub struct Percentiles {
    pub p50: f64,
    pub p90: f64,
    pub p99: f64,
    pub max: f64,
}

#[derive(Serialize, Debug)]
pub struct Report {
    pub trades_total: u64,
    pub trades_per_sec: f64,
    pub window: usize,
    /// Exchange match time to the core reading the frame, on Binance's clock
    /// once `clock` is sampled (this machine's clock error removed).
    pub exchange_to_core_ms: Option<Percentiles>,
    /// Frame read to encoded candle frames handed to subscribers.
    pub core_processing_us: Option<Percentiles>,
    pub health: serde_json::Value,
    /// None until the first clock sample; until then latency is uncorrected.
    pub clock: Option<ClockReport>,
}

impl Stats {
    pub fn set_clock(&self, s: ClockSample, at_ms: f64) {
        self.clock_offset_us.store((s.offset_ms * 1000.0).round() as i64, Relaxed);
        self.clock_rtt_us.store((s.rtt_ms * 1000.0).round() as i64, Relaxed);
        self.clock_sampled_ms.store(at_ms as i64, Relaxed);
    }

    /// Add to "now - exchange time" to put both on Binance's clock.
    pub fn clock_offset_ms(&self) -> f64 {
        self.clock_offset_us.load(Relaxed) as f64 / 1000.0
    }

    pub fn connected(&self, venue: &str) {
        let c = if venue == "binance" { &self.health.binance_connects } else { &self.health.hyperliquid_connects };
        Health::add(c, 1);
    }

    pub fn record(&self, received: Instant, network_ms: f64, processing_ns: f64) {
        let mut w = self.w.lock();
        if w.samples.len() == WINDOW {
            w.samples.pop_front();
        }
        w.samples.push_back((received, network_ms, processing_ns));
        w.total += 1;
    }

    pub fn report(&self) -> Report {
        let w = self.w.lock();
        let rate = match (w.samples.front(), w.samples.back()) {
            (Some(a), Some(b)) if b.0 > a.0 => (w.samples.len() - 1) as f64 / (b.0 - a.0).as_secs_f64(),
            _ => 0.0,
        };
        let net: Vec<f64> = w.samples.iter().map(|s| s.1).collect();
        let proc: Vec<f64> = w.samples.iter().map(|s| s.2 / 1_000.0).collect();
        Report {
            trades_total: w.total,
            trades_per_sec: rate,
            window: w.samples.len(),
            exchange_to_core_ms: percentiles(net),
            core_processing_us: percentiles(proc),
            health: serde_json::to_value(&self.health).unwrap_or_default(),
            clock: match self.clock_sampled_ms.load(Relaxed) {
                0 => None,
                at => Some(ClockReport { offset_ms: self.clock_offset_ms(), rtt_ms: self.clock_rtt_us.load(Relaxed) as f64 / 1000.0, sampled_at_ms: at }),
            },
        }
    }
}

pub fn percentiles(mut v: Vec<f64>) -> Option<Percentiles> {
    if v.is_empty() {
        return None;
    }
    v.sort_by(|a, b| a.total_cmp(b));
    let at = |q: f64| v[((v.len() - 1) as f64 * q).round() as usize];
    Some(Percentiles { p50: at(0.5), p90: at(0.9), p99: at(0.99), max: v[v.len() - 1] })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn percentiles_of_1_to_100() {
        let p = percentiles((1..=100).map(f64::from).collect()).unwrap();
        assert_eq!((p.p50, p.p90, p.p99, p.max), (51.0, 90.0, 99.0, 100.0));
    }

    #[test]
    fn empty_window_has_no_percentiles() {
        assert!(Stats::default().report().exchange_to_core_ms.is_none());
    }
}
