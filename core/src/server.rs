//! Browser-facing websocket and HTTP endpoints.
//!
//! Client -> core (text): {"op":"sub","id":1,"symbol":"BTCUSDT","interval":60}
//! (symbols as in [`crate::market`]: BTCUSDT, HYPERLIQUID:xyz:NVDA)
//! Core -> client (binary): frames from [`crate::proto`]; errors as text JSON.
//!
//! GET /proxy?url=… relays GETs to market-data hosts that send no CORS header,
//! for the browser's Pine data provider. Only hosts in PROXY_HOSTS are allowed.
//! Responses are cached per URL, so every worker and page reload shares one
//! upstream fetch, and a rate-limited or failing upstream gets the last good copy.

use std::sync::Arc;
use std::time::Duration;

use axum::extract::{Query, State};
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::http::{StatusCode, header};
use axum::response::IntoResponse;
use axum::routing::get;
use axum::{Json, Router};
use bytes::Bytes;
use serde::Deserialize;
use tokio::sync::broadcast::{self, error::TryRecvError};

use crate::candle::INTERVALS;
use crate::hub::Hub;
use crate::{market, proto};

pub fn router(hub: Arc<Hub>) -> Router {
    Router::new()
        .route("/ws", get(ws))
        .route("/stats", get(stats))
        .route("/proxy", get(proxy))
        .route("/health", get(|| async { "ok" }))
        .with_state(hub)
}

