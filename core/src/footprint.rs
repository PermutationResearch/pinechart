//! Footprint: taker-buy and taker-sell volume per price level per bar, built
//! from the same trades as the candles. A level is a whole number of exchange
//! ticks, so every level holds the same number of tradable prices; with an
//! arbitrary level size some levels would hold one tick and others two, and
//! volume would alternate by construction. Prices map to integer level indices
//! through integer tick counts, never `floor(price / bin)` on floats (0.3 / 0.1
//! is 2.9999999999999996). The grid is fixed per symbol so every interval
//! shares it and the client can coarsen it by whole factors.
//!
//! Volume adds up, so trades may arrive in any order: a backfilled trade for an
//! older bar lands in that bar, and the result is the same as in time order.

use std::collections::VecDeque;

use crate::candle::{HISTORY_CAP, Trade, bucket_start};

/// Target level size as a fraction of price (Market Monkey uses about 0.005%).
const BIN_FRACTION: f64 = 0.000_05;

/// Price levels: `k` exchange ticks each. Without a known tick the level size
/// is a round number and prices are floored with a small tolerance.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Grid {
    pub tick: f64,
    pub k: i64,
    aligned: bool,
}

/// Tick multiples tried for a level, largest first.
const TICK_MULTIPLES: [i64; 16] = [10_000, 5_000, 2_500, 2_000, 1_000, 500, 250, 200, 100, 50, 25, 20, 10, 5, 2, 1];

impl Grid {
    /// The largest round multiple of `tick` no bigger than the target level
    /// size for `price` (at least one tick).
    pub fn aligned(price: f64, tick: f64) -> Self {
        let target = price * BIN_FRACTION;
        let k = TICK_MULTIPLES.into_iter().find(|&k| k as f64 * tick <= target).unwrap_or(1);
        Self { tick, k, aligned: true }
    }

    /// A round level size with no tick to align to.
    pub fn unaligned(bin: f64) -> Self {
        Self { tick: bin, k: 1, aligned: false }
    }

    /// Rebuild a grid from its saved parts (see store.rs).
    pub fn from_parts(tick: f64, k: i64, aligned: bool) -> Self {
        Self { tick, k: k.max(1), aligned }
    }

    pub fn is_aligned(&self) -> bool {
        self.aligned
    }

    pub fn for_price(price: f64, tick: Option<f64>) -> Self {
        match tick {
            Some(t) if t > 0.0 && t.is_finite() => Self::aligned(price, t),
            _ => Self::unaligned(nice_bin(price)),
        }
    }

    pub fn bin(&self) -> f64 {
        self.tick * self.k as f64
    }

    pub fn level_of(&self, price: f64) -> i32 {
        if self.aligned {
            // Exchange prices sit on the tick grid, so rounding recovers the exact tick count.
            ((price / self.tick).round() as i64).div_euclid(self.k) as i32
        } else {
            (price / self.tick + 1e-9).floor() as i32
        }
    }
}

/// Hyperliquid perp prices carry at most five significant figures, so the
/// tick is a power of ten that depends on the price's magnitude.
pub fn hyperliquid_tick(price: f64) -> Option<f64> {
    (price > 0.0 && price.is_finite()).then(|| 10f64.powi(price.log10().floor() as i32 - 4))
}

/// A round level size near `price * BIN_FRACTION`: 1, 2, 2.5 or 5 times a power of ten.
pub fn nice_bin(price: f64) -> f64 {
    let target = price * BIN_FRACTION;
    if !(target.is_finite() && target > 0.0) {
        return 1.0;
    }
    let decade = 10f64.powf(target.log10().floor());
    let step = [5.0, 2.5, 2.0, 1.0].into_iter().find(|m| m * decade <= target).unwrap_or(1.0);
    step * decade
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct FpBar {
    /// Bar open time, seconds.
    pub time: i64,
    /// (level index, taker buy, taker sell), sorted by index.
    pub levels: Vec<(i32, f64, f64)>,
}

/// The level a trade touched, with that level's new totals.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct LevelUpdate {
    pub time: i64,
    pub idx: i32,
    pub buy: f64,
    pub sell: f64,
}

#[derive(Debug)]
pub struct Footprint {
    pub interval: i64,
    pub grid: Grid,
    bars: VecDeque<FpBar>,
}

impl Footprint {
    pub fn new(interval: i64, grid: Grid) -> Self {
        Self { interval, grid, bars: VecDeque::new() }
    }

    pub fn bin(&self) -> f64 {
        self.grid.bin()
    }

    pub fn bars(&self) -> impl Iterator<Item = &FpBar> {
        self.bars.iter()
    }

