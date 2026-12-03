//! Footprint store: closed one-minute footprint bars on disk, so a restart of
//! the core keeps order-flow history. Every larger timeframe is rebuilt from
//! the minutes (footprints add up on a shared price grid); second-level bars
//! stay in memory only.
//!
//! Layout: `<root>/<symbol>/<YYYY-MM-DD>.fp`, one append-only file per symbol
//! per UTC day. A file starts with a 32-byte header (magic, grid tick, ticks per
//! level, aligned flag), then records of
//! `time u32 | base level i32 | n u16 | n x (offset u16, buy f32, sell f32)`,
//! about 10 bytes a level (BTC averages ~5 levels a minute: ~90 KB a day).
//! A minute written again (a late trade, a repaired gap) appends a new record;
//! the reader keeps the last one.
//!
//! Limits: files older than RETENTION_DAYS go, then the oldest days until the
//! store is under CAP_BYTES; nothing is written while the disk has less than
//! MIN_FREE_BYTES free.

use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use tokio::sync::mpsc;

use crate::footprint::{FpBar, Grid, regrid};

pub const RETENTION_DAYS: i64 = 90;
pub const CAP_BYTES: u64 = 500 * 1024 * 1024;
pub const MIN_FREE_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const MAGIC: &[u8; 8] = b"PCFP\x01\0\0\0";
const HEADER_LEN: usize = 32;
const RETENTION_EVERY: Duration = Duration::from_secs(6 * 3600);

/// Closed minutes to append for one symbol.
pub struct WriteJob {
    pub key: String,
    pub grid: Grid,
    pub bars: Vec<FpBar>,
}

/// A directory name for a symbol key (HYPERLIQUID:xyz:NVDA -> HYPERLIQUID__xyz__NVDA).
pub fn dir_name(key: &str) -> String {
    let mut out = String::with_capacity(key.len() + 8);
    for c in key.chars() {
        match c {
            ':' => out.push_str("__"),
            c if c.is_ascii_alphanumeric() => out.push(c),
            _ => out.push('_'),
        }
    }
    out
}

/// Days since 1970-01-01 to (year, month, day), UTC (Howard Hinnant's civil_from_days).
pub fn civil(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (yoe + era * 400 + i64::from(m <= 2), m, d)
}

pub fn day_file(time_secs: i64) -> String {
    let (y, m, d) = civil(time_secs.div_euclid(86_400));
    format!("{y:04}-{m:02}-{d:02}.fp")
}

/// Day index of a `YYYY-MM-DD.fp` name.
fn day_of_name(name: &str) -> Option<i64> {
    let stem = name.strip_suffix(".fp")?;
    let mut it = stem.split('-').map(|p| p.parse::<i64>().ok());
    let (y, m, d) = (it.next()??, it.next()??, it.next()??);
    // days_from_civil, the inverse of `civil`.
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Some(era * 146_097 + doe - 719_468)
}

pub fn header(grid: Grid) -> [u8; HEADER_LEN] {
    let mut h = [0u8; HEADER_LEN];
    h[..8].copy_from_slice(MAGIC);
    h[8..16].copy_from_slice(&grid.tick.to_le_bytes());
    h[16..24].copy_from_slice(&grid.k.to_le_bytes());
    h[24] = grid.is_aligned() as u8;
    h
}

pub fn encode_bar(out: &mut Vec<u8>, bar: &FpBar) {
    let base = bar.levels.iter().map(|l| l.0).min().unwrap_or(0);
    // A bar spanning more than 65,535 levels is cut there (never seen: BTC uses ~5-50).
    let levels: Vec<_> = bar.levels.iter().filter(|l| l.0 - base <= u16::MAX as i32).collect();
    out.extend_from_slice(&(bar.time as u32).to_le_bytes());
    out.extend_from_slice(&base.to_le_bytes());
    out.extend_from_slice(&(levels.len() as u16).to_le_bytes());
    for &&(idx, buy, sell) in &levels {
        out.extend_from_slice(&((idx - base) as u16).to_le_bytes());
        out.extend_from_slice(&(buy as f32).to_le_bytes());
        out.extend_from_slice(&(sell as f32).to_le_bytes());
    }
}

