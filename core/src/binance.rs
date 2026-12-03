//! Binance spot: REST klines for history, the raw `@trade` stream for live data.
//! `@trade` carries every match as it happens; `@kline_*` and `@aggTrade` are
//! derived streams that arrive later, so candles are built here from trades.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;

use crate::candle::{Candle, HISTORY_CAP, Trade, aggregate};
use crate::hub::Hub;

#[derive(Clone, Debug)]
pub struct Endpoints {
    pub rest: String,
    pub ws: String,
}

impl Endpoints {
    pub fn from_env() -> Self {
        Self {
            rest: std::env::var("PINECHART_REST").unwrap_or_else(|_| "https://data-api.binance.vision".into()),
            ws: std::env::var("PINECHART_WS").unwrap_or_else(|_| "wss://stream.binance.com:9443/ws".into()),
        }
    }
}

/// Binance's name for an interval, or None when it has to be built from 1s bars.
fn native_interval(secs: i64) -> Option<&'static str> {
    Some(match secs {
        1 => "1s",
        60 => "1m",
        300 => "5m",
        900 => "15m",
        3_600 => "1h",
        14_400 => "4h",
        86_400 => "1d",
        604_800 => "1w",
        _ => return None,
    })
}

type RawKline = (i64, String, String, String, String, String, i64, String, i64, String, String, String);

/// Klines per REST request (Binance spot maximum).
const PAGE: i64 = 1000;
/// No Binance spot data predates this (2017-01-01), so windows stop here.
const EARLIEST_MS: i64 = 1_483_228_800_000;

/// Most recent bars for `interval`, oldest first; the last one is still open.
/// Fills the series' full HISTORY_CAP window with page requests in parallel,
/// so long-lookback scripts have warm-up on 1s and 1m charts too.
pub async fn fetch_history(http: &reqwest::Client, ep: &Endpoints, symbol: &str, interval: i64) -> Result<Vec<Candle>> {
    let (name, source_secs, rollup) = match native_interval(interval) {
        Some(n) => (n, interval, false),
        // 5s/15s/30s: rolled up from the same 5,000 1s bars.
        None if interval < 60 => ("1s", 1, true),
        None => bail!("unsupported interval {interval}s"),
    };
    let now_ms = crate::hub::now_ms();
    let pages = kline_windows(now_ms, source_secs * 1000, PAGE, HISTORY_CAP as i64, EARLIEST_MS).into_iter().map(|(from, to)| {
        let url = format!("{}/api/v3/klines?symbol={symbol}&interval={name}&startTime={from}&endTime={to}&limit={PAGE}", ep.rest);
        async move {
            let res = http.get(&url).send().await.with_context(|| format!("GET {url}"))?;
            let status = res.status();
            if !status.is_success() {
                bail!("GET {url}: {status}: {}", res.text().await.unwrap_or_default());
            }
            let raw: Vec<RawKline> = res.json().await.context("decode klines")?;
            raw.iter().map(parse_kline).collect::<Result<Vec<_>>>()
        }
    });
    let mut by_time = BTreeMap::new();
    for page in futures_util::future::try_join_all(pages).await? {
        for c in page {
            by_time.insert(c.time, c);
        }
    }
    let bars: Vec<Candle> = by_time.into_values().collect();
    Ok(if rollup { aggregate(&bars, interval) } else { bars })
}

/// Request windows of at most `page` bars, newest first, covering the last
/// `max_bars` bars before `end_ms` on the `tf_ms` grid and never before `floor_ms`.
fn kline_windows(end_ms: i64, tf_ms: i64, page: i64, max_bars: i64, floor_ms: i64) -> Vec<(i64, i64)> {
    let mut out = Vec::new();
    let mut to = end_ms;
    let mut covered = 0;
    while covered < max_bars && to >= floor_ms {
        let n = page.min(max_bars - covered);
        let from = (to.div_euclid(tf_ms) * tf_ms - (n - 1) * tf_ms).max(floor_ms);
        out.push((from, to));
        covered += n;
        to = from - 1;
    }
    out
}

