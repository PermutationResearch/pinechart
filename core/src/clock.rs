//! This machine's clock against Binance's. Latency from an exchange timestamp
//! to "now" mixes two clocks, so a local clock that is off makes the number
//! wrong (it read negative on 2026-10-31 with this Mac ~100 ms behind). The
//! offset is sampled NTP-style: note the local time before and after asking
//! for the server time, and assume the server read its clock at the midpoint.
//! Of a few samples the one with the shortest round trip is kept, since its
//! midpoint is the least uncertain (error at most half the round trip).

use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::binance::{self, Endpoints};
use crate::hub::Hub;

/// Samples per round, spaced so they don't queue behind each other.
const SAMPLES: usize = 5;
const SPACING: Duration = Duration::from_millis(200);
const EVERY: Duration = Duration::from_secs(60);

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ClockSample {
    /// Server clock minus local clock, ms.
    pub offset_ms: f64,
    pub rtt_ms: f64,
}

/// One exchange: local time sent, server's time, local time received (all ms).
pub fn sample(t0_ms: f64, server_ms: f64, t1_ms: f64) -> ClockSample {
    ClockSample { offset_ms: server_ms - (t0_ms + t1_ms) / 2.0, rtt_ms: t1_ms - t0_ms }
}

/// The sample with the shortest round trip.
pub fn best(samples: &[ClockSample]) -> Option<ClockSample> {
    samples.iter().copied().filter(|s| s.rtt_ms >= 0.0).min_by(|a, b| a.rtt_ms.total_cmp(&b.rtt_ms))
}

pub fn local_ms() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs_f64() * 1000.0).unwrap_or(0.0)
}

/// Re-sample every minute; the first request of a round only warms the
/// connection (a fresh TLS handshake would dominate the round trip).
pub async fn run(hub: Arc<Hub>, ep: Endpoints) {
    loop {
        let _ = binance::server_time(hub.http(), &ep).await;
        let mut got = Vec::with_capacity(SAMPLES);
        for _ in 0..SAMPLES {
            let t0 = local_ms();
            if let Ok(server) = binance::server_time(hub.http(), &ep).await {
                got.push(sample(t0, server, local_ms()));
            }
            tokio::time::sleep(SPACING).await;
        }
        match best(&got) {
            Some(s) => hub.stats.set_clock(s, local_ms()),
            None => tracing::warn!("clock: no Binance server time this round"),
        }
        tokio::time::sleep(EVERY).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_server_reads_its_clock_at_the_midpoint() {
        // Local clock 100 ms behind: sent at 1000, server says 1170, back at 1140.
        assert_eq!(sample(1000.0, 1170.0, 1140.0), ClockSample { offset_ms: 100.0, rtt_ms: 140.0 });
    }

    #[test]
    fn the_shortest_round_trip_wins() {
        let s = [ClockSample { offset_ms: 130.0, rtt_ms: 400.0 }, ClockSample { offset_ms: 98.0, rtt_ms: 180.0 }, ClockSample { offset_ms: 90.0, rtt_ms: -5.0 }];
        assert_eq!(best(&s), Some(ClockSample { offset_ms: 98.0, rtt_ms: 180.0 }));
        assert_eq!(best(&[]), None);
    }
}