    /// Add one trade. Returns None only for a trade older than every bar kept
    /// once the history is full.
    pub fn apply(&mut self, t: &Trade) -> Option<LevelUpdate> {
        let time = bucket_start(t.time_ms.div_euclid(1000), self.interval);
        let idx = self.grid.level_of(t.price);
        let (buy, sell) = if t.is_buy { (t.qty, 0.0) } else { (0.0, t.qty) };
        self.add(time, idx, buy, sell)
    }

    /// Add a saved finer bar (e.g. one minute) into this footprint's bar that
    /// contains it. Its levels must already be on this grid (see `regrid`).
    pub fn add_bar(&mut self, bar: &FpBar) {
        let time = bucket_start(bar.time, self.interval);
        for &(idx, buy, sell) in &bar.levels {
            self.add(time, idx, buy, sell);
        }
    }

    /// Bars with `from <= time < to`.
    pub fn bars_in(&self, from: i64, to: i64) -> impl Iterator<Item = &FpBar> {
        self.bars.iter().filter(move |b| b.time >= from && b.time < to)
    }

    /// Add volume to one level of the bar opening at `time` (already bucketed).
    fn add(&mut self, time: i64, idx: i32, buy: f64, sell: f64) -> Option<LevelUpdate> {
        // Live trades hit the newest bar, so check it before searching.
        let pos = match self.bars.back() {
            Some(b) if b.time == time => self.bars.len() - 1,
            Some(b) if b.time < time => self.push(time),
            None => self.push(time),
            _ => match self.bars.binary_search_by_key(&time, |b| b.time) {
                Ok(i) => i,
                Err(_) if self.bars.len() == HISTORY_CAP => return None,
                Err(i) => {
                    self.bars.insert(i, FpBar { time, levels: Vec::new() });
                    i
                }
            },
        };
        let levels = &mut self.bars[pos].levels;
        let at = match levels.binary_search_by_key(&idx, |l| l.0) {
            Ok(i) => i,
            Err(i) => {
                levels.insert(i, (idx, 0.0, 0.0));
                i
            }
        };
        let level = &mut levels[at];
        level.1 += buy;
        level.2 += sell;
        Some(LevelUpdate { time, idx, buy: level.1, sell: level.2 })
    }

    fn push(&mut self, time: i64) -> usize {
        if self.bars.len() == HISTORY_CAP {
            self.bars.pop_front();
        }
        self.bars.push_back(FpBar { time, levels: Vec::new() });
        self.bars.len() - 1
    }
}