fn parse_kline(k: &RawKline) -> Result<Candle> {
    let f = |s: &str| s.parse::<f64>().with_context(|| format!("bad number {s:?}"));
    let volume = f(&k.5)?;
    let vbuy = f(&k.9)?;
    // Field 7 is quote volume, the exact traded value; field 8 the trade count.
    Ok(Candle { time: k.0 / 1000, open: f(&k.1)?, high: f(&k.2)?, low: f(&k.3)?, close: f(&k.4)?, vbuy, vsell: volume - vbuy, pv: f(&k.7)?, count: k.8 as f64 })
}

#[derive(Deserialize)]
struct RawAggTrade {
    #[serde(rename = "a")]
    id: i64,
    /// First and last trade id merged into this aggregate.
    #[serde(rename = "f")]
    first_id: u64,
    #[serde(rename = "l")]
    last_id: u64,
    #[serde(rename = "p")]
    price: String,
    #[serde(rename = "q")]
    qty: String,
    #[serde(rename = "T")]
    time_ms: i64,
    #[serde(rename = "m")]
    buyer_maker: bool,
}

/// Aggregate trades per REST request (Binance maximum).
const AGG_PAGE: usize = 1000;
/// Stops a runaway backfill on an unexpectedly busy symbol (about 400k trades).
const AGG_MAX_PAGES: usize = 400;

/// One aggregate trade: `trade.id` is the last trade id it merged.
#[derive(Clone, Copy, Debug)]
pub struct AggTrade {
    pub trade: Trade,
    pub first_id: u64,
}

/// Aggregate trades (same taker order and price merged) with `from_ms <= T <
/// to_ms`, oldest first. The first page is found by time, the rest by id.
pub async fn fetch_agg_trades(http: &reqwest::Client, ep: &Endpoints, symbol: &str, from_ms: i64, to_ms: i64) -> Result<Vec<AggTrade>> {
    let mut out = Vec::new();
    // Binance accepts at most an hour between startTime and endTime.
    let mut url = format!(
        "{}/api/v3/aggTrades?symbol={symbol}&startTime={from_ms}&endTime={}&limit={AGG_PAGE}",
        ep.rest,
        (to_ms - 1).min(from_ms + 3_599_999)
    );
    for _ in 0..AGG_MAX_PAGES {
        let res = http.get(&url).send().await.with_context(|| format!("GET {url}"))?;
        let status = res.status();
        if !status.is_success() {
            bail!("GET {url}: {status}: {}", res.text().await.unwrap_or_default());
        }
        let page: Vec<RawAggTrade> = res.json().await.context("decode aggTrades")?;
        let full = page.len() == AGG_PAGE;
        let Some(last_id) = page.last().map(|t| t.id) else { break };
        let mut done = !full;
        for r in &page {
            if r.time_ms >= to_ms {
                done = true;
                break;
            }
            out.push(agg_trade(r)?);
        }
        if done {
            break;
        }
        url = format!("{}/api/v3/aggTrades?symbol={symbol}&fromId={}&limit={AGG_PAGE}", ep.rest, last_id + 1);
    }
    Ok(out)
}

fn agg_trade(r: &RawAggTrade) -> Result<AggTrade> {
    let f = |s: &str| s.parse::<f64>().with_context(|| format!("bad number {s:?}"));
    Ok(AggTrade { trade: Trade { time_ms: r.time_ms, price: f(&r.price)?, qty: f(&r.qty)?, is_buy: !r.buyer_maker, id: r.last_id }, first_id: r.first_id })
}

/// Binance's clock, ms.
pub async fn server_time(http: &reqwest::Client, ep: &Endpoints) -> Result<f64> {
    #[derive(Deserialize)]
    struct Time {
        #[serde(rename = "serverTime")]
        server_time: i64,
    }
    let url = format!("{}/api/v3/time", ep.rest);
    let res = http.get(&url).send().await.with_context(|| format!("GET {url}"))?;
    if !res.status().is_success() {
        bail!("GET {url}: {}", res.status());
    }
    Ok(res.json::<Time>().await.context("decode time")?.server_time as f64)
}

/// Price tick of a spot symbol, from the PRICE_FILTER in exchangeInfo.
pub async fn fetch_tick_size(http: &reqwest::Client, ep: &Endpoints, symbol: &str) -> Result<f64> {
    let url = format!("{}/api/v3/exchangeInfo?symbol={symbol}", ep.rest);
    let res = http.get(&url).send().await.with_context(|| format!("GET {url}"))?;
    let status = res.status();
    if !status.is_success() {
        bail!("GET {url}: {status}");
    }
    tick_size(&res.json::<serde_json::Value>().await.context("decode exchangeInfo")?)
}

