//! HyperVoice Code's free trial: 7 days, then a one-time purchase on
//! hypervoice.app (Lemon Squeezy), or free with a HyperVoice subscription.
//!
//! The Microsoft Store lists the app as free; the trial is ours. Its start is
//! kept in the Windows Credential Manager, which survives an uninstall, so
//! reinstalling doesn't restart it. Ownership itself is checked against the
//! HyperVoice account (hv_auth.rs, `hvcode_owned`).
//!
//! Only the Store (MSIX) build is ever gated: `tauri dev` and unpackaged
//! builds always count as full. Any failure to read or write the trial record
//! also counts as full: a Credential Manager hiccup must never lock anyone out.
//!
//! People who used HyperVoice Code before it was paid (the frontend sees their
//! saved settings) are recorded as "legacy" and keep it free.

use serde::Serialize;

const KEYRING_SERVICE: &str = "com.adlistic.synapse";
const KEYRING_TRIAL: &str = "hvcode_trial_v1";
pub const TRIAL_DAYS: i64 = 7;
const DAY_SECS: i64 = 24 * 60 * 60;

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct LicenseInfo {
    /// "full", "trial" or "expired".
    pub state: &'static str,
    /// Whole days left in the trial (rounded up), when in trial.
    pub days_left: Option<i64>,
    /// True for people who had the app before it was paid.
    pub legacy: bool,
}

impl LicenseInfo {
    fn full(legacy: bool) -> Self {
        LicenseInfo { state: "full", days_left: None, legacy }
    }
}

/// The stored record: "legacy", or "start=<unix>;seen=<unix>". `seen` is the
/// latest time the app has observed, so turning the clock back doesn't add
/// trial days.
#[derive(Debug, PartialEq)]
enum Record {
    Legacy,
    Trial { start: i64, seen: i64 },
}

fn parse(s: &str) -> Option<Record> {
    let s = s.trim();
    if s == "legacy" {
        return Some(Record::Legacy);
    }
    let mut start = None;
    let mut seen = None;
    for part in s.split(';') {
        let (k, v) = part.split_once('=')?;
        let v: i64 = v.trim().parse().ok()?;
        match k.trim() {
            "start" => start = Some(v),
            "seen" => seen = Some(v),
            _ => {}
        }
    }
    let start = start?;
    Some(Record::Trial { start, seen: seen.unwrap_or(start).max(start) })
}

fn format(r: &Record) -> String {
    match r {
        Record::Legacy => "legacy".into(),
        Record::Trial { start, seen } => format!("start={start};seen={seen}"),
    }
}

/// Trial state at `now` for a record. Pure, for tests.
fn evaluate(r: &Record, now: i64) -> LicenseInfo {
    match r {
        Record::Legacy => LicenseInfo::full(true),
        Record::Trial { start, seen } => {
            let elapsed = now.max(*seen) - start;
            let left_secs = TRIAL_DAYS * DAY_SECS - elapsed;
            if left_secs <= 0 {
                LicenseInfo { state: "expired", days_left: Some(0), legacy: false }
            } else {
                let days = (left_secs + DAY_SECS - 1) / DAY_SECS;
                LicenseInfo { state: "trial", days_left: Some(days), legacy: false }
            }
        }
    }
}

fn now_unix() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// `prior_use`: the app has settings from an earlier version (people who got
/// it while it was free). Only consulted when no trial record exists yet.
#[tauri::command]
pub fn get_license(prior_use: Option<bool>) -> LicenseInfo {
    if !crate::packaging::is_packaged() {
        return LicenseInfo::full(false);
    }
    match read_or_start(prior_use.unwrap_or(false), now_unix()) {
        Ok(l) => {
            tracing::info!(state = l.state, days_left = ?l.days_left, legacy = l.legacy, "trial");
            l
        }
        Err(e) => {
            tracing::warn!("trial record unreadable, treating as full: {e}");
            LicenseInfo::full(false)
        }
    }
}

fn read_or_start(prior_use: bool, now: i64) -> Result<LicenseInfo, String> {
    let entry = keyring::Entry::new(KEYRING_SERVICE, KEYRING_TRIAL).map_err(|e| e.to_string())?;
    let record = match entry.get_password() {
        Ok(s) => match parse(&s) {
            Some(r) => r,
            // Unreadable record: start over rather than lock anyone out.
            None => Record::Trial { start: now, seen: now },
        },
        Err(keyring::Error::NoEntry) => {
            if prior_use { Record::Legacy } else { Record::Trial { start: now, seen: now } }
        }
        Err(e) => return Err(e.to_string()),
    };
    let info = evaluate(&record, now);
    // Remember the record (and the latest time seen) for next launch.
    let updated = match record {
        Record::Trial { start, seen } => Record::Trial { start, seen: seen.max(now) },
        r => r,
    };
    if let Err(e) = entry.set_password(&format(&updated)) {
        tracing::warn!("couldn't save the trial record: {e}");
    }
    Ok(info)
}

#[cfg(test)]
mod tests {
    use super::*;
    const T0: i64 = 1_800_000_000;

    #[test]
    fn records_round_trip() {
        for r in [Record::Legacy, Record::Trial { start: T0, seen: T0 + 5 }] {
            assert_eq!(parse(&format(&r)), Some(r));
        }
        assert_eq!(parse("start=5"), Some(Record::Trial { start: 5, seen: 5 }));
        assert_eq!(parse("start=10;seen=3"), Some(Record::Trial { start: 10, seen: 10 }));
        assert_eq!(parse("garbage"), None);
        assert_eq!(parse("start=x"), None);
    }

    #[test]
    fn trial_counts_down_and_ends() {
        let r = Record::Trial { start: T0, seen: T0 };
        assert_eq!(evaluate(&r, T0), LicenseInfo { state: "trial", days_left: Some(7), legacy: false });
        assert_eq!(evaluate(&r, T0 + 1).days_left, Some(7));
        assert_eq!(evaluate(&r, T0 + DAY_SECS).days_left, Some(6));
        assert_eq!(evaluate(&r, T0 + 6 * DAY_SECS + 1).days_left, Some(1));
        assert_eq!(evaluate(&r, T0 + 7 * DAY_SECS).state, "expired");
        assert!(evaluate(&Record::Legacy, T0 + 999 * DAY_SECS).state == "full");
    }

    #[test]
    fn clock_rollback_doesnt_add_days() {
        let r = Record::Trial { start: T0, seen: T0 + 8 * DAY_SECS };
        assert_eq!(evaluate(&r, T0).state, "expired");
    }
}
