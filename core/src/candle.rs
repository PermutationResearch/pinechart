//! Trade-driven candle sampling. Every interval is built from the same trade
//! stream, so a 1s chart and a 1d chart see the same prints at the same moment.

use std::collections::VecDeque;

pub const WEEK: i64 = 7 * 86_400;
/// Binance weekly bars open on Monday 00:00 UTC; the Unix epoch was a Thursday.
const WEEK_OFFSET: i64 = 4 * 86_400;

/// Intervals the core can serve, in seconds.
pub const INTERVALS: [i64; 11] = [1, 5, 15, 30, 60, 300, 900, 3_600, 14_400, 86_400, WEEK];

/// Bars kept per series. 5000 bars of 1s is ~83 minutes.
pub const HISTORY_CAP: usize = 5_000;

#[derive(Clone, Copy, Debug, PartialEq, Default)]
pub struct Candle {
    /// Bar open time, seconds since epoch.
    pub time: i64,
    pub open: f64,
    pub high: f64,
    pub low: f64,
    pub close: f64,
    /// Taker-buy and taker-sell base volume.
    pub vbuy: f64,
    pub vsell: f64,
    /// Traded value, sum of price x qty (quote volume); pv / volume is the
    /// bar's exact VWAP.
    pub pv: f64,
    /// Number of trades (fills) in the bar.
    pub count: f64,
}

#[derive(Clone, Copy, Debug)]
pub struct Trade {
    /// Exchange match time, ms.
    pub time_ms: i64,
    pub price: f64,
    pub qty: f64,
    /// Taker side was the buyer.
    pub is_buy: bool,
    /// Exchange trade id. Binance numbers each symbol's trades 1, 2, 3, ...,
    /// so a skipped id is a missed trade; Hyperliquid ids are unique only.
    /// An aggregate trade carries the id of the last trade it merged.
    pub id: u64,
}

/// Position of a trade in time: match time, then id for trades in the same ms.
type Stamp = (i64, u64);

pub fn bucket_start(sec: i64, interval: i64) -> i64 {
    if interval == WEEK {
        (sec - WEEK_OFFSET).div_euclid(WEEK) * WEEK + WEEK_OFFSET
    } else {
        sec.div_euclid(interval) * interval
    }
}

/// What one trade did to a series.
#[derive(Debug, PartialEq)]
pub enum Emit {
    /// The previous bar closed (sent before the new bar's first update).
    Closed(Candle),
    /// The open bar after applying the trade.
    Open(Candle),
}

#[derive(Debug)]
pub struct Series {
    pub interval: i64,
    history: VecDeque<Candle>,
    /// First and last trade seen in each history bar, so a recovered trade
    /// from a gap can tell whether it is the bar's new open or close.
    edges: VecDeque<(Stamp, Stamp)>,
    current: Option<Candle>,
    current_edges: (Stamp, Stamp),
}

impl Series {
    pub fn new(interval: i64) -> Self {
        Self {
            interval,
            history: VecDeque::with_capacity(HISTORY_CAP),
            edges: VecDeque::with_capacity(HISTORY_CAP),
            current: None,
            current_edges: ((0, 0), (0, 0)),
        }
    }

    /// Seed from exchange history, oldest first. The last bar is treated as
    /// the still-open bar so live trades keep extending it. Exchange bars are
    /// complete, so their edges span the whole bar and a recovered trade never
    /// moves their open or close.
    pub fn from_history(interval: i64, mut bars: Vec<Candle>) -> Self {
        let mut s = Self::new(interval);
        s.current = bars.pop();
        if let Some(c) = s.current {
            s.current_edges = ((c.time * 1000, 0), (c.time * 1000, 0));
        }
        let skip = bars.len().saturating_sub(HISTORY_CAP);
        for b in bars.into_iter().skip(skip) {
            s.edges.push_back(((b.time * 1000, 0), ((b.time + interval) * 1000, u64::MAX)));
            s.history.push_back(b);
        }
        s
    }

    #[cfg(test)]
    pub fn current(&self) -> Option<Candle> {
        self.current
    }

    /// Closed bars followed by the open bar.
    pub fn snapshot(&self) -> Vec<Candle> {
        self.history.iter().copied().chain(self.current).collect()
    }

