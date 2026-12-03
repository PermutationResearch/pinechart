//! In-memory state: per symbol, the live series and footprint for each
//! subscribed interval and a log of recent trades. A trade updates every
//! series of its symbol, each update is encoded once, and the same bytes go to
//! every subscriber.
//!
//! The trade log (live trades plus, on Binance, an hour of backfill) lets a
//! series opened later, such as after a timeframe switch, start with a full
//! footprint instead of an empty one.
//!
//! Feed integrity: every trade is checked against the ones before it.
//! Hyperliquid replays and duplicates are dropped by trade id. Binance numbers
//! each symbol's trades consecutively, so a skipped id is a missed trade (a
//! reconnect, a dropped message); the missing range is fetched back from REST
//! aggregate trades, matched by trade id so nothing is counted twice, and
//! merged into candles, footprints and the log, after which subscribers get
//! fresh snapshots.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Arc;
use std::time::Duration;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use anyhow::Result;
use bytes::Bytes;
use parking_lot::Mutex;
use tokio::sync::{broadcast, mpsc};

use crate::binance::{self, AggTrade, Endpoints};
use crate::candle::{Candle, Emit, HISTORY_CAP, Series, Trade, bucket_start};
use crate::footprint::{Footprint, FpBar, Grid, hyperliquid_tick, regrid};
use crate::hyperliquid;
use crate::market::{Market, Venue};
use crate::proto;
use crate::stats::{Health, Stats};
use crate::store::{RETENTION_DAYS, Store, WriteJob};

/// Trades kept per symbol: they patch the gap between a REST snapshot and the
/// live stream, and seed the footprint of a newly opened series.
const TRADE_LOG_MS: i64 = 2 * 3_600_000;
/// Bound on the log for very busy symbols (40 bytes a trade, so 40 MB).
const TRADE_LOG_CAP: usize = 1_000_000;
/// Binance trades fetched for the footprint when a symbol is first opened.
const BACKFILL_MS: i64 = 3_600_000;
/// Frames a slow subscriber may fall behind before it is resynced.
const CHANNEL_CAP: usize = 4_096;
/// Hyperliquid trade ids remembered per symbol to drop replays.
const RECENT_IDS: usize = 50_000;
/// Websocket keepalive: ping this often, and treat this much silence as a
/// dead connection (a half-open TCP socket never reports an error).
pub const PING_EVERY: Duration = Duration::from_secs(25);
pub const STALE_AFTER: Duration = Duration::from_secs(60);

/// Reconnect delay with up to 50% added at random, so many clients (or both
/// venue tasks) don't retry in lockstep.
pub fn jittered(d: Duration) -> Duration {
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|t| t.subsec_nanos() as u64).unwrap_or(0);
    d + Duration::from_nanos(nanos % (d.as_nanos() as u64 / 2 + 1))
}

struct Slot {
    series: Series,
    fp: Footprint,
    tx: broadcast::Sender<Bytes>,
}

#[derive(Default)]
struct SymbolState {
    series: HashMap<i64, Slot>,
    /// Oldest first.
    log: VecDeque<Trade>,
    /// Footprint levels, fixed from the tick and price when the symbol is opened.
    grid: Option<Grid>,
    /// (match time, id) of the first live trade: backfill stops just before it.
    live_from: Option<(i64, u64)>,
    /// Trade ids are consecutive (Binance): gaps can be detected and repaired.
    sequential: bool,
    /// (id, match time) of the newest trade, for sequential venues.
    last: Option<(u64, i64)>,
    /// Recent ids for venues whose ids are only unique (Hyperliquid).
    recent_ids: HashSet<u64>,
    recent_order: VecDeque<u64>,
    /// One-minute footprint of everything seen (saved, backfilled, live): the
    /// source of every footprint of a minute and up, and of saved minutes.
    minutes: Option<Footprint>,
    /// Minutes before this (seconds) came back from disk complete: trades
    /// before it are already counted and are not added again.
    restored_until: i64,
    /// Minutes before this (seconds) have been handed to the writer.
    next_flush: i64,
}

/// Saving one-minute footprints (store.rs): the store and the writer's queue.
pub struct Recorder {
    pub store: Arc<Store>,
    pub tx: mpsc::UnboundedSender<WriteJob>,
}

/// A footprint for `interval` (a minute or more): saved minutes older than the
/// one-minute footprint, then the one-minute footprint itself, added up.
fn footprint_from_minutes(interval: i64, grid: Grid, saved: &[FpBar], minutes: &Footprint) -> Footprint {
    let first = minutes.bars().next().map_or(i64::MAX, |b| b.time);
    let mut fp = Footprint::new(interval, grid);
    for b in saved.iter().filter(|b| b.time < first) {
        fp.add_bar(b);
    }
    for b in minutes.bars() {
        fp.add_bar(b);
    }
    fp
}