async fn stats(State(hub): State<Arc<Hub>>) -> impl IntoResponse {
    ([(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")], Json(hub.stats.report()))
}

/// Read-only public market-data APIs: no browser CORS support, or a strict rate limit.
const PROXY_HOSTS: &[&str] = &["futures.kraken.com", "api.coingecko.com"];
/// Stale copies older than this are dropped.
const PROXY_KEEP: Duration = Duration::from_secs(6 * 3600);

fn proxy_ttl(host: &str) -> Duration {
    match host {
        // Free tier rate-limits hard and only serves current caps.
        "api.coingecko.com" => Duration::from_secs(30 * 60),
        _ => Duration::from_secs(15),
    }
}

#[derive(Deserialize)]
struct ProxyQuery {
    url: String,
}

fn proxy_target(raw: &str) -> Result<reqwest::Url, String> {
    let url = reqwest::Url::parse(raw).map_err(|e| format!("bad url: {e}"))?;
    if url.scheme() != "https" {
        return Err("only https".into());
    }
    match url.host_str() {
        Some(h) if PROXY_HOSTS.contains(&h) && url.port().is_none() => Ok(url),
        other => Err(format!("host {other:?} is not allowed")),
    }
}

async fn proxy(State(hub): State<Arc<Hub>>, Query(q): Query<ProxyQuery>) -> impl IntoResponse {
    let cors = [(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")];
    let url = match proxy_target(&q.url) {
        Ok(u) => u,
        Err(e) => return (StatusCode::FORBIDDEN, cors, e).into_response(),
    };
    let key = url.to_string();
    let ttl = proxy_ttl(url.host_str().unwrap_or_default());
    let cached = hub.proxy_cache.lock().get(&key).cloned();
    let json = (header::CONTENT_TYPE, "application/json");
    if let Some((at, body)) = &cached
        && at.elapsed() < ttl
    {
        return (StatusCode::OK, cors, [json, (header::HeaderName::from_static("x-pinechart-cache"), "hit")], body.clone()).into_response();
    }
    let fetched = match hub.http().get(url).send().await {
        Ok(res) => {
            let status = StatusCode::from_u16(res.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            res.bytes().await.map(|b| (status, b)).map_err(|e| e.to_string())
        }
        Err(e) => Err(e.to_string()),
    };
    match fetched {
        Ok((StatusCode::OK, body)) => {
            let mut cache = hub.proxy_cache.lock();
            cache.retain(|_, (at, _)| at.elapsed() < PROXY_KEEP);
            cache.insert(key, (std::time::Instant::now(), body.clone()));
            (StatusCode::OK, cors, [json, (header::HeaderName::from_static("x-pinechart-cache"), "miss")], body).into_response()
        }
        // Upstream refused (e.g. HTTP 429) or failed: the last good copy beats no data.
        _ if cached.is_some() => {
            let (_, body) = cached.expect("checked");
            (StatusCode::OK, cors, [json, (header::HeaderName::from_static("x-pinechart-cache"), "stale")], body).into_response()
        }
        Ok((status, body)) => (status, cors, [json], body).into_response(),
        Err(e) => (StatusCode::BAD_GATEWAY, cors, [json], e).into_response(),
    }
}

async fn ws(State(hub): State<Arc<Hub>>, up: WebSocketUpgrade) -> impl IntoResponse {
    up.on_upgrade(move |socket| session(hub, socket))
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase")]
enum ClientMsg {
    Sub { id: u16, symbol: String, interval: i64 },
}

struct Sub {
    id: u16,
    symbol: String,
    interval: i64,
    rx: broadcast::Receiver<Bytes>,
}

async fn session(hub: Arc<Hub>, mut socket: WebSocket) {
    let mut sub: Option<Sub> = None;
    let mut batch: Vec<Bytes> = Vec::with_capacity(64);
    loop {
        tokio::select! {
            msg = socket.recv() => {
                let Some(Ok(msg)) = msg else { return };
                let Message::Text(text) = msg else { continue };
                match serde_json::from_str::<ClientMsg>(text.as_str()) {
                    Ok(ClientMsg::Sub { id, symbol, interval }) => {
                        let Some(m) = market::parse(&symbol).filter(|_| INTERVALS.contains(&interval)) else {
                            if send_error(&mut socket, id, "unsupported symbol or interval").await.is_err() { return }
                            continue;
                        };
                        let symbol = m.key.clone();
                        sub = None;
                        match hub.subscribe(&m, interval).await {
                            Ok((bars, fp, rx)) => {
                                if socket.send(Message::Binary(proto::snapshot(&bars, interval, id))).await.is_err() { return }
                                if socket.send(Message::Binary(proto::with_sub_id(&fp, id))).await.is_err() { return }
                                sub = Some(Sub { id, symbol, interval, rx });
                            }
                            Err(e) => {
                                tracing::warn!("subscribe {symbol} {interval}s: {e:#}");
                                if send_error(&mut socket, id, &format!("{e:#}")).await.is_err() { return }
                            }
                        }
                    }
                    Err(e) => if send_error(&mut socket, 0, &e.to_string()).await.is_err() { return },
                }
            }
            first = recv(&mut sub) => {
                let Some(s) = sub.as_mut() else { continue };
                match first {
                    Ok(frame) => {
                        // Drain whatever else is queued and drop updates a newer
                        // queued frame supersedes: under load the browser gets
                        // fewer, fresher frames instead of a growing backlog.
                        batch.clear();
                        push_coalesced(&mut batch, frame);
                        let mut lagged = false;
                        loop {
                            match s.rx.try_recv() {
                                Ok(f) => push_coalesced(&mut batch, f),
                                Err(TryRecvError::Lagged(_)) => { lagged = true; break }
                                Err(_) => break,
                            }
                        }
                        if lagged {
                            batch.clear();
                            if resync(&hub, &mut socket, s).await.is_err() { return }
                        }
                        for f in batch.drain(..) {
                            if socket.send(Message::Binary(proto::with_sub_id(&f, s.id))).await.is_err() { return }
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(n)) => {
                        tracing::warn!("{} {}s subscriber lagged {n} frames; resyncing", s.symbol, s.interval);
                        if resync(&hub, &mut socket, s).await.is_err() { return }
                    }
                    Err(broadcast::error::RecvError::Closed) => sub = None,
                }
            }
        }
    }
}

async fn recv(sub: &mut Option<Sub>) -> Result<Bytes, broadcast::error::RecvError> {
    match sub {
        Some(s) => s.rx.recv().await,
        None => std::future::pending().await,
    }
}

/// Fresh bars and footprint for a subscriber that fell behind.
async fn resync(hub: &Hub, socket: &mut WebSocket, s: &Sub) -> Result<(), axum::Error> {
    crate::stats::Health::add(&hub.stats.health.resyncs, 1);
    let Some((bars, fp)) = hub.snapshot(&s.symbol, s.interval) else { return Ok(()) };
    socket.send(Message::Binary(proto::snapshot(&bars, s.interval, s.id))).await?;
    socket.send(Message::Binary(proto::with_sub_id(&fp, s.id))).await
}

/// Queue a frame, dropping the queued frame it makes obsolete: the previous
/// open-bar update (unless a close came between), or the previous totals of
/// the same footprint level. Closes and snapshots always go out.
fn push_coalesced(batch: &mut Vec<Bytes>, frame: Bytes) {
    if proto::is_open_candle(&frame) {
        if let Some(i) = batch.iter().rposition(|f| proto::kind(f) == proto::KIND_CANDLE)
            && proto::is_open_candle(&batch[i])
        {
            batch.remove(i);
        }
    } else if let Some(key) = proto::fp_level_key(&frame)
        && let Some(i) = batch.iter().position(|f| proto::fp_level_key(f) == Some(key))
    {
        batch.remove(i);
    }
    batch.push(frame);
}

async fn send_error(socket: &mut WebSocket, id: u16, error: &str) -> Result<(), axum::Error> {
    socket.send(Message::Text(serde_json::json!({ "id": id, "error": error }).to_string().into())).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::candle::Candle;
    use crate::footprint::LevelUpdate;

    fn frame(close: f64, closed: bool) -> Bytes {
        proto::candle(&Candle { close, ..Default::default() }, closed, 60, 0, 0)
    }

    fn level(idx: i32, buy: f64) -> Bytes {
        proto::fp_level(&LevelUpdate { time: 60, idx, buy, sell: 0.0 }, 60)
    }

    #[test]
    fn proxy_allows_only_listed_https_hosts() {
        assert!(proxy_target("https://futures.kraken.com/api/charts/v1/analytics/PF_XBTUSD/open-interest?interval=3600").is_ok());
        assert!(proxy_target("http://futures.kraken.com/x").is_err(), "plain http");
        assert!(proxy_target("https://futures.kraken.com:8443/x").is_err(), "explicit port");
        assert!(proxy_target("https://futures.kraken.com.evil.example/x").is_err(), "suffix trick");
        assert!(proxy_target("https://127.0.0.1/x").is_err(), "loopback");
        assert!(proxy_target("file:///etc/passwd").is_err());
    }

    #[test]
    fn coalescing_keeps_closes_and_the_newest_open_update() {
        let mut batch = Vec::new();
        for f in [frame(1.0, false), frame(2.0, false), frame(3.0, true), frame(4.0, false), frame(5.0, false)] {
            push_coalesced(&mut batch, f);
        }
        let got: Vec<(bool, f64)> = batch.iter().map(|f| (!proto::is_open_candle(f), f64::from_le_bytes(f[40..48].try_into().unwrap()))).collect();
        assert_eq!(got, [(false, 2.0), (true, 3.0), (false, 5.0)]);
    }

    #[test]
    fn coalescing_keeps_every_footprint_level_at_its_newest_totals() {
        let mut batch = Vec::new();
        for f in [frame(1.0, false), level(7, 1.0), frame(2.0, false), level(8, 1.0), level(7, 3.0)] {
            push_coalesced(&mut batch, f);
        }
        let got: Vec<(u8, f64)> = batch.iter().map(|f| (proto::kind(f), f64::from_le_bytes(f[if proto::kind(f) == 1 { 40..48 } else { 24..32 }].try_into().unwrap()))).collect();
        assert_eq!(got, [(1, 2.0), (3, 1.0), (3, 3.0)], "candle 1.0 and level 7 at 1.0 dropped; level 8 at 1.0 kept");
    }
}
