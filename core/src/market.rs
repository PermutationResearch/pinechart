//! Which venue a chart symbol belongs to. Binance spot pairs are bare
//! (`BTCUSDT`); Hyperliquid perpetuals carry a prefix and keep Hyperliquid's
//! case-sensitive coin name: `HYPERLIQUID:BTC`, `HYPERLIQUID:kPEPE`, and the
//! builder-deployed (HIP-3) stock perps as `HYPERLIQUID:xyz:NVDA`.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Venue {
    Binance,
    Hyperliquid,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Market {
    pub venue: Venue,
    /// The exchange's own name: `BTCUSDT`, `xyz:NVDA`.
    pub name: String,
    /// The hub and wire key: `BTCUSDT`, `HYPERLIQUID:xyz:NVDA`.
    pub key: String,
}

const HL_PREFIX: &str = "HYPERLIQUID:";

pub fn parse(raw: &str) -> Option<Market> {
    let raw = raw.trim();
    if raw.len() > HL_PREFIX.len() && raw[..HL_PREFIX.len()].eq_ignore_ascii_case(HL_PREFIX) {
        let rest = &raw[HL_PREFIX.len()..];
        let (dex, coin) = match rest.split_once(':') {
            Some((d, c)) => (Some(d.to_ascii_lowercase()), c),
            None => (None, rest),
        };
        if dex.as_deref().is_some_and(|d| d.is_empty() || d.len() > 10 || !d.bytes().all(|b| b.is_ascii_alphanumeric()))
            || coin.is_empty()
            || coin.len() > 20
            || !coin.bytes().all(|b| b.is_ascii_alphanumeric())
        {
            return None;
        }
        // Coins are uppercase except Hyperliquid's 1,000-token contracts (kPEPE).
        let coin = match coin.strip_prefix('k') {
            Some(rest) if rest.len() > 1 && rest.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit()) => coin.to_string(),
            _ => coin.to_ascii_uppercase(),
        };
        let name = match dex {
            Some(d) => format!("{d}:{coin}"),
            None => coin,
        };
        return Some(Market { venue: Venue::Hyperliquid, key: format!("{HL_PREFIX}{name}"), name });
    }
    let sym = raw.to_ascii_uppercase();
    (sym.len() >= 2 && sym.len() <= 20 && sym.bytes().all(|b| b.is_ascii_alphanumeric()))
        .then(|| Market { venue: Venue::Binance, name: sym.clone(), key: sym })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn binance_pairs_are_bare_and_uppercased() {
        assert_eq!(parse("btcusdt"), Some(Market { venue: Venue::Binance, name: "BTCUSDT".into(), key: "BTCUSDT".into() }));
        assert_eq!(parse("BTC-USDT"), None);
        assert_eq!(parse("X"), None);
    }

    #[test]
    fn hyperliquid_keeps_its_coin_names() {
        let m = parse("hyperliquid:XYZ:nvda").unwrap();
        assert_eq!((m.venue, m.name.as_str(), m.key.as_str()), (Venue::Hyperliquid, "xyz:NVDA", "HYPERLIQUID:xyz:NVDA"));
        assert_eq!(parse("HYPERLIQUID:btc").unwrap().name, "BTC");
        assert_eq!(parse("HYPERLIQUID:kPEPE").unwrap().name, "kPEPE", "1,000-token contract keeps its lowercase k");
        assert_eq!(parse("HYPERLIQUID:kas").unwrap().name, "KAS", "a coin that merely starts with k");
    }

    #[test]
    fn rejects_malformed_hyperliquid_symbols() {
        for bad in ["HYPERLIQUID:", "HYPERLIQUID::NVDA", "HYPERLIQUID:xyz:", "HYPERLIQUID:xyz:NV/DA", "HYPERLIQUID:a:b:c", "HYPERLIQUID:toolongdexname:NVDA"] {
            assert_eq!(parse(bad), None, "{bad}");
        }
    }
}