/// What the id check made of a trade.
#[derive(Debug, PartialEq)]
enum Seen {
    New,
    Duplicate,
    /// New, and trades `from_id..=to_id` (after `from_ms`) never arrived.
    Gap { from_id: u64, to_id: u64, from_ms: i64 },
}

impl SymbolState {
    /// Start the one-minute footprint: saved minutes first, then logged trades
    /// that came after them.
    fn start_minutes(&mut self, grid: Grid, saved: &[FpBar]) {
        let mut m = Footprint::new(60, grid);
        for b in saved {
            m.add_bar(b);
        }
        self.restored_until = saved.last().map_or(0, |b| b.time + 60);
        for t in self.log.iter().filter(|t| t.time_ms.div_euclid(1000) >= self.restored_until) {
            m.apply(t);
        }
        self.next_flush = self.restored_until;
        self.minutes = Some(m);
    }

    /// Closed minutes not yet written, given the minute now open; marks them written.
    fn take_closed(&mut self, open_minute: i64) -> Vec<FpBar> {
        let Some(m) = &self.minutes else { return Vec::new() };
        if open_minute <= self.next_flush {
            return Vec::new();
        }
        let bars = m.bars_in(self.next_flush, open_minute).cloned().collect();
        self.next_flush = open_minute;
        bars
    }

    /// Written minutes from `from` on, to write again after a late change
    /// (backfill, a repaired gap); the reader keeps the newest copy.
    fn rewritten(&self, from: i64) -> Vec<FpBar> {
        self.minutes.as_ref().map(|m| m.bars_in(from, self.next_flush).cloned().collect()).unwrap_or_default()
    }

    fn check(&mut self, t: &Trade) -> Seen {
        if self.sequential {
            let seen = match self.last {
                Some((last, _)) if t.id <= last => return Seen::Duplicate,
                Some((last, last_ms)) if t.id > last + 1 => Seen::Gap { from_id: last + 1, to_id: t.id - 1, from_ms: last_ms },
                _ => Seen::New,
            };
            self.last = Some((t.id, t.time_ms));
            return seen;
        }
        if !self.recent_ids.insert(t.id) {
            return Seen::Duplicate;
        }
        self.recent_order.push_back(t.id);
        if self.recent_order.len() > RECENT_IDS
            && let Some(old) = self.recent_order.pop_front()
        {
            self.recent_ids.remove(&old);
        }
        Seen::New
    }
}

/// A run of missing Binance trades to fetch back.
#[derive(Debug, Clone)]
struct Repair {
    key: String,
    from_id: u64,
    to_id: u64,
    from_ms: i64,
    to_ms: i64,
}

/// What a subscriber needs first: bars, footprint frame (sub_id 0), live feed.
pub type Subscription = (Vec<Candle>, Bytes, broadcast::Receiver<Bytes>);

/// Where new symbols are sent so each venue's ingest task subscribes to them.
pub struct Ingest {
    /// Binance symbol.
    pub binance: mpsc::UnboundedSender<String>,
    /// (Hyperliquid coin, hub key).
    pub hyperliquid: mpsc::UnboundedSender<(String, String)>,
}

pub struct Hub {
    /// /proxy responses by URL: (fetched at, body). See server::proxy.
    pub proxy_cache: Mutex<HashMap<String, (Instant, Bytes)>>,
    /// Keyed by Market::key.
    symbols: Mutex<HashMap<String, SymbolState>>,
    ingest: Ingest,
    http: reqwest::Client,
    endpoints: Endpoints,
    hl_endpoints: hyperliquid::Endpoints,
    pub stats: Stats,
    recorder: Option<Recorder>,
    repairs: mpsc::UnboundedSender<Repair>,
    repairs_rx: Mutex<Option<mpsc::UnboundedReceiver<Repair>>>,
}

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

impl Hub {
    pub fn new(endpoints: Endpoints, hl_endpoints: hyperliquid::Endpoints, ingest: Ingest, recorder: Option<Recorder>) -> Self {
        let (repairs, rx) = mpsc::unbounded_channel();
        Self {
            proxy_cache: Mutex::default(),
            symbols: Mutex::default(),
            ingest,
            // Some public APIs (CoinGecko) refuse requests without a descriptive User-Agent.
            http: reqwest::Client::builder()
                .tcp_nodelay(true)
                .user_agent(concat!("pinechart-core/", env!("CARGO_PKG_VERSION"), " (personal chart)"))
                .build()
                .expect("http client"),
            endpoints,
            hl_endpoints,
            stats: Stats::default(),
            recorder,
            repairs,
            repairs_rx: Mutex::new(Some(rx)),
        }
    }

