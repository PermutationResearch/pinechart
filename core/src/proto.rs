//! Binary frames sent to the browser. Fixed little-endian layouts so the client
//! reads them with a DataView and no parsing. Every f64 starts on an 8-byte
//! boundary.
//!
//! Header (8 bytes): kind u8 | flag u8 | sub_id u16 | interval_secs u32
//!
//! kind 1, CANDLE (96 bytes): header (flag = 1 when the bar closed), then
//!   time, open, high, low, close, vbuy, vsell, pv, count, exchange_ms, sent_ms
//!   as f64. pv is the traded value (sum of price x qty), count the number of
//!   trades. exchange_ms is the match time
//!   of the trade that produced the update and sent_ms the core's wall clock
//!   when it encoded the frame, so the client can split end-to-end latency into
//!   exchange->core and core->browser.
//!
//! kind 2, SNAPSHOT: header, count u32, 4 pad bytes, then count bars of
//!   time, open, high, low, close, vbuy, vsell, pv, count as f64.
//!
//! kind 3, FP_LEVEL (40 bytes): header, time f64, idx i32, 4 pad bytes,
//!   buy f64, sell f64. The new totals of the one footprint level a trade
//!   touched (absolute, so a dropped or repeated frame cannot corrupt a level).
//!
//! kind 4, FP_SNAPSHOT: header, bar count u32, 4 pad bytes, bin f64, then per
//!   bar: time f64, level count u32, 4 pad bytes, then levels of
//!   idx i32, buy f32, sell f32, 4 pad bytes. Level price = idx * bin.
//!   Replaces every footprint bar the client holds for the series.

use bytes::{BufMut, Bytes, BytesMut};

use crate::candle::Candle;
use crate::footprint::{Footprint, LevelUpdate};

pub const KIND_CANDLE: u8 = 1;
pub const KIND_SNAPSHOT: u8 = 2;
pub const KIND_FP_LEVEL: u8 = 3;
pub const KIND_FP_SNAPSHOT: u8 = 4;
pub const CANDLE_FRAME_LEN: usize = 96;
pub const BAR_LEN: usize = 72;
pub const FP_LEVEL_FRAME_LEN: usize = 40;

fn header(buf: &mut BytesMut, kind: u8, flag: u8, sub_id: u16, interval: i64) {
    buf.put_u8(kind);
    buf.put_u8(flag);
    buf.put_u16_le(sub_id);
    buf.put_u32_le(interval as u32);
}

fn bar(buf: &mut BytesMut, c: &Candle) {
    for v in [c.time as f64, c.open, c.high, c.low, c.close, c.vbuy, c.vsell, c.pv, c.count] {
        buf.put_f64_le(v);
    }
}

/// Candle frames are shared by every subscriber of a series, so sub_id is 0
/// here and patched per connection with [`with_sub_id`].
pub fn candle(c: &Candle, closed: bool, interval: i64, exchange_ms: i64, sent_ms: i64) -> Bytes {
    let mut buf = BytesMut::with_capacity(CANDLE_FRAME_LEN);
    header(&mut buf, KIND_CANDLE, closed as u8, 0, interval);
    bar(&mut buf, c);
    buf.put_f64_le(exchange_ms as f64);
    buf.put_f64_le(sent_ms as f64);
    buf.freeze()
}

pub fn snapshot(bars: &[Candle], interval: i64, sub_id: u16) -> Bytes {
    let mut buf = BytesMut::with_capacity(16 + bars.len() * BAR_LEN);
    header(&mut buf, KIND_SNAPSHOT, 0, sub_id, interval);
    buf.put_u32_le(bars.len() as u32);
    buf.put_u32_le(0);
    for c in bars {
        bar(&mut buf, c);
    }
    buf.freeze()
}

/// Shared like [`candle`]: sub_id 0.
pub fn fp_level(u: &LevelUpdate, interval: i64) -> Bytes {
    let mut buf = BytesMut::with_capacity(FP_LEVEL_FRAME_LEN);
    header(&mut buf, KIND_FP_LEVEL, 0, 0, interval);
    buf.put_f64_le(u.time as f64);
    buf.put_i32_le(u.idx);
    buf.put_u32_le(0);
    buf.put_f64_le(u.buy);
    buf.put_f64_le(u.sell);
    buf.freeze()
}

pub fn fp_snapshot(fp: &Footprint, sub_id: u16) -> Bytes {
    let levels: usize = fp.bars().map(|b| b.levels.len()).sum();
    let count = fp.bars().count();
    let mut buf = BytesMut::with_capacity(24 + count * 16 + levels * 16);
    header(&mut buf, KIND_FP_SNAPSHOT, 0, sub_id, fp.interval);
    buf.put_u32_le(count as u32);
    buf.put_u32_le(0);
    buf.put_f64_le(fp.bin());
    for b in fp.bars() {
        buf.put_f64_le(b.time as f64);
        buf.put_u32_le(b.levels.len() as u32);
        buf.put_u32_le(0);
        for &(idx, buy, sell) in &b.levels {
            buf.put_i32_le(idx);
            buf.put_f32_le(buy as f32);
            buf.put_f32_le(sell as f32);
            buf.put_u32_le(0);
        }
    }
    buf.freeze()
}

pub fn with_sub_id(frame: &Bytes, sub_id: u16) -> Bytes {
    if sub_id == 0 {
        return frame.clone();
    }
    let mut b = BytesMut::from(&frame[..]);
    b[2..4].copy_from_slice(&sub_id.to_le_bytes());
    b.freeze()
}

