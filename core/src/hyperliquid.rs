//! Hyperliquid perpetuals, crypto and HIP-3 stock perps alike: `candleSnapshot`
//! for history, the `trades` websocket channel for live data. As with Binance,
//! candles are built here from trades so every interval sees the same prints.

use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;

use crate::candle::{Candle, HISTORY_CAP, Trade, WEEK, aggregate};
use crate::hub::Hub;

/// Hyperliquid closes a connection that has been silent for 60 s; quiet stock
/// perps (weekends) can go longer than that without a trade.
const PING_EVERY: Duration = Duration::from_secs(30);

/// Waits before retrying a rate-limited (429) history request. The limit is a
/// per-IP weight budget per minute, shared with the browser's own Hyperliquid
/// polling and anything else on this machine, so it frees up within seconds.
#[cfg(not(test))]
const RETRY_WAITS: [Duration; 3] = [Duration::from_secs(2), Duration::from_secs(4), Duration::from_secs(8)];
#[cfg(test)]
const RETRY_WAITS: [Duration; 3] = [Duration::ZERO; 3];

#[derive(Clone, Debug)]
pub struct Endpoints {
    pub info: String,
    pub ws: String,
}

impl Endpoints {
    pub fn from_env() -> Self {
        Self {
            info: std::env::var("PINECHART_HL_INFO").unwrap_or_else(|_| "https://api.hyperliquid.xyz/info".into()),
            ws: std::env::var("PINECHART_HL_WS").unwrap_or_else(|_| "wss://api.hyperliquid.xyz/ws".into()),
        }
    }
}

/// Hyperliquid's candle interval for a chart interval, and whether the bars
/// must be rolled up. Its weekly candles open on Thursday (epoch-aligned),
/// the chart's on Monday, so weeks are built from daily candles.
fn source_interval(secs: i64) -> Option<(&'static str, i64)> {
    Some(match secs {
        60 => ("1m", 60),
        300 => ("5m", 300),
        900 => ("15m", 900),
        3_600 => ("1h", 3_600),
        14_400 => ("4h", 14_400),
        86_400 | WEEK => ("1d", 86_400),
        _ => return None,
    })
}

#[derive(Deserialize)]
struct RawCandle {
    t: i64,
    o: String,
    h: String,
    l: String,
    c: String,
    v: String,
    /// Number of trades.
    #[serde(default)]
    n: u64,
}

/// Most recent bars for `interval`, oldest first. Hyperliquid serves the newest
/// 5,000 candles of each interval and nothing under one minute.
pub async fn fetch_history(http: &reqwest::Client, ep: &Endpoints, coin: &str, interval: i64) -> Result<Vec<Candle>> {
    let Some((name, source_secs)) = source_interval(interval) else {
        bail!("Hyperliquid has no candles under 1 minute");
    };
    let end = crate::hub::now_ms();
    let start = end - source_secs * 1000 * HISTORY_CAP as i64;
    let body = serde_json::json!({ "type": "candleSnapshot", "req": { "coin": coin, "interval": name, "startTime": start, "endTime": end } });
    let mut waits = RETRY_WAITS.iter();
    let res = loop {
        let res = http.post(&ep.info).json(&body).send().await.with_context(|| format!("candleSnapshot {coin}"))?;
        match waits.next() {
            Some(wait) if res.status() == reqwest::StatusCode::TOO_MANY_REQUESTS => tokio::time::sleep(*wait).await,
            _ => break res,
        }
    };
    let status = res.status();
    if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
        bail!("Hyperliquid is rate-limiting history requests from this machine (429); try the timeframe again in a minute");
    }
    if !status.is_success() {
        bail!("candleSnapshot {coin}: {status}: {}", res.text().await.unwrap_or_default());
    }
    let raw: Option<Vec<RawCandle>> = res.json().await.context("decode candles")?;
    let Some(raw) = raw else { bail!("Hyperliquid has no perpetual {coin}") };
    let bars = raw.iter().map(parse_candle).collect::<Result<Vec<_>>>()?;
    Ok(if source_secs == interval { bars } else { aggregate(&bars, interval) })
}

/// Candles carry total volume only, so history splits it evenly (zero delta)
/// and estimates traded value from the typical price (high + low + close) / 3;
/// live bars get the real taker side and value from trades.
fn parse_candle(k: &RawCandle) -> Result<Candle> {
    let f = |s: &str| s.parse::<f64>().with_context(|| format!("bad number {s:?}"));
    let v = f(&k.v)?;
    let (high, low, close) = (f(&k.h)?, f(&k.l)?, f(&k.c)?);
    Ok(Candle { time: k.t / 1000, open: f(&k.o)?, high, low, close, vbuy: v / 2.0, vsell: v / 2.0, pv: (high + low + close) / 3.0 * v, count: k.n as f64 })
}