    /// Start the task that fetches back missed trades, one gap at a time.
    pub fn spawn_repairs(self: &Arc<Self>) {
        let Some(mut rx) = self.repairs_rx.lock().take() else { return };
        let hub = self.clone();
        tokio::spawn(async move {
            while let Some(r) = rx.recv().await {
                hub.repair(r).await;
            }
        });
    }

    /// Hot path: called by the ingest task for every trade.
    pub fn on_trade(&self, symbol: &str, trade: &Trade, received: Instant) {
        // On Binance's clock: this machine's clock error would otherwise land in the number.
        let network_ms = (now_ms() - trade.time_ms) as f64 + self.stats.clock_offset_ms();
        {
            let mut symbols = self.symbols.lock();
            let Some(state) = symbols.get_mut(symbol) else { return };
            match state.check(trade) {
                Seen::Duplicate => {
                    Health::add(&self.stats.health.duplicates, 1);
                    return;
                }
                Seen::Gap { from_id, to_id, from_ms } => {
                    Health::add(&self.stats.health.gaps, 1);
                    Health::add(&self.stats.health.gap_trades, to_id - from_id + 1);
                    tracing::warn!("{symbol}: trades {from_id}..={to_id} missing; fetching them back");
                    let _ = self.repairs.send(Repair { key: symbol.to_string(), from_id, to_id, from_ms, to_ms: trade.time_ms });
                }
                Seen::New => {}
            }
            state.live_from.get_or_insert((trade.time_ms, trade.id));
            while state.log.front().is_some_and(|t| t.time_ms < trade.time_ms - TRADE_LOG_MS) || state.log.len() >= TRADE_LOG_CAP {
                state.log.pop_front();
            }
            state.log.push_back(*trade);
            if trade.time_ms.div_euclid(1000) >= state.restored_until
                && let Some(m) = state.minutes.as_mut()
            {
                m.apply(trade);
            }
            let closed = state.take_closed(bucket_start(trade.time_ms.div_euclid(1000), 60));
            if !closed.is_empty()
                && let (Some(r), Some(grid)) = (&self.recorder, state.grid)
            {
                let _ = r.tx.send(WriteJob { key: symbol.to_string(), grid, bars: closed });
            }

            let mut emits = Vec::with_capacity(2);
            let sent_ms = now_ms();
            for slot in state.series.values_mut() {
                emits.clear();
                slot.series.apply(trade, &mut emits);
                let level = slot.fp.apply(trade);
                if slot.tx.receiver_count() == 0 {
                    continue;
                }
                for e in &emits {
                    let (c, closed) = match e {
                        Emit::Closed(c) => (c, true),
                        Emit::Open(c) => (c, false),
                    };
                    let _ = slot.tx.send(proto::candle(c, closed, slot.series.interval, trade.time_ms, sent_ms));
                }
                if let Some(u) = level {
                    let _ = slot.tx.send(proto::fp_level(&u, slot.series.interval));
                }
            }
        }
        self.stats.record(received, network_ms, received.elapsed().as_nanos() as f64);
    }

