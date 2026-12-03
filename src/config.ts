// Where the Rust core listens. The browser connects directly (no dev-server hop).
export const CORE_URL: string = import.meta.env?.VITE_CORE_URL ?? "ws://127.0.0.1:7171/ws";
export const CORE_HTTP = CORE_URL.replace(/^ws/, "http").replace(/\/ws$/, "");
// Market Desk (the Robinhood Trenches app, ~/hyper-stigmergic-morphogenesisII/web/market-desk).
export const TRENCHES_URL: string = import.meta.env?.VITE_TRENCHES_URL ?? "http://127.0.0.1:8123";