/// A file's grid and its bars, oldest first, the last record of each minute
/// winning. A truncated last record (a crash mid-write) is ignored.
pub fn decode_file(bytes: &[u8]) -> Result<(Grid, Vec<FpBar>)> {
    if bytes.len() < HEADER_LEN || &bytes[..8] != MAGIC {
        bail!("not a footprint file");
    }
    let f64_at = |o: usize| f64::from_le_bytes(bytes[o..o + 8].try_into().unwrap());
    let grid = Grid::from_parts(f64_at(8), i64::from_le_bytes(bytes[16..24].try_into().unwrap()), bytes[24] == 1);
    let mut bars = BTreeMap::new();
    let mut o = HEADER_LEN;
    while o + 10 <= bytes.len() {
        let time = u32::from_le_bytes(bytes[o..o + 4].try_into().unwrap()) as i64;
        let base = i32::from_le_bytes(bytes[o + 4..o + 8].try_into().unwrap());
        let n = u16::from_le_bytes(bytes[o + 8..o + 10].try_into().unwrap()) as usize;
        let end = o + 10 + n * 10;
        if end > bytes.len() {
            break;
        }
        let levels = (0..n)
            .map(|i| {
                let p = o + 10 + i * 10;
                let off = u16::from_le_bytes(bytes[p..p + 2].try_into().unwrap()) as i32;
                let buy = f32::from_le_bytes(bytes[p + 2..p + 6].try_into().unwrap()) as f64;
                let sell = f32::from_le_bytes(bytes[p + 6..p + 10].try_into().unwrap()) as f64;
                (base + off, buy, sell)
            })
            .collect();
        bars.insert(time, FpBar { time, levels });
        o = end;
    }
    Ok((grid, bars.into_values().collect()))
}

/// Which day files to delete: older than the retention window, then the oldest
/// days (across symbols) until the total is under the cap.
pub fn plan_deletions(mut files: Vec<(PathBuf, i64, u64)>, today: i64, retention_days: i64, cap: u64) -> Vec<PathBuf> {
    files.sort_by_key(|f| f.1);
    let mut gone = Vec::new();
    let mut kept: Vec<(PathBuf, i64, u64)> = Vec::new();
    for f in files {
        if f.1 < today - retention_days {
            gone.push(f.0);
        } else {
            kept.push(f);
        }
    }
    let mut total: u64 = kept.iter().map(|f| f.2).sum();
    for f in kept {
        if total <= cap {
            break;
        }
        total -= f.2;
        gone.push(f.0);
    }
    gone
}

pub struct Store {
    root: PathBuf,
}

