# Pinechart

A browser-based crypto chart with a Rust market-data core. It streams market updates into candlestick charts and runs Pine Script indicators in workers via [PineTS](https://github.com/LuxAlgo/PineTS). The chart includes watchlists, multiple chart panes and order-flow views for delta, footprint, volume profile and anchored VWAP.

## Run locally

With Node.js and Rust installed, run `npm ci`. Start the market-data core with `npm run core` in one terminal and the browser interface with `npm run dev` in another. Open the address Vite prints, typically http://localhost:5173.

Choose a Binance spot pair such as BTCUSDT and an interval. Use the indicator editor or load a local `.pine` file. Market data requires access to the configured exchange endpoints. Market Desk views need a separate compatible service.

## Checks

Run `npm test` for the browser-side logic, `npm run build` for the web build and `npm run test:core` for the Rust core. The optional latency probe uses the running local core and a live exchange feed.

## Source and dependencies

This is a standalone source snapshot of the chart and market-data core. PineTS and Lightweight Charts retain their upstream licenses. See the dependencies for their license terms. Third-party indicator adaptations, private research notes and runtime data are outside this snapshot.