    /// Current bars and footprint plus a live feed for (symbol, interval). The
    /// snapshots and the receiver are taken under one lock, so no update falls
    /// between them.
    pub async fn subscribe(self: &Arc<Self>, market: &Market, interval: i64) -> Result<Subscription> {
        let symbol = market.key.as_str();
        if let Some(found) = self.attach(symbol, interval) {
            return Ok(found);
        }
        let need_grid = {
            let mut symbols = self.symbols.lock();
            if !symbols.contains_key(symbol) {
                symbols.insert(symbol.to_string(), SymbolState { sequential: market.venue == Venue::Binance, ..Default::default() });
                let _ = match market.venue {
                    Venue::Binance => {
                        tokio::spawn(self.clone().backfill(market.name.clone(), symbol.to_string()));
                        self.ingest.binance.send(market.name.clone()).is_ok()
                    }
                    Venue::Hyperliquid => self.ingest.hyperliquid.send((market.name.clone(), market.key.clone())).is_ok(),
                };
            }
            symbols.get(symbol).is_some_and(|s| s.grid.is_none())
        };
        let binance_tick = if need_grid && market.venue == Venue::Binance {
            binance::fetch_tick_size(&self.http, &self.endpoints, &market.name)
                .await
                .inspect_err(|e| tracing::warn!("tick size {}: {e:#}; footprint levels won't be tick-aligned", market.name))
                .ok()
        } else {
            None
        };
        let requested_at = now_ms();
        let history = match market.venue {
            Venue::Binance => binance::fetch_history(&self.http, &self.endpoints, &market.name, interval).await?,
            Venue::Hyperliquid => hyperliquid::fetch_history(&self.http, &self.hl_endpoints, &market.name, interval).await?,
        };

        let close = history.last().map_or(0.0, |c| c.close);
        let candidate = Grid::for_price(close, match market.venue {
            Venue::Binance => binance_tick,
            Venue::Hyperliquid => hyperliquid_tick(close),
        });
        // Saved minutes: they seed the one-minute footprint when a symbol is first
        // opened, and fill the older bars of timeframes of a minute and up.
        let saved = match &self.recorder {
            Some(r) if need_grid || interval >= 60 => {
                let now = now_ms() / 1000;
                let from = now - (HISTORY_CAP as i64 * interval.max(60)).min(RETENTION_DAYS * 86_400);
                let (store, key) = (r.store.clone(), symbol.to_string());
                tokio::task::spawn_blocking(move || store.load(&key, candidate, from, now)).await.unwrap_or_default()
            }
            _ => Vec::new(),
        };

        let mut symbols = self.symbols.lock();
        let state = symbols.entry(symbol.to_string()).or_default();
        let grid = *state.grid.get_or_insert(candidate);
        let saved: Vec<FpBar> = if grid == candidate { saved } else { saved.iter().map(|b| regrid(b, candidate, grid)).collect() };
        if state.minutes.is_none() {
            state.start_minutes(grid, &saved[saved.len().saturating_sub(HISTORY_CAP)..]);
        }
        let log = &state.log;
        let minutes = state.minutes.as_ref().expect("started above");
        let slot = state.series.entry(interval).or_insert_with(|| {
            let mut series = Series::from_history(interval, history);
            // Trades after the REST request may be missing from the snapshot.
            // Replaying them can double-count volume for the few trades the
            // snapshot did include; prices and the open/close stay correct.
            let mut sink = Vec::new();
            for t in log.iter().filter(|t| t.time_ms >= requested_at) {
                series.apply(t, &mut sink);
            }
            let fp = if interval >= 60 {
                footprint_from_minutes(interval, grid, &saved, minutes)
            } else {
                // Seconds bars aren't saved: they come from the trade log only.
                let mut fp = Footprint::new(interval, grid);
                for t in log {
                    fp.apply(t);
                }
                fp
            };
            Slot { series, fp, tx: broadcast::channel(CHANNEL_CAP).0 }
        });
        Ok((slot.series.snapshot(), proto::fp_snapshot(&slot.fp, 0), slot.tx.subscribe()))
    }

    fn attach(&self, symbol: &str, interval: i64) -> Option<Subscription> {
        let symbols = self.symbols.lock();
        let slot = symbols.get(symbol)?.series.get(&interval)?;
        Some((slot.series.snapshot(), proto::fp_snapshot(&slot.fp, 0), slot.tx.subscribe()))
    }