impl Store {
    /// `PINECHART_DATA` (default `~/.pinechart/footprints`); `PINECHART_STORE=off` disables.
    pub fn from_env() -> Option<Self> {
        if std::env::var("PINECHART_STORE").is_ok_and(|v| v == "off") {
            return None;
        }
        let root = std::env::var_os("PINECHART_DATA")
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".pinechart").join("footprints")))?;
        Some(Self::at(root))
    }

    pub fn at(root: PathBuf) -> Self {
        Self { root }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Minutes with `from <= time < to` for a symbol, moved onto `grid`.
    pub fn load(&self, key: &str, grid: Grid, from: i64, to: i64) -> Vec<FpBar> {
        let dir = self.root.join(dir_name(key));
        let Ok(entries) = fs::read_dir(&dir) else { return Vec::new() };
        let (first_day, last_day) = (from.div_euclid(86_400), (to - 1).div_euclid(86_400));
        let mut days: Vec<(i64, PathBuf)> = entries
            .flatten()
            .filter_map(|e| Some((day_of_name(e.file_name().to_str()?)?, e.path())))
            .filter(|(d, _)| *d >= first_day && *d <= last_day)
            .collect();
        days.sort();
        let mut out = Vec::new();
        for (_, path) in days {
            let Ok(bytes) = fs::read(&path) else { continue };
            let Ok((file_grid, bars)) = decode_file(&bytes) else {
                tracing::warn!("skipping unreadable footprint file {}", path.display());
                continue;
            };
            out.extend(bars.iter().filter(|b| b.time >= from && b.time < to).map(|b| regrid(b, file_grid, grid)));
        }
        out
    }

    /// Append minutes, each to its day's file (created with this grid; an
    /// existing file keeps its own grid and the bars are moved onto it).
    pub fn append(&self, job: &WriteJob) -> Result<()> {
        let dir = self.root.join(dir_name(&job.key));
        fs::create_dir_all(&dir).with_context(|| format!("create {}", dir.display()))?;
        let mut by_day: BTreeMap<String, Vec<&FpBar>> = BTreeMap::new();
        for b in &job.bars {
            by_day.entry(day_file(b.time)).or_default().push(b);
        }
        for (name, bars) in by_day {
            let path = dir.join(name);
            let file_grid = match fs::read(&path) {
                Ok(bytes) if bytes.len() >= HEADER_LEN => decode_file(&bytes[..HEADER_LEN]).map(|(g, _)| g).unwrap_or(job.grid),
                _ => job.grid,
            };
            let mut buf = Vec::new();
            if !path.exists() {
                buf.extend_from_slice(&header(job.grid));
            }
            for b in bars {
                encode_bar(&mut buf, &regrid(b, job.grid, file_grid));
            }
            fs::OpenOptions::new().create(true).append(true).open(&path).and_then(|mut f| f.write_all(&buf)).with_context(|| format!("append {}", path.display()))?;
        }
        Ok(())
    }

    /// Delete what the limits say to; returns the number of files removed.
    pub fn enforce_limits(&self, now_secs: i64) -> usize {
        let mut files = Vec::new();
        for sym in fs::read_dir(&self.root).into_iter().flatten().flatten() {
            for f in fs::read_dir(sym.path()).into_iter().flatten().flatten() {
                let (Some(day), Ok(meta)) = (f.file_name().to_str().and_then(day_of_name), f.metadata()) else { continue };
                files.push((f.path(), day, meta.len()));
            }
        }
        let gone = plan_deletions(files, now_secs.div_euclid(86_400), RETENTION_DAYS, CAP_BYTES);
        for p in &gone {
            let _ = fs::remove_file(p);
        }
        gone.len()
    }

    /// Free bytes on the store's disk, or None when it can't be read. Before
    /// the first write the store's folders may not exist yet, so the nearest
    /// existing ancestor is asked.
    pub fn free_bytes(&self) -> Option<u64> {
        let probe = self.root.ancestors().find(|p| p.exists())?;
        let c = std::ffi::CString::new(probe.to_str()?).ok()?;
        let mut s: libc::statvfs = unsafe { std::mem::zeroed() };
        // SAFETY: a valid C string and a zeroed out-struct, as statvfs expects.
        (unsafe { libc::statvfs(c.as_ptr(), &mut s) } == 0).then(|| s.f_bavail as u64 * s.f_frsize as u64)
    }
}