#[derive(Deserialize)]
struct RawTrade<'a> {
    coin: &'a str,
    /// Taker side: "B" bought at the ask, "A" sold at the bid.
    side: &'a str,
    px: &'a str,
    sz: &'a str,
    time: i64,
    tid: u64,
}

#[derive(Deserialize)]
struct TradesMsg<'a> {
    channel: &'a str,
    #[serde(borrow)]
    data: Vec<RawTrade<'a>>,
}

/// Trades in one websocket message (Hyperliquid batches them), with their coin.
pub fn parse_trades(text: &str) -> Vec<(&str, Trade)> {
    // Subscription acks and pongs share the socket; only the trades channel matters.
    if !text.starts_with("{\"channel\":\"trades\"") {
        return Vec::new();
    }
    let Ok(msg) = serde_json::from_str::<TradesMsg>(text) else { return Vec::new() };
    if msg.channel != "trades" {
        return Vec::new();
    }
    msg.data
        .iter()
        .filter_map(|t| Some((t.coin, Trade { time_ms: t.time, price: t.px.parse().ok()?, qty: t.sz.parse().ok()?, is_buy: t.side == "B", id: t.tid })))
        .collect()
}

fn subscribe_msg(coin: &str) -> Message {
    Message::Text(serde_json::json!({ "method": "subscribe", "subscription": { "type": "trades", "coin": coin } }).to_string().into())
}