    /// Fetch the hour of Binance trades before the first live trade and add
    /// them to the log and every footprint of the symbol. Live trades are
    /// never fetched, so nothing is counted twice.
    async fn backfill(self: Arc<Self>, name: String, key: String) {
        let started = now_ms();
        let mut live = None;
        // The first live trade usually lands within a second of subscribing.
        for _ in 0..50 {
            live = self.symbols.lock().get(&key).and_then(|s| s.live_from);
            if live.is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        // A quiet market: nothing live yet, so everything up to now is history.
        let cutoff = live.map_or_else(now_ms, |(ms, _)| ms);
        let trades = match binance::fetch_agg_trades(&self.http, &self.endpoints, &name, cutoff - BACKFILL_MS, cutoff + 1).await {
            Ok(t) => t,
            Err(e) => {
                tracing::warn!("backfill {name}: {e:#}");
                return;
            }
        };
        let added = self.merge_backfill(&key, &trades, cutoff);
        tracing::info!("backfilled {added} {name} trades in {} ms", now_ms() - started);
    }

    /// Add fetched history (oldest first) from before the first live trade,
    /// then send every series a fresh footprint. Before = every merged trade id
    /// below the first live id when one is known, else a match time before
    /// `cutoff`. Returns trades added.
    fn merge_backfill(&self, key: &str, trades: &[AggTrade], cutoff: i64) -> usize {
        let mut symbols = self.symbols.lock();
        let Some(state) = symbols.get_mut(key) else { return 0 };
        // A quiet market may have started trading during the fetch.
        let live = state.live_from;
        let before = |a: &AggTrade| match live {
            Some((_, id)) if state.sequential => a.trade.id < id,
            Some((ms, _)) => a.trade.time_ms < ms.min(cutoff),
            None => a.trade.time_ms < cutoff,
        };
        let keep: Vec<Trade> = trades.iter().filter(|a| before(a)).map(|a| a.trade).collect();
        // Minutes that came back from disk are complete: their trades aren't added again.
        let since = state.restored_until;
        let fresh = |t: &Trade| t.time_ms.div_euclid(1000) >= since;
        for t in keep.iter().rev() {
            state.log.push_front(*t);
            if fresh(t)
                && let Some(m) = state.minutes.as_mut()
            {
                m.apply(t);
            }
            for slot in state.series.values_mut() {
                if slot.series.interval < 60 || fresh(t) {
                    slot.fp.apply(t);
                }
            }
        }
        while state.log.len() > TRADE_LOG_CAP {
            state.log.pop_front();
        }
        self.rewrite(key, state, keep.iter().filter(|t| fresh(t)).map(|t| t.time_ms).min());
        for slot in state.series.values() {
            let _ = slot.tx.send(proto::fp_snapshot(&slot.fp, 0));
        }
        keep.len()
    }

    async fn repair(&self, r: Repair) {
        let missing = r.to_id - r.from_id + 1;
        match binance::fetch_agg_trades(&self.http, &self.endpoints, &r.key, r.from_ms, r.to_ms + 1).await {
            Ok(aggs) => {
                let (got, lost) = self.merge_gap(&r, &aggs);
                tracing::info!("{}: recovered {got} of {missing} missing trades", r.key);
                Health::add(&self.stats.health.recovered_trades, got);
                Health::add(&self.stats.health.unrecovered_trades, lost);
            }
            Err(e) => {
                tracing::warn!("{}: fetching {missing} missing trades failed: {e:#}", r.key);
                Health::add(&self.stats.health.unrecovered_trades, missing);
            }
        }
    }

    /// Merge the aggregates that fall wholly inside the missing id range into
    /// the log, candles and footprints, then resend every series. An aggregate
    /// straddling the range edge can't be split, so its trades stay missing.
    /// Returns (trades recovered, trades still missing).
    fn merge_gap(&self, r: &Repair, aggs: &[AggTrade]) -> (u64, u64) {
        let inside: Vec<&AggTrade> = aggs.iter().filter(|a| a.first_id >= r.from_id && a.trade.id <= r.to_id).collect();
        let got: u64 = inside.iter().map(|a| a.trade.id - a.first_id + 1).sum();
        let mut symbols = self.symbols.lock();
        let Some(state) = symbols.get_mut(&r.key) else { return (0, r.to_id - r.from_id + 1) };
        let since = state.restored_until;
        for a in &inside {
            let t = a.trade;
            let at = state.log.partition_point(|x| (x.time_ms, x.id) < (t.time_ms, t.id));
            state.log.insert(at, t);
            if t.time_ms.div_euclid(1000) >= since
                && let Some(m) = state.minutes.as_mut()
            {
                m.apply(&t);
            }
            for slot in state.series.values_mut() {
                slot.series.merge(&t, (a.trade.id - a.first_id + 1) as f64);
                slot.fp.apply(&t);
            }
        }
        self.rewrite(&r.key, state, inside.iter().map(|a| a.trade.time_ms).min());
        for slot in state.series.values() {
            let _ = slot.tx.send(proto::snapshot(&slot.series.snapshot(), slot.series.interval, 0));
            let _ = slot.tx.send(proto::fp_snapshot(&slot.fp, 0));
        }
        (got, r.to_id - r.from_id + 1 - got)
    }

    /// Write again the already-written minutes from `from_ms` on.
    fn rewrite(&self, key: &str, state: &SymbolState, from_ms: Option<i64>) {
        let (Some(r), Some(grid), Some(from)) = (&self.recorder, state.grid, from_ms) else { return };
        let bars = state.rewritten(bucket_start(from.div_euclid(1000), 60));
        if !bars.is_empty() {
            let _ = r.tx.send(WriteJob { key: key.to_string(), grid, bars });
        }
    }

    pub fn http(&self) -> &reqwest::Client {
        &self.http
    }

    /// Bars and footprint frame (sub_id 0), to resync a subscriber that fell behind.
    pub fn snapshot(&self, symbol: &str, interval: i64) -> Option<(Vec<Candle>, Bytes)> {
        let symbols = self.symbols.lock();
        let slot = symbols.get(symbol)?.series.get(&interval)?;
        Some((slot.series.snapshot(), proto::fp_snapshot(&slot.fp, 0)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_hub() -> Hub {
        let ingest = Ingest { binance: mpsc::unbounded_channel().0, hyperliquid: mpsc::unbounded_channel().0 };
        Hub::new(Endpoints { rest: String::new(), ws: String::new() }, hyperliquid::Endpoints { info: String::new(), ws: String::new() }, ingest, None)
    }

    fn trade(ms: i64, id: u64, price: f64, is_buy: bool) -> Trade {
        Trade { time_ms: ms, price, qty: 1.0, is_buy, id }
    }

    fn agg(ms: i64, first_id: u64, last_id: u64, price: f64) -> AggTrade {
        AggTrade { trade: Trade { time_ms: ms, price, qty: (last_id - first_id + 1) as f64, is_buy: false, id: last_id }, first_id }
    }

    /// One symbol with a 60 s series; returns its feed.
    fn with_series(hub: &Hub, sequential: bool) -> broadcast::Receiver<Bytes> {
        let (btx, brx) = broadcast::channel(64);
        hub.symbols.lock().insert(
            "BTCUSDT".into(),
            SymbolState {
                series: HashMap::from([(60, Slot { series: Series::new(60), fp: Footprint::new(60, Grid::unaligned(1.0)), tx: btx })]),
                sequential,
                ..Default::default()
            },
        );
        brx
    }

    #[test]
    fn trade_reaches_subscribers_as_one_encoded_frame() {
        let hub = test_hub();
        let mut brx = with_series(&hub, true);
        hub.on_trade("BTCUSDT", &trade(120_500, 1, 10.0, true), Instant::now());
        let frame = brx.try_recv().unwrap();
        assert_eq!(frame.len(), proto::CANDLE_FRAME_LEN);
        let level = brx.try_recv().unwrap();
        assert_eq!(proto::fp_level_key(&level), Some((120f64.to_bits(), 10)));
        assert_eq!(hub.stats.report().trades_total, 1);
        assert_eq!(hub.snapshot("BTCUSDT", 60).unwrap().0[0].close, 10.0);
    }

    #[test]
    fn consecutive_ids_pass_repeats_are_dropped_and_skips_are_gaps() {
        let mut st = SymbolState { sequential: true, ..Default::default() };
        assert_eq!(st.check(&trade(1_000, 10, 1.0, true)), Seen::New);
        assert_eq!(st.check(&trade(1_001, 11, 1.0, true)), Seen::New);
        assert_eq!(st.check(&trade(1_001, 11, 1.0, true)), Seen::Duplicate);
        assert_eq!(st.check(&trade(900, 9, 1.0, true)), Seen::Duplicate);
        assert_eq!(st.check(&trade(5_000, 15, 1.0, true)), Seen::Gap { from_id: 12, to_id: 14, from_ms: 1_001 });
        assert_eq!(st.check(&trade(5_001, 16, 1.0, true)), Seen::New);
    }

    #[test]
    fn a_replayed_hyperliquid_trade_is_counted_once() {
        let hub = test_hub();
        with_series(&hub, false);
        for id in [7, 8, 7] {
            hub.on_trade("BTCUSDT", &trade(61_000, id, 10.0, true), Instant::now());
        }
        assert_eq!(hub.snapshot("BTCUSDT", 60).unwrap().0[0].vbuy, 2.0);
        assert_eq!(hub.stats.health.duplicates.load(std::sync::atomic::Ordering::Relaxed), 1);
    }

    #[test]
    fn a_gap_is_fetched_back_by_id_and_merged_into_bars_footprint_and_log() {
        let hub = test_hub();
        let mut brx = with_series(&hub, true);
        hub.on_trade("BTCUSDT", &trade(61_000, 1, 10.0, true), Instant::now());
        hub.on_trade("BTCUSDT", &trade(70_000, 6, 12.0, true), Instant::now());
        while brx.try_recv().is_ok() {}
        let r = Repair { key: "BTCUSDT".into(), from_id: 2, to_id: 5, from_ms: 61_000, to_ms: 70_000 };
        // ids 1-2 straddle the gap's start (id 1 was live), so that aggregate can't be used.
        let fetched = [agg(61_000, 1, 2, 9.0), agg(63_000, 3, 4, 15.0), agg(65_000, 5, 5, 11.0), agg(70_000, 6, 6, 12.0)];
        assert_eq!(hub.merge_gap(&r, &fetched), (3, 1));
        let bar = hub.snapshot("BTCUSDT", 60).unwrap().0[0];
        assert_eq!((bar.open, bar.high, bar.low, bar.close), (10.0, 15.0, 10.0, 12.0));
        assert_eq!((bar.vbuy, bar.vsell, bar.count), (2.0, 3.0, 5.0));
        let symbols = hub.symbols.lock();
        let state = &symbols["BTCUSDT"];
        assert_eq!(state.log.iter().map(|t| t.id).collect::<Vec<_>>(), [1, 4, 5, 6]);
        let levels = state.series[&60].fp.bars().next().unwrap().levels.clone();
        assert_eq!(levels, vec![(10, 1.0, 0.0), (11, 0.0, 1.0), (12, 1.0, 0.0), (15, 0.0, 2.0)]);
        drop(symbols);
        assert_eq!(proto::kind(&brx.try_recv().unwrap()), proto::KIND_SNAPSHOT);
        assert_eq!(proto::kind(&brx.try_recv().unwrap()), proto::KIND_FP_SNAPSHOT);
    }

    #[test]
    fn backfill_stops_before_the_first_live_trade_id_and_resends_the_footprint() {
        let hub = test_hub();
        let mut brx = with_series(&hub, true);
        hub.on_trade("BTCUSDT", &trade(61_000, 100, 10.0, true), Instant::now());
        while brx.try_recv().is_ok() {}
        // The fetch ran past the first live trade (id 100): the aggregate holding it, and later ones, are live already.
        let fetched = [agg(1_000, 1, 1, 10.0), agg(59_000, 50, 60, 10.0), agg(61_000, 95, 99, 10.0), agg(61_000, 100, 100, 10.0), agg(65_000, 101, 104, 10.0)];
        assert_eq!(hub.merge_backfill("BTCUSDT", &fetched, 70_000), 3);
        let symbols = hub.symbols.lock();
        let state = &symbols["BTCUSDT"];
        assert_eq!(state.log.iter().map(|t| t.id).collect::<Vec<_>>(), [1, 60, 99, 100]);
        let bars: Vec<_> = state.series[&60].fp.bars().cloned().collect();
        assert_eq!(bars.iter().map(|b| (b.time, b.levels.clone())).collect::<Vec<_>>(), [(0, vec![(10, 0.0, 12.0)]), (60, vec![(10, 1.0, 5.0)])]);
        drop(symbols);
        assert_eq!(proto::kind(&brx.try_recv().unwrap()), proto::KIND_FP_SNAPSHOT);
    }

    #[test]
    fn the_trade_log_keeps_two_hours_and_marks_the_first_live_trade() {
        let hub = test_hub();
        hub.symbols.lock().insert("BTCUSDT".into(), SymbolState::default());
        for (ms, id) in [(1_000, 1), (2_000, 2), (1_000 + TRADE_LOG_MS + 500, 3)] {
            hub.on_trade("BTCUSDT", &trade(ms, id, id as f64, true), Instant::now());
        }
        let symbols = hub.symbols.lock();
        let state = &symbols["BTCUSDT"];
        assert_eq!(state.log.iter().map(|t| t.id).collect::<Vec<_>>(), [2, 3]);
        assert_eq!(state.live_from, Some((1_000, 1)));
    }

    #[test]
    fn trades_for_unknown_symbols_are_ignored() {
        let hub = test_hub();
        hub.on_trade("ETHUSDT", &trade(1, 1, 1.0, true), Instant::now());
        assert_eq!(hub.stats.report().trades_total, 0);
    }

    #[test]
    fn latency_is_corrected_by_the_clock_offset() {
        let hub = test_hub();
        with_series(&hub, true);
        // This machine 500 ms behind Binance: a trade stamped 400 ms "in the future" arrived 100 ms after it happened.
        hub.stats.set_clock(crate::clock::ClockSample { offset_ms: 500.0, rtt_ms: 180.0 }, 1.0);
        hub.on_trade("BTCUSDT", &trade(now_ms() + 400, 1, 10.0, true), Instant::now());
        let p50 = hub.stats.report().exchange_to_core_ms.unwrap().p50;
        assert!((95.0..=130.0).contains(&p50), "{p50}");
        assert_eq!(hub.stats.report().clock.unwrap().offset_ms, 500.0);
    }

    fn minute(time: i64, buy: f64) -> FpBar {
        FpBar { time, levels: vec![(10, buy, 0.0)] }
    }

    /// A hub whose writer queue we can read, with one symbol, its one-minute
    /// footprint restored from `saved`, and a 1h series.
    fn restored_hub(saved: &[FpBar]) -> (Hub, mpsc::UnboundedReceiver<WriteJob>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let ingest = Ingest { binance: mpsc::unbounded_channel().0, hyperliquid: mpsc::unbounded_channel().0 };
        let store = Arc::new(Store::at(std::env::temp_dir().join("pinechart-hub-test-unused")));
        let hub = Hub::new(Endpoints { rest: String::new(), ws: String::new() }, hyperliquid::Endpoints { info: String::new(), ws: String::new() }, ingest, Some(Recorder { store, tx }));
        let grid = Grid::unaligned(1.0);
        let mut state = SymbolState { sequential: true, grid: Some(grid), ..Default::default() };
        state.start_minutes(grid, saved);
        let hour = footprint_from_minutes(3_600, grid, saved, state.minutes.as_ref().unwrap());
        state.series.insert(3_600, Slot { series: Series::new(3_600), fp: hour, tx: broadcast::channel(64).0 });
        hub.symbols.lock().insert("BTCUSDT".into(), state);
        (hub, rx)
    }

    fn minutes_of(hub: &Hub) -> Vec<FpBar> {
        hub.symbols.lock()["BTCUSDT"].minutes.as_ref().unwrap().bars().cloned().collect()
    }

    #[test]
    fn backfill_after_a_restart_skips_minutes_saved_on_disk() {
        let (hub, _rx) = restored_hub(&[minute(0, 1.0), minute(60, 2.0)]);
        // The live feed starts at 125 s; the hour of backfill overlaps the saved minutes 0 and 60.
        hub.on_trade("BTCUSDT", &trade(125_000, 100, 10.0, true), Instant::now());
        let fetched = [agg(30_000, 1, 1, 10.0), agg(90_000, 2, 2, 10.0), agg(121_000, 50, 50, 10.0)];
        hub.merge_backfill("BTCUSDT", &fetched, 125_000);
        // Saved minutes unchanged; minute 120 gets the backfilled sell and the live buy.
        assert_eq!(minutes_of(&hub), vec![minute(0, 1.0), minute(60, 2.0), FpBar { time: 120, levels: vec![(10, 1.0, 1.0)] }]);
        let hour = hub.symbols.lock()["BTCUSDT"].series[&3_600].fp.bars().next().unwrap().clone();
        assert_eq!(hour.levels, vec![(10, 4.0, 1.0)], "1 + 2 saved buys, the live buy, one backfilled sell");
    }

    #[test]
    fn a_closed_minute_goes_to_the_writer_and_a_late_change_writes_it_again() {
        let (hub, mut rx) = restored_hub(&[]);
        hub.on_trade("BTCUSDT", &trade(10_000, 1, 10.0, true), Instant::now());
        assert!(rx.try_recv().is_err(), "minute 0 is still open");
        hub.on_trade("BTCUSDT", &trade(70_000, 2, 11.0, true), Instant::now());
        let job = rx.try_recv().unwrap();
        assert_eq!((job.key.as_str(), job.bars.iter().map(|b| b.time).collect::<Vec<_>>()), ("BTCUSDT", vec![0]));
        // Backfill arrives late (a few seconds after the first live trade) and lands in minute 0,
        // already written: minute 0 is written again with the new totals.
        hub.merge_backfill("BTCUSDT", &[agg(20_000, 0, 0, 10.0)], 10_000);
        let again = rx.try_recv().unwrap();
        assert_eq!(again.bars.iter().map(|b| (b.time, b.levels.clone())).collect::<Vec<_>>(), vec![(0, vec![(10, 1.0, 1.0)])]);
        assert!(rx.try_recv().is_err(), "minute 60 is open, so it isn't written yet");
    }

    #[test]
    fn longer_timeframes_take_saved_minutes_only_from_before_the_one_minute_footprint() {
        let grid = Grid::unaligned(1.0);
        let mut minutes = Footprint::new(60, grid);
        minutes.add_bar(&minute(3_660, 5.0));
        // Saved minutes 0 and 60 are older; 3,660 is also saved but the live footprint has it.
        let fp = footprint_from_minutes(3_600, grid, &[minute(0, 1.0), minute(60, 2.0), minute(3_660, 5.0)], &minutes);
        assert_eq!(fp.bars().map(|b| (b.time, b.levels.clone())).collect::<Vec<_>>(), vec![(0, vec![(10, 3.0, 0.0)]), (3_600, vec![(10, 5.0, 0.0)])]);
    }

    #[test]
    fn jitter_adds_up_to_half() {
        let d = Duration::from_millis(400);
        let j = jittered(d);
        assert!(j >= d && j <= d + d / 2, "{j:?}");
    }
}