pub fn kind(frame: &[u8]) -> u8 {
    frame[0]
}

/// An update to the open bar: a newer one makes it obsolete.
pub fn is_open_candle(frame: &[u8]) -> bool {
    frame[0] == KIND_CANDLE && frame[1] == 0
}

/// (bar time bits, level idx) of an FP_LEVEL frame: a newer frame for the same
/// key makes it obsolete.
pub fn fp_level_key(frame: &[u8]) -> Option<(u64, i32)> {
    (frame[0] == KIND_FP_LEVEL).then(|| (u64::from_le_bytes(frame[8..16].try_into().unwrap()), i32::from_le_bytes(frame[16..20].try_into().unwrap())))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::candle::Trade;
    use crate::footprint::Grid;

    fn f64_at(b: &[u8], off: usize) -> f64 {
        f64::from_le_bytes(b[off..off + 8].try_into().unwrap())
    }

    #[test]
    fn candle_frame_layout() {
        let c = Candle { time: 60, open: 1.0, high: 2.0, low: 0.5, close: 1.5, vbuy: 3.0, vsell: 4.0, pv: 8.5, count: 6.0 };
        let f = with_sub_id(&candle(&c, true, 60, 1_000, 1_005), 7);
        assert_eq!(f.len(), CANDLE_FRAME_LEN);
        assert_eq!((f[0], f[1], u16::from_le_bytes([f[2], f[3]])), (KIND_CANDLE, 1, 7));
        assert_eq!(u32::from_le_bytes(f[4..8].try_into().unwrap()), 60);
        let vals: Vec<f64> = (0..11).map(|i| f64_at(&f, 8 + i * 8)).collect();
        assert_eq!(vals, [60.0, 1.0, 2.0, 0.5, 1.5, 3.0, 4.0, 8.5, 6.0, 1_000.0, 1_005.0]);
        assert!(!is_open_candle(&f));
        assert!(is_open_candle(&candle(&c, false, 60, 0, 0)));
    }

    #[test]
    fn snapshot_frame_layout() {
        let bars = [Candle { time: 1, ..Default::default() }, Candle { time: 2, close: 9.0, pv: 3.0, count: 4.0, ..Default::default() }];
        let f = snapshot(&bars, 1, 3);
        assert_eq!(f.len(), 16 + 2 * BAR_LEN);
        assert_eq!(u32::from_le_bytes(f[8..12].try_into().unwrap()), 2);
        assert_eq!(f64_at(&f, 16 + BAR_LEN), 2.0);
        assert_eq!(f64_at(&f, 16 + BAR_LEN + 32), 9.0);
        assert_eq!(f64_at(&f, 16 + BAR_LEN + 56), 3.0);
        assert_eq!(f64_at(&f, 16 + BAR_LEN + 64), 4.0);
    }

    #[test]
    fn fp_level_frame_layout() {
        let f = fp_level(&LevelUpdate { time: 120, idx: -3, buy: 1.5, sell: 2.25 }, 60);
        assert_eq!(f.len(), FP_LEVEL_FRAME_LEN);
        assert_eq!((kind(&f), u32::from_le_bytes(f[4..8].try_into().unwrap())), (KIND_FP_LEVEL, 60));
        assert_eq!((f64_at(&f, 8), i32::from_le_bytes(f[16..20].try_into().unwrap()), f64_at(&f, 24), f64_at(&f, 32)), (120.0, -3, 1.5, 2.25));
        assert_eq!(fp_level_key(&f), Some((120f64.to_bits(), -3)));
        assert_eq!(fp_level_key(&candle(&Candle::default(), false, 60, 0, 0)), None);
    }

    #[test]
    fn fp_snapshot_frame_layout() {
        let mut fp = Footprint::new(60, Grid::unaligned(0.5));
        for (sec, price, qty, is_buy) in [(0, 10.0, 1.0, true), (1, 10.6, 2.0, false), (61, 11.0, 4.0, true)] {
            fp.apply(&Trade { time_ms: sec * 1000, price, qty, is_buy, id: 0 });
        }
        let f = fp_snapshot(&fp, 9);
        assert_eq!(f.len(), 24 + 2 * 16 + 3 * 16);
        assert_eq!((kind(&f), u16::from_le_bytes([f[2], f[3]]), u32::from_le_bytes(f[8..12].try_into().unwrap())), (KIND_FP_SNAPSHOT, 9, 2));
        assert_eq!(f64_at(&f, 16), 0.5);
        // bar 0 at 24: time 0, 2 levels (20 then 21)
        assert_eq!((f64_at(&f, 24), u32::from_le_bytes(f[32..36].try_into().unwrap())), (0.0, 2));
        let lvl = |off: usize| (i32::from_le_bytes(f[off..off + 4].try_into().unwrap()), f32::from_le_bytes(f[off + 4..off + 8].try_into().unwrap()), f32::from_le_bytes(f[off + 8..off + 12].try_into().unwrap()));
        assert_eq!(lvl(40), (20, 1.0, 0.0));
        assert_eq!(lvl(56), (21, 0.0, 2.0));
        // bar 1 at 72: time 60, one level 22
        assert_eq!((f64_at(&f, 72), u32::from_le_bytes(f[80..84].try_into().unwrap())), (60.0, 1));
        assert_eq!(lvl(88), (22, 4.0, 0.0));
    }
}
