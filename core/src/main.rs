mod binance;
mod candle;
mod clock;
mod footprint;
mod hub;
mod hyperliquid;
mod market;
mod proto;
mod server;
mod stats;
mod store;

use std::sync::Arc;

use anyhow::Context;
use axum::serve::ListenerExt;
use tokio::sync::mpsc;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "pinechart_core=info".into()))
        .init();

    let endpoints = binance::Endpoints::from_env();
    let hl_endpoints = hyperliquid::Endpoints::from_env();
    let (binance_tx, binance_rx) = mpsc::unbounded_channel();
    let (hl_tx, hl_rx) = mpsc::unbounded_channel();
    let ingest = hub::Ingest { binance: binance_tx, hyperliquid: hl_tx };
    // One-minute footprints on disk, so a restart keeps order-flow history (store.rs).
    let recorder = store::Store::from_env().map(|s| {
        let store = Arc::new(s);
        tracing::info!("footprint store: {}", store.root().display());
        let tx = store::spawn_writer(store.clone());
        hub::Recorder { store, tx }
    });
    let hub = Arc::new(hub::Hub::new(endpoints.clone(), hl_endpoints.clone(), ingest, recorder));
    hub.spawn_repairs();
    tokio::spawn(clock::run(hub.clone(), endpoints.clone()));
    tokio::spawn(binance::run_ingest(hub.clone(), endpoints, binance_rx));
    tokio::spawn(hyperliquid::run_ingest(hub.clone(), hl_endpoints, hl_rx));

    let addr = std::env::var("PINECHART_ADDR").unwrap_or_else(|_| "127.0.0.1:7171".into());
    let listener = tokio::net::TcpListener::bind(&addr).await.with_context(|| format!("bind {addr}"))?;
    // Small frames should leave immediately rather than wait to be batched.
    let listener = listener.tap_io(|tcp| {
        let _ = tcp.set_nodelay(true);
    });
    tracing::info!("pinechart-core listening on http://{addr}");
    axum::serve(listener, server::router(hub)).await?;
    Ok(())
}