    /// Apply one trade. Trades older than the open bar are dropped: the bar
    /// they belong to has already been sent as closed.
    pub fn apply(&mut self, t: &Trade, out: &mut Vec<Emit>) {
        let start = bucket_start(t.time_ms.div_euclid(1000), self.interval);
        let stamp = (t.time_ms, t.id);
        match &mut self.current {
            Some(c) if start == c.time => {
                c.high = c.high.max(t.price);
                c.low = c.low.min(t.price);
                c.close = t.price;
                add_volume(c, t);
                self.current_edges.1 = stamp;
            }
            Some(c) if start < c.time => return,
            _ => {
                if let Some(prev) = self.current.take() {
                    if self.history.len() == HISTORY_CAP {
                        self.history.pop_front();
                        self.edges.pop_front();
                    }
                    self.history.push_back(prev);
                    self.edges.push_back(self.current_edges);
                    out.push(Emit::Closed(prev));
                }
                let mut c = Candle { time: start, open: t.price, high: t.price, low: t.price, close: t.price, ..Default::default() };
                add_volume(&mut c, t);
                self.current = Some(c);
                self.current_edges = (stamp, stamp);
            }
        }
        out.push(Emit::Open(self.current.expect("set above")));
    }

    /// Add a trade recovered after a gap. Unlike [`Series::apply`] it may land
    /// in any bar: it widens the high and low, adds volume, and becomes the
    /// open or close only if it came before or after every trade the bar has.
    /// `fills` is how many exchange trades `t` stands for (an aggregate merges
    /// several). Returns false if it is older than the kept history.
    pub fn merge(&mut self, t: &Trade, fills: f64) -> bool {
        let start = bucket_start(t.time_ms.div_euclid(1000), self.interval);
        let stamp = (t.time_ms, t.id);
        let (bar, edges) = match self.current {
            None => {
                self.apply(t, &mut Vec::new());
                self.current.as_mut().expect("applied").count += fills - 1.0;
                return true;
            }
            Some(c) if start > c.time => {
                self.apply(t, &mut Vec::new());
                self.current.as_mut().expect("applied").count += fills - 1.0;
                return true;
            }
            Some(c) if start == c.time => (self.current.as_mut().expect("matched"), &mut self.current_edges),
            Some(_) => match self.history.binary_search_by_key(&start, |c| c.time) {
                Ok(i) => (&mut self.history[i], &mut self.edges[i]),
                Err(0) if self.history.len() == HISTORY_CAP => return false,
                Err(i) => {
                    let mut c = Candle { time: start, open: t.price, high: t.price, low: t.price, close: t.price, ..Default::default() };
                    add_volume(&mut c, t);
                    c.count = fills;
                    self.history.insert(i, c);
                    self.edges.insert(i, (stamp, stamp));
                    if self.history.len() > HISTORY_CAP {
                        self.history.pop_front();
                        self.edges.pop_front();
                    }
                    return true;
                }
            },
        };
        bar.high = bar.high.max(t.price);
        bar.low = bar.low.min(t.price);
        add_volume(bar, t);
        bar.count += fills - 1.0;
        if stamp < edges.0 {
            bar.open = t.price;
            edges.0 = stamp;
        }
        if stamp > edges.1 {
            bar.close = t.price;
            edges.1 = stamp;
        }
        true
    }
}

fn add_volume(c: &mut Candle, t: &Trade) {
    c.count += 1.0;
    c.pv += t.price * t.qty;
    if t.is_buy {
        c.vbuy += t.qty;
    } else {
        c.vsell += t.qty;
    }
}