/// Write jobs in the background (disk work stays off the trade path), keep
/// to the limits, and pause while the disk is short of space.
pub fn spawn_writer(store: Arc<Store>) -> mpsc::UnboundedSender<WriteJob> {
    let (tx, mut rx) = mpsc::unbounded_channel::<WriteJob>();
    tokio::spawn(async move {
        let mut tidy = tokio::time::interval(RETENTION_EVERY);
        let mut paused = false;
        loop {
            tokio::select! {
                job = rx.recv() => {
                    let Some(job) = job else { return };
                    let low = store.free_bytes().is_none_or(|b| b < MIN_FREE_BYTES);
                    if low != paused {
                        paused = low;
                        if low { tracing::warn!("footprint store paused: under {} GiB free", MIN_FREE_BYTES >> 30) } else { tracing::info!("footprint store resumed") }
                    }
                    if paused { continue }
                    let s = store.clone();
                    let _ = tokio::task::spawn_blocking(move || if let Err(e) = s.append(&job) { tracing::warn!("footprint store: {e:#}") }).await;
                }
                _ = tidy.tick() => {
                    let s = store.clone();
                    let now = crate::hub::now_ms() / 1000;
                    if let Ok(n) = tokio::task::spawn_blocking(move || s.enforce_limits(now)).await && n > 0 {
                        tracing::info!("footprint store: removed {n} old day files");
                    }
                }
            }
        }
    });
    tx
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bar(time: i64, levels: Vec<(i32, f64, f64)>) -> FpBar {
        FpBar { time, levels }
    }

    fn temp_dir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("pinechart-store-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        d
    }

    #[test]
    fn dates_round_trip_through_file_names() {
        assert_eq!(civil(0), (1970, 1, 1));
        assert_eq!(day_file(1_793_404_800), "2026-10-31.fp");
        assert_eq!(day_file(1_793_491_199), "2026-10-31.fp");
        assert_eq!(dir_name("HYPERLIQUID:xyz:NVDA"), "HYPERLIQUID__xyz__NVDA");
        for d in [0, 59, 60, 365, 11_016, 20_757, 30_000] {
            let (y, m, dd) = civil(d);
            assert_eq!(day_of_name(&format!("{y:04}-{m:02}-{dd:02}.fp")), Some(d));
        }
    }

    #[test]
    fn records_round_trip_and_the_last_write_of_a_minute_wins() {
        let grid = Grid::aligned(77_000.0, 0.01);
        let mut bytes = header(grid).to_vec();
        encode_bar(&mut bytes, &bar(60, vec![(30_800, 1.5, 0.25), (30_803, 0.0, 2.0)]));
        encode_bar(&mut bytes, &bar(120, vec![(-5, 1.0, 1.0)]));
        encode_bar(&mut bytes, &bar(60, vec![(30_800, 2.5, 0.25)]));
        // A record cut off by a crash is ignored.
        bytes.extend_from_slice(&[1, 2, 3, 4, 5]);
        let (g, bars) = decode_file(&bytes).unwrap();
        assert_eq!(g, grid);
        assert_eq!(bars, vec![bar(60, vec![(30_800, 2.5, 0.25)]), bar(120, vec![(-5, 1.0, 1.0)])]);
        assert!(decode_file(b"nonsense").is_err());
    }

    #[test]
    fn appended_minutes_load_back_by_time_range_across_days() {
        let dir = temp_dir("roundtrip");
        let store = Store::at(dir.clone());
        let grid = Grid::unaligned(1.0);
        let day = 86_400 * 20_000;
        let job = WriteJob { key: "HYPERLIQUID:xyz:NVDA".into(), grid, bars: vec![bar(day - 60, vec![(10, 1.0, 0.0)]), bar(day, vec![(11, 0.0, 2.0)]), bar(day + 60, vec![(12, 3.0, 0.0)])] };
        store.append(&job).unwrap();
        assert!(dir.join("HYPERLIQUID__xyz__NVDA").join(day_file(day)).exists());
        let got = store.load("HYPERLIQUID:xyz:NVDA", grid, day - 60, day + 60);
        assert_eq!(got.iter().map(|b| b.time).collect::<Vec<_>>(), [day - 60, day]);
        // Loading onto a coarser grid merges levels by midpoint.
        let coarse = store.load("HYPERLIQUID:xyz:NVDA", Grid::unaligned(2.0), day - 60, day + 120);
        assert_eq!(coarse.iter().map(|b| b.levels.clone()).collect::<Vec<_>>(), [vec![(5, 1.0, 0.0)], vec![(5, 0.0, 2.0)], vec![(6, 3.0, 0.0)]]);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn deletes_old_days_then_oldest_until_under_the_cap() {
        let f = |name: &str, day: i64, size: u64| (PathBuf::from(name), day, size);
        let files = vec![f("a/old", 5, 10), f("a/d90", 10, 40), f("b/d91", 11, 40), f("a/d100", 20, 40)];
        // Today is day 100 with 90 days kept: day 5 goes for age; then 120 > 100 bytes, so day 10 goes too.
        assert_eq!(plan_deletions(files, 100, 90, 100), [PathBuf::from("a/old"), PathBuf::from("a/d90")]);
    }

    #[test]
    fn reports_free_space_even_before_its_folders_exist() {
        assert!(Store::at(std::env::temp_dir()).free_bytes().unwrap_or(0) > 0);
        // A first run: neither the store folder nor its parent exists yet.
        let fresh = std::env::temp_dir().join(format!("pinechart-none-{}", std::process::id())).join("a").join("footprints");
        assert!(Store::at(fresh).free_bytes().unwrap_or(0) > 0);
    }
}