fn tick_size(info: &serde_json::Value) -> Result<f64> {
    let filters = info["symbols"][0]["filters"].as_array().context("no filters")?;
    let tick = filters.iter().find(|f| f["filterType"] == "PRICE_FILTER").and_then(|f| f["tickSize"].as_str()).context("no PRICE_FILTER")?;
    let tick: f64 = tick.parse().with_context(|| format!("bad tickSize {tick:?}"))?;
    if !(tick > 0.0) {
        bail!("tickSize {tick}");
    }
    Ok(tick)
}

#[derive(Deserialize)]
struct RawTrade<'a> {
    #[serde(rename = "s")]
    symbol: &'a str,
    #[serde(rename = "p")]
    price: &'a str,
    #[serde(rename = "q")]
    qty: &'a str,
    #[serde(rename = "T")]
    time_ms: i64,
    /// Buyer was the maker, so the taker sold.
    #[serde(rename = "m")]
    buyer_maker: bool,
    #[serde(rename = "t")]
    id: u64,
}

pub fn parse_trade(text: &str) -> Option<(&str, Trade)> {
    // Subscription acks ({"result":null,"id":1}) share the socket.
    if !text.starts_with("{\"e\":\"trade\"") {
        return None;
    }
    let r: RawTrade = serde_json::from_str(text).ok()?;
    Some((
        r.symbol,
        Trade { time_ms: r.time_ms, price: r.price.parse().ok()?, qty: r.qty.parse().ok()?, is_buy: !r.buyer_maker, id: r.id },
    ))
}

/// Keeps one websocket open with every requested symbol's trade stream,
/// reconnecting and resubscribing when it drops.
pub async fn run_ingest(hub: Arc<Hub>, ep: Endpoints, mut add: mpsc::UnboundedReceiver<String>) {
    let mut symbols: BTreeSet<String> = BTreeSet::new();
    let mut backoff = Duration::from_millis(250);
    let mut req_id: u64 = 0;
    loop {
        // Disabling Nagle keeps our pongs and subscribe requests from being held back.
        let (mut ws, _) = match tokio_tungstenite::connect_async_with_config(ep.ws.as_str(), None, true).await {
            Ok(ok) => ok,
            Err(e) => {
                tracing::warn!("connect {}: {e}; retry in {backoff:?}", ep.ws);
                // Still accept new symbols while disconnected.
                while let Ok(s) = add.try_recv() {
                    symbols.insert(s);
                }
                tokio::time::sleep(crate::hub::jittered(backoff)).await;
                backoff = (backoff * 2).min(Duration::from_secs(10));
                continue;
            }
        };
        tracing::info!("connected {}", ep.ws);
        backoff = Duration::from_millis(250);
        hub.stats.connected("binance");

        if !symbols.is_empty() {
            req_id += 1;
            if let Err(e) = ws.send(subscribe_msg(symbols.iter(), req_id)).await {
                tracing::warn!("resubscribe: {e}");
                continue;
            }
        }

        let mut ping = tokio::time::interval(crate::hub::PING_EVERY);
        ping.tick().await;
        let mut last_frame = Instant::now();
        loop {
            tokio::select! {
                biased;
                msg = ws.next() => match msg {
                    Some(Ok(Message::Text(text))) => {
                        let received = Instant::now();
                        last_frame = received;
                        if let Some((symbol, trade)) = parse_trade(text.as_str()) {
                            hub.on_trade(symbol, &trade, received);
                        }
                    }
                    Some(Ok(Message::Close(frame))) => {
                        tracing::warn!("server closed: {frame:?}");
                        break;
                    }
                    // Pings are answered by tungstenite; any frame proves the socket is alive.
                    Some(Ok(_)) => last_frame = Instant::now(),
                    Some(Err(e)) => {
                        tracing::warn!("read: {e}");
                        break;
                    }
                    None => break,
                },
                Some(symbol) = add.recv() => {
                    if symbols.insert(symbol.clone()) {
                        req_id += 1;
                        if let Err(e) = ws.send(subscribe_msg([&symbol].into_iter(), req_id)).await {
                            tracing::warn!("subscribe {symbol}: {e}");
                            break;
                        }
                        tracing::info!("subscribed {symbol}@trade");
                    }
                }
                _ = ping.tick() => {
                    // A half-open TCP connection never errors; only silence shows it.
                    if last_frame.elapsed() > crate::hub::STALE_AFTER {
                        tracing::warn!("no frame from {} for {:?}; reconnecting", ep.ws, last_frame.elapsed());
                        break;
                    }
                    if let Err(e) = ws.send(Message::Ping(Vec::new().into())).await {
                        tracing::warn!("ping: {e}");
                        break;
                    }
                }
            }
        }
    }
}