/// One websocket with every requested coin's trades; reconnects and
/// resubscribes when it drops. `add` carries (coin, hub key) pairs.
pub async fn run_ingest(hub: Arc<Hub>, ep: Endpoints, mut add: mpsc::UnboundedReceiver<(String, String)>) {
    let mut coins: BTreeSet<(String, String)> = BTreeSet::new();
    let mut backoff = Duration::from_millis(250);
    loop {
        let (mut ws, _) = match tokio_tungstenite::connect_async_with_config(ep.ws.as_str(), None, true).await {
            Ok(ok) => ok,
            Err(e) => {
                tracing::warn!("connect {}: {e}; retry in {backoff:?}", ep.ws);
                while let Ok(c) = add.try_recv() {
                    coins.insert(c);
                }
                tokio::time::sleep(crate::hub::jittered(backoff)).await;
                backoff = (backoff * 2).min(Duration::from_secs(10));
                continue;
            }
        };
        tracing::info!("connected {}", ep.ws);
        backoff = Duration::from_millis(250);
        hub.stats.connected("hyperliquid");
        let mut ok = true;
        for (coin, _) in &coins {
            if let Err(e) = ws.send(subscribe_msg(coin)).await {
                tracing::warn!("resubscribe {coin}: {e}");
                ok = false;
                break;
            }
        }
        if !ok {
            continue;
        }
        let mut ping = tokio::time::interval(PING_EVERY);
        ping.tick().await;
        let mut last_frame = Instant::now();

        loop {
            tokio::select! {
                biased;
                msg = ws.next() => match msg {
                    Some(Ok(Message::Text(text))) => {
                        let received = Instant::now();
                        last_frame = received;
                        for (coin, trade) in parse_trades(text.as_str()) {
                            if let Some((_, key)) = coins.iter().find(|(c, _)| c == coin) {
                                hub.on_trade(key, &trade, received);
                            }
                        }
                    }
                    Some(Ok(Message::Close(frame))) => {
                        tracing::warn!("Hyperliquid closed: {frame:?}");
                        break;
                    }
                    Some(Ok(_)) => last_frame = Instant::now(),
                    Some(Err(e)) => {
                        tracing::warn!("Hyperliquid read: {e}");
                        break;
                    }
                    None => break,
                },
                Some(pair) = add.recv() => {
                    if coins.insert(pair.clone()) {
                        if let Err(e) = ws.send(subscribe_msg(&pair.0)).await {
                            tracing::warn!("subscribe {}: {e}", pair.0);
                            break;
                        }
                        tracing::info!("subscribed Hyperliquid trades {}", pair.0);
                    }
                }
                _ = ping.tick() => {
                    // Our pings get a pong, so silence means a dead socket.
                    if last_frame.elapsed() > crate::hub::STALE_AFTER {
                        tracing::warn!("no frame from Hyperliquid for {:?}; reconnecting", last_frame.elapsed());
                        break;
                    }
                    if let Err(e) = ws.send(Message::Text(r#"{"method":"ping"}"#.into())).await {
                        tracing::warn!("Hyperliquid ping: {e}");
                        break;
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_a_batch_of_trades_with_taker_side() {
        let text = r#"{"channel":"trades","data":[{"coin":"xyz:NVDA","side":"B","px":"204.6","sz":"7.114","time":1793397491267,"hash":"0xdb","tid":1,"users":["0xa","0xb"]},{"coin":"xyz:NVDA","side":"A","px":"204.5","sz":"1","time":1793397491300,"hash":"0xdc","tid":2,"users":["0xa","0xb"]}]}"#;
        let trades = parse_trades(text);
        assert_eq!(trades.len(), 2);
        assert_eq!(trades[0].0, "xyz:NVDA");
        assert_eq!((trades[0].1.time_ms, trades[0].1.price, trades[0].1.qty, trades[0].1.is_buy), (1793397491267, 204.6, 7.114, true));
        assert!(!trades[1].1.is_buy, "A = taker sold");
    }

    #[test]
    fn ignores_acks_and_pongs() {
        assert!(parse_trades(r#"{"channel":"subscriptionResponse","data":{"method":"subscribe"}}"#).is_empty());
        assert!(parse_trades(r#"{"channel":"pong"}"#).is_empty());
    }

    #[test]
    fn weekly_bars_come_from_daily_candles_aligned_to_monday() {
        assert_eq!(source_interval(WEEK), Some(("1d", 86_400)));
        assert_eq!(source_interval(30), None, "no sub-minute candles");
        // Thu 2026-10-22 .. Wed 2026-10-28, one daily candle each: two chart weeks (Mon 10-19 and Mon 10-26).
        let thu = 1_792_627_200;
        let days: Vec<Candle> = (0..7).map(|i| Candle { time: thu + i * 86_400, open: i as f64, high: i as f64, low: i as f64, close: i as f64, vbuy: 1.0, vsell: 1.0, pv: 0.0, count: 0.0 }).collect();
        let weeks = aggregate(&days, WEEK);
        assert_eq!(weeks.len(), 2);
        assert_eq!(weeks[1].time, thu + 4 * 86_400, "Monday 10-26");
        assert_eq!((weeks[1].open, weeks[1].close), (4.0, 6.0));
    }

    /// A local stand-in for the info endpoint: answers 429 `limited` times, then an empty candle list.
    async fn info_server(limited: usize) -> (Endpoints, Arc<std::sync::atomic::AtomicUsize>) {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/info", listener.local_addr().unwrap());
        let hits = Arc::new(AtomicUsize::new(0));
        let seen = hits.clone();
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = [0u8; 4096];
                let _ = sock.read(&mut buf).await;
                let n = seen.fetch_add(1, Ordering::SeqCst);
                let reply = if n < limited {
                    "HTTP/1.1 429 Too Many Requests\r\ncontent-length: 4\r\nconnection: close\r\n\r\nnull"
                } else {
                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 2\r\nconnection: close\r\n\r\n[]"
                };
                let _ = sock.write_all(reply.as_bytes()).await;
            }
        });
        (Endpoints { info: url, ws: String::new() }, hits)
    }

    #[tokio::test]
    async fn history_retries_through_rate_limiting() {
        let (ep, hits) = info_server(2).await;
        let bars = fetch_history(&reqwest::Client::new(), &ep, "kPEPE", 900).await.unwrap();
        assert!(bars.is_empty());
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 3, "two 429s, then the answer");
    }

    #[tokio::test]
    async fn history_gives_up_after_the_retries_with_a_plain_message() {
        let (ep, hits) = info_server(usize::MAX).await;
        let err = fetch_history(&reqwest::Client::new(), &ep, "kPEPE", 900).await.unwrap_err().to_string();
        assert!(err.contains("rate-limiting"), "{err}");
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), RETRY_WAITS.len() + 1);
    }

    #[test]
    fn history_volume_is_split_evenly() {
        let c = parse_candle(&RawCandle { t: 1_793_397_540_000, o: "1".into(), h: "2".into(), l: "0.5".into(), c: "1.5".into(), v: "10".into(), n: 4 }).unwrap();
        assert_eq!((c.time, c.vbuy, c.vsell, c.close, c.pv, c.count), (1_793_397_540, 5.0, 5.0, 1.5, 4.0 / 3.0 * 10.0, 4.0));
    }
}