/// Roll finer bars (oldest first) up into `interval` bars.
pub fn aggregate(bars: &[Candle], interval: i64) -> Vec<Candle> {
    let mut out: Vec<Candle> = Vec::new();
    for b in bars {
        let start = bucket_start(b.time, interval);
        match out.last_mut() {
            Some(c) if c.time == start => {
                c.high = c.high.max(b.high);
                c.low = c.low.min(b.low);
                c.close = b.close;
                c.vbuy += b.vbuy;
                c.vsell += b.vsell;
                c.pv += b.pv;
                c.count += b.count;
            }
            _ => out.push(Candle { time: start, ..*b }),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn trade(sec: f64, price: f64, qty: f64, is_buy: bool) -> Trade {
        Trade { time_ms: (sec * 1000.0) as i64, price, qty, is_buy, id: (sec * 1000.0) as u64 }
    }

    #[test]
    fn trades_in_one_bucket_build_one_open_bar() {
        let mut s = Series::new(60);
        let mut out = Vec::new();
        s.apply(&trade(120.0, 10.0, 1.0, true), &mut out);
        s.apply(&trade(130.5, 12.0, 2.0, false), &mut out);
        s.apply(&trade(179.9, 9.0, 0.5, true), &mut out);
        let c = s.current().unwrap();
        assert_eq!((c.time, c.open, c.high, c.low, c.close), (120, 10.0, 12.0, 9.0, 9.0));
        assert_eq!((c.vbuy, c.vsell), (1.5, 2.0));
        assert_eq!((c.pv, c.count), (10.0 + 24.0 + 4.5, 3.0));
        assert!(out.iter().all(|e| matches!(e, Emit::Open(_))), "no bar closed yet: {out:?}");
    }

    #[test]
    fn crossing_a_boundary_closes_the_bar_before_opening_the_next() {
        let mut s = Series::new(5);
        let mut out = Vec::new();
        s.apply(&trade(1.0, 10.0, 1.0, true), &mut out);
        out.clear();
        s.apply(&trade(5.0, 11.0, 1.0, true), &mut out);
        assert_eq!(out.len(), 2);
        assert!(matches!(out[0], Emit::Closed(c) if c.time == 0 && c.close == 10.0));
        assert!(matches!(out[1], Emit::Open(c) if c.time == 5 && c.open == 11.0));
        assert_eq!(s.snapshot().len(), 2);
    }

    #[test]
    fn late_trade_for_a_closed_bar_is_dropped() {
        let mut s = Series::new(5);
        let mut out = Vec::new();
        s.apply(&trade(6.0, 10.0, 1.0, true), &mut out);
        out.clear();
        s.apply(&trade(4.0, 99.0, 1.0, true), &mut out);
        assert!(out.is_empty());
        assert_eq!(s.current().unwrap().high, 10.0);
    }

    #[test]
    fn a_recovered_trade_lands_in_its_bar_and_moves_open_or_close_only_at_the_edges() {
        let mut s = Series::new(60);
        let mut out = Vec::new();
        // Live: 61 s and 100 s in bar 60, then 125 s opens bar 120.
        for (sec, price) in [(61.0, 10.0), (100.0, 11.0), (125.0, 12.0)] {
            s.apply(&trade(sec, price, 1.0, true), &mut out);
        }
        // Recovered: before the first live trade of bar 60, between, and after its last.
        assert!(s.merge(&trade(60.5, 9.0, 1.0, false), 1.0));
        assert!(s.merge(&trade(80.0, 15.0, 1.0, false), 1.0));
        assert!(s.merge(&trade(110.0, 10.5, 2.0, true), 3.0));
        let b = s.snapshot()[0];
        assert_eq!((b.open, b.high, b.low, b.close), (9.0, 15.0, 9.0, 10.5));
        assert_eq!((b.vbuy, b.vsell, b.count), (4.0, 2.0, 7.0));
        // A trade in a bar nobody saw is inserted in time order.
        let mut s2 = Series::new(60);
        s2.apply(&trade(5.0, 1.0, 1.0, true), &mut out);
        s2.apply(&trade(185.0, 3.0, 1.0, true), &mut out);
        assert!(s2.merge(&trade(70.0, 2.0, 1.0, true), 1.0));
        assert_eq!(s2.snapshot().iter().map(|c| (c.time, c.close)).collect::<Vec<_>>(), [(0, 1.0), (60, 2.0), (180, 3.0)]);
    }

    #[test]
    fn recovered_trades_never_move_the_open_or_close_of_exchange_bars() {
        let bars = vec![Candle { time: 0, open: 5.0, high: 6.0, low: 4.0, close: 5.5, ..Default::default() }, Candle { time: 60, open: 5.5, ..Default::default() }];
        let mut s = Series::from_history(60, bars);
        assert!(s.merge(&trade(30.0, 7.0, 1.0, true), 1.0));
        let b = s.snapshot()[0];
        assert_eq!((b.open, b.high, b.close), (5.0, 7.0, 5.5));
    }

    #[test]
    fn weekly_buckets_open_on_monday() {
        // 2026-10-29 is a Thursday; the week opened Monday 2026-10-26 00:00 UTC.
        let thu = 1_793_232_000 + 3_600;
        assert_eq!(bucket_start(thu, WEEK), 1_793_232_000 - 3 * 86_400);
    }

    #[test]
    fn history_is_capped() {
        let bars: Vec<Candle> = (0..HISTORY_CAP as i64 + 10).map(|i| Candle { time: i, ..Default::default() }).collect();
        let s = Series::from_history(1, bars);
        let snap = s.snapshot();
        assert_eq!(snap.len(), HISTORY_CAP + 1);
        assert_eq!(snap.last().unwrap().time, HISTORY_CAP as i64 + 9);
    }

    #[test]
    fn aggregate_rolls_1s_into_5s() {
        let bars: Vec<Candle> = (0..10)
            .map(|i| Candle { time: i, open: i as f64, high: i as f64 + 1.0, low: i as f64 - 1.0, close: i as f64, vbuy: 1.0, vsell: 0.0, pv: 2.0, count: 3.0 })
            .collect();
        let agg = aggregate(&bars, 5);
        assert_eq!(agg.len(), 2);
        assert_eq!((agg[0].open, agg[0].high, agg[0].low, agg[0].close, agg[0].vbuy, agg[0].pv, agg[0].count), (0.0, 5.0, -1.0, 4.0, 5.0, 10.0, 15.0));
        assert_eq!(agg[1].time, 5);
    }
}