fn subscribe_msg<'a>(symbols: impl Iterator<Item = &'a String>, id: u64) -> Message {
    let params: Vec<String> = symbols.map(|s| format!("{}@trade", s.to_lowercase())).collect();
    Message::Text(serde_json::json!({ "method": "SUBSCRIBE", "params": params, "id": id }).to_string().into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_a_trade_frame() {
        let text = r#"{"e":"trade","E":1793372400123,"s":"BTCUSDT","t":12345,"p":"77174.01000000","q":"0.00150000","T":1793372400120,"m":true,"M":true}"#;
        let (sym, t) = parse_trade(text).unwrap();
        assert_eq!(sym, "BTCUSDT");
        assert_eq!((t.time_ms, t.price, t.qty, t.is_buy, t.id), (1793372400120, 77174.01, 0.0015, false, 12345));
    }

    #[test]
    fn parses_an_aggregate_trade_with_taker_side() {
        let raw: Vec<RawAggTrade> =
            serde_json::from_str(r#"[{"a":26129,"p":"0.01633102","q":"4.70443515","f":27781,"l":27781,"T":1498793709153,"m":true,"M":true}]"#).unwrap();
        let a = agg_trade(&raw[0]).unwrap();
        let t = a.trade;
        assert_eq!((raw[0].id, t.time_ms, t.price, t.qty, t.is_buy), (26129, 1498793709153, 0.01633102, 4.70443515, false));
        assert_eq!((a.first_id, t.id), (27781, 27781));
    }

    #[test]
    fn reads_the_tick_from_the_price_filter() {
        let info = serde_json::json!({"symbols": [{"symbol": "BTCUSDT", "filters": [
            {"filterType": "LOT_SIZE", "stepSize": "0.00001000"},
            {"filterType": "PRICE_FILTER", "minPrice": "0.01000000", "maxPrice": "1000000.00000000", "tickSize": "0.01000000"}
        ]}]});
        assert_eq!(tick_size(&info).unwrap(), 0.01);
        assert!(tick_size(&serde_json::json!({"symbols": []})).is_err());
    }

    #[test]
    fn ignores_subscription_acks() {
        assert!(parse_trade(r#"{"result":null,"id":1}"#).is_none());
    }

    #[test]
    fn history_windows_tile_the_cap_newest_first() {
        let min = 60_000;
        let end = 10_000 * min + 30_000;
        let w = kline_windows(end, min, 1000, 2500, 0);
        assert_eq!(w.len(), 3);
        assert_eq!(w[0], (9_001 * min, end));
        assert_eq!(w[1], (8_001 * min, 9_001 * min - 1));
        assert_eq!(w[2], (7_501 * min, 8_001 * min - 1), "last window holds only the 500 remaining bars");
    }

    #[test]
    fn history_windows_stop_at_the_floor() {
        let week = 604_800_000;
        let w = kline_windows(EARLIEST_MS + 3 * week, week, 1000, 5000, EARLIEST_MS);
        assert_eq!(w.len(), 1);
        assert_eq!(w[0].0, EARLIEST_MS);
    }

    #[test]
    fn kline_volume_splits_into_taker_buy_and_sell() {
        let k: RawKline = (
            1_793_368_800_000, "1".into(), "2".into(), "0.5".into(), "1.5".into(), "10".into(), 0, "12.5".into(), 5, "4".into(), "0".into(), "0".into(),
        );
        let c = parse_kline(&k).unwrap();
        assert_eq!((c.time, c.vbuy, c.vsell, c.pv, c.count), (1_793_368_800, 4.0, 6.0, 12.5, 5.0));
    }
}