/// A bar's levels moved onto another grid (a saved file written with a
/// different level size): each level goes where its midpoint price falls.
pub fn regrid(bar: &FpBar, from: Grid, to: Grid) -> FpBar {
    if from == to {
        return bar.clone();
    }
    let mut out = Footprint::new(1, to);
    for &(idx, buy, sell) in &bar.levels {
        let mid = (idx as f64 + 0.5) * from.bin();
        out.add(bar.time, to.level_of(mid), buy, sell);
    }
    out.bars.pop_front().unwrap_or(FpBar { time: bar.time, levels: Vec::new() })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn trade(sec: f64, price: f64, qty: f64, is_buy: bool) -> Trade {
        Trade { time_ms: (sec * 1000.0) as i64, price, qty, is_buy, id: 0 }
    }

    #[test]
    fn levels_are_whole_ticks_and_exact_on_the_tick_grid() {
        // SOL at 96 with a 0.01 tick: the 0.0048 target is under one tick, so one tick a level.
        assert_eq!(Grid::aligned(96.0, 0.01).k, 1);
        // BTC at 77,000 with a 0.01 tick: largest round multiple under 3.85 is 250 ticks = 2.5.
        let btc = Grid::aligned(77_000.0, 0.01);
        assert_eq!((btc.k, btc.bin()), (250, 2.5));
        // 0.3 / 0.1 = 2.9999999999999996 in floats; the tick grid still puts 0.3 on level 3.
        assert_eq!(Grid::aligned(0.3, 0.1).level_of(0.3), 3);
        assert_eq!(Grid::unaligned(0.1).level_of(0.3), 3);
        assert_eq!(btc.level_of(77_002.49), 30_800);
        assert_eq!(btc.level_of(77_002.50), 30_801);
        assert_eq!(btc.level_of(-2.5), -1);
    }

    #[test]
    fn minute_bars_add_up_to_exactly_the_hour_built_from_trades() {
        let trades = [trade(10.0, 100.0, 1.0, true), trade(70.0, 101.0, 2.0, false), trade(3_590.0, 100.0, 0.5, false), trade(3_610.0, 99.0, 1.0, true)];
        let mut hour = Footprint::new(3_600, Grid::unaligned(1.0));
        let mut minutes = Footprint::new(60, Grid::unaligned(1.0));
        for t in &trades {
            hour.apply(t);
            minutes.apply(t);
        }
        let mut rebuilt = Footprint::new(3_600, Grid::unaligned(1.0));
        for b in minutes.bars() {
            rebuilt.add_bar(b);
        }
        assert_eq!(rebuilt.bars().cloned().collect::<Vec<_>>(), hour.bars().cloned().collect::<Vec<_>>());
        assert_eq!(minutes.bars_in(60, 3_600).map(|b| b.time).collect::<Vec<_>>(), [60, 3_540]);
    }

    #[test]
    fn regridding_moves_levels_by_their_midpoint_and_keeps_volume() {
        let bar = FpBar { time: 60, levels: vec![(40, 1.0, 0.0), (41, 0.0, 2.0), (43, 3.0, 1.0)] };
        // 0.25 levels onto 1.0 levels: 10.0-10.25 and 10.25-10.5 land in 10, 10.75-11.0 in 10 too.
        let to = Grid::unaligned(1.0);
        let r = regrid(&bar, Grid::unaligned(0.25), to);
        assert_eq!(r.levels, vec![(10, 4.0, 3.0)]);
        assert_eq!(regrid(&bar, to, to), bar);
    }

    #[test]
    fn hyperliquid_ticks_follow_five_significant_figures() {
        let near = |a: Option<f64>, b: f64| (a.unwrap() - b).abs() <= b * 1e-9;
        assert!(near(hyperliquid_tick(77_000.0), 1.0));
        assert!(near(hyperliquid_tick(3_412.5), 0.1));
        assert!(near(hyperliquid_tick(0.012_345), 0.000_001));
        assert_eq!(hyperliquid_tick(0.0), None);
    }

    #[test]
    fn bins_are_round_and_near_the_target() {
        let near = |a: f64, b: f64| (a - b).abs() <= b * 1e-9;
        for (price, bin) in [(77_000.0, 2.5), (3_000.0, 0.1), (150.0, 0.005), (0.000_012, 5e-10)] {
            assert!(near(nice_bin(price), bin), "{price}: {} != {bin}", nice_bin(price));
        }
        assert_eq!(nice_bin(0.0), 1.0);
    }

    #[test]
    fn trades_sum_per_level_and_side() {
        let mut fp = Footprint::new(60, Grid::unaligned(2.5));
        fp.apply(&trade(120.0, 100.0, 1.0, true));
        fp.apply(&trade(121.0, 101.0, 2.0, false));
        let u = fp.apply(&trade(122.0, 102.4, 0.5, true)).unwrap();
        assert_eq!(u, LevelUpdate { time: 120, idx: 40, buy: 1.5, sell: 2.0 });
        fp.apply(&trade(123.0, 97.6, 4.0, false));
        let bar = fp.bars().next().unwrap();
        assert_eq!(bar.levels, vec![(39, 0.0, 4.0), (40, 1.5, 2.0)]);
    }

    #[test]
    fn order_of_arrival_does_not_change_the_result() {
        let trades = [trade(0.5, 10.0, 1.0, true), trade(61.0, 11.0, 2.0, false), trade(59.0, 10.0, 3.0, false), trade(1.0, 12.0, 1.0, true)];
        let mut in_order = Footprint::new(60, Grid::unaligned(1.0));
        let mut sorted = trades;
        sorted.sort_by_key(|t| t.time_ms);
        for t in &sorted {
            in_order.apply(t);
        }
        let mut shuffled = Footprint::new(60, Grid::unaligned(1.0));
        for t in &trades {
            shuffled.apply(t);
        }
        assert_eq!(in_order.bars().cloned().collect::<Vec<_>>(), shuffled.bars().cloned().collect::<Vec<_>>());
        assert_eq!(in_order.bars().map(|b| b.time).collect::<Vec<_>>(), [0, 60]);
    }

    #[test]
    fn a_missing_older_bar_is_inserted_in_place() {
        let mut fp = Footprint::new(60, Grid::unaligned(1.0));
        fp.apply(&trade(0.0, 10.0, 1.0, true));
        fp.apply(&trade(130.0, 10.0, 1.0, true));
        fp.apply(&trade(70.0, 10.0, 1.0, true));
        assert_eq!(fp.bars().map(|b| b.time).collect::<Vec<_>>(), [0, 60, 120]);
    }

    #[test]
    fn history_is_capped_and_trades_before_it_are_dropped() {
        let mut fp = Footprint::new(1, Grid::unaligned(1.0));
        for i in 0..HISTORY_CAP as i64 + 5 {
            fp.apply(&Trade { time_ms: (i + 10) * 1000, price: 1.0, qty: 1.0, is_buy: true, id: 0 });
        }
        assert_eq!(fp.bars().count(), HISTORY_CAP);
        assert_eq!(fp.bars().next().unwrap().time, 15);
        assert!(fp.apply(&trade(3.0, 1.0, 1.0, true)).is_none());
    }
}
