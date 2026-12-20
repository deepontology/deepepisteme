//! Batch resolve + validation pipeline boundary.
//!
//! Mirrors `resolve()` in `src/engine.ts` lines 807-914 so Node / WASM / CLI
//! callers can resolve an entire dataset's intervals, derived bases, source
//! observations, cutoff clamps, exception register, and `V15`/`V22` findings in
//! a single batch call.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::core::basis::{derive_basis, Basis, Confidence, Verification};
use crate::core::rules::{Finding, Severity};
use crate::core::time::{
    IntervalStatus, ResolveOptions, ResolvedInterval, TimeError, TimeModel, TimeParameters,
};
use crate::exceptions::{convert_register, ConvertedExceptions, ExceptionRegister, RecordRef};
use crate::origins::{count_origins, EvidenceLike};

const MS_PER_DAY: i64 = 86_400_000;
const MS_PER_HOUR: i64 = 3_600_000;
const MS_PER_MIN: i64 = 60_000;
const MS_PER_SEC: i64 = 1_000;

const V22_ONGOING_DOWNGRADE_MESSAGE: &str =
    "ongoing with no source dated within 90 days of the cutoff — downgraded to last-verified";

/// One dated record projection passed into [`resolve_batch`].
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DatedRecordInput {
    pub kind: String,
    pub id: String,
    pub start: Option<String>,
    pub end: Option<String>,
    #[serde(alias = "allow_envelope_trim")]
    pub allow_envelope_trim: bool,
    pub settled: bool,
    pub sources: Vec<String>,
}

/// One claim record projection passed into [`resolve_batch`] for basis derivation.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ClaimBasisInput {
    pub kind: String,
    pub id: String,
    pub confidence: Option<Confidence>,
    pub verification: Option<Verification>,
    pub basis: Option<Basis>,
    #[serde(default)]
    pub evidence: Option<Vec<EvidenceLike>>,
}

/// One source record projection carrying its id and authored date string.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SourceDateInput {
    pub id: String,
    pub date: Option<String>,
}

/// Batch inputs for [`resolve_batch`], mirroring `engine.resolve()`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveBatchInput {
    pub time: TimeParameters,
    #[serde(default)]
    pub sources: Vec<SourceDateInput>,
    #[serde(default)]
    pub claims: Vec<ClaimBasisInput>,
    #[serde(default)]
    pub dated: Vec<DatedRecordInput>,
    #[serde(default)]
    pub register: Option<ExceptionRegister>,
}

/// Batch outputs of [`resolve_batch`], preserving key insertion order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveBatchOutput {
    pub intervals: Vec<(String, ResolvedInterval)>,
    pub basis: Vec<(String, Basis)>,
    pub exceptions: ConvertedExceptions,
    pub findings: Vec<Finding>,
    #[serde(default)]
    pub independent_origins: Vec<(String, usize)>,
}

const fn parse_ascii_digit(b: u8) -> Option<i64> {
    if b >= b'0' && b <= b'9' {
        Some((b - b'0') as i64)
    } else {
        None
    }
}

const fn parse_2_digits(a: u8, b: u8) -> Option<i64> {
    match (parse_ascii_digit(a), parse_ascii_digit(b)) {
        (Some(d0), Some(d1)) => Some(d0 * 10 + d1),
        _ => None,
    }
}

const fn parse_4_digits(a: u8, b: u8, c: u8, d: u8) -> Option<i64> {
    match (
        parse_ascii_digit(a),
        parse_ascii_digit(b),
        parse_ascii_digit(c),
        parse_ascii_digit(d),
    ) {
        (Some(d0), Some(d1), Some(d2), Some(d3)) => Some(d0 * 1000 + d1 * 100 + d2 * 10 + d3),
        _ => None,
    }
}

const fn is_leap_year(year: i64) -> bool {
    (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0)
}

const fn days_in_month(year: i64, month: i64) -> i64 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if is_leap_year(year) {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

/// Howard Hinnant's proleptic Gregorian `days_from_civil`: UTC days since 1970-01-01.
const fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let doy = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn parse_calendar_ymd(bytes: &[u8]) -> Option<(i64, i64, i64)> {
    let [y0, y1, y2, y3, b'-', m0, m1, b'-', d0, d1] = *bytes else {
        return None;
    };
    let year = parse_4_digits(y0, y1, y2, y3)?;
    let month = parse_2_digits(m0, m1)?;
    let day = parse_2_digits(d0, d1)?;
    if !(1..=12).contains(&month) {
        return None;
    }
    let max_day = days_in_month(year, month);
    if day < 1 || day > max_day {
        return None;
    }
    Some((year, month, day))
}

fn parse_timezone_offset_ms(bytes: &[u8]) -> Option<i64> {
    match *bytes {
        [b'Z'] | [b'z'] => Some(0),
        [sign @ (b'+' | b'-'), h0, h1, b':', m0, m1] | [sign @ (b'+' | b'-'), h0, h1, m0, m1] => {
            let off_h = parse_2_digits(h0, h1)?;
            let off_m = parse_2_digits(m0, m1)?;
            if !(0..=23).contains(&off_h) || !(0..=59).contains(&off_m) {
                return None;
            }
            let mag = (off_h * 60 + off_m) * MS_PER_MIN;
            Some(if sign == b'+' { mag } else { -mag })
        }
        _ => None,
    }
}

/// Parse an ISO-8601 source date or timestamp into UTC epoch milliseconds,
/// matching JS `Date.parse(source.date)` for ISO dates (`YYYY`, `YYYY-MM`,
/// `YYYY-MM-DD`, and ISO-8601 timestamps `YYYY-MM-DDTHH:MM(:SS(.sss)?)?(Z|[+-]HH:MM)`).
///
/// Rejects malformed tokens and impossible calendar dates (such as
/// `"2026-02-30"`, `"?"`, or `"~2021-08"`), returning `None`.
pub fn parse_source_date_ms(date: &str) -> Option<i64> {
    let bytes = date.as_bytes();
    match *bytes {
        [y0, y1, y2, y3] => {
            let year = parse_4_digits(y0, y1, y2, y3)?;
            days_from_civil(year, 1, 1).checked_mul(MS_PER_DAY)
        }
        [y0, y1, y2, y3, b'-', m0, m1] => {
            let year = parse_4_digits(y0, y1, y2, y3)?;
            let month = parse_2_digits(m0, m1)?;
            if !(1..=12).contains(&month) {
                return None;
            }
            days_from_civil(year, month, 1).checked_mul(MS_PER_DAY)
        }
        [_, _, _, _, b'-', _, _, b'-', _, _] => {
            let (year, month, day) = parse_calendar_ymd(bytes)?;
            days_from_civil(year, month, day).checked_mul(MS_PER_DAY)
        }
        _ => {
            if bytes.len() < 17 {
                return None;
            }
            let (date_part, rest) = bytes.split_at(10);
            let (year, month, day) = parse_calendar_ymd(date_part)?;
            let (&sep, time_and_tz) = rest.split_first()?;
            if sep != b'T' && sep != b't' {
                return None;
            }
            let &[h0, h1, b':', m0, m1, ref after_hm @ ..] = time_and_tz else {
                return None;
            };
            let hour = parse_2_digits(h0, h1)?;
            let min = parse_2_digits(m0, m1)?;
            if !(0..=24).contains(&hour) || !(0..=59).contains(&min) {
                return None;
            }

            let mut sec = 0_i64;
            let mut ms = 0_i64;
            let tz_slice = match *after_hm {
                [b':', s0, s1, ref after_sec @ ..] => {
                    sec = parse_2_digits(s0, s1)?;
                    if !(0..=59).contains(&sec) {
                        return None;
                    }
                    if let Some(&b'.') = after_sec.first() {
                        let frac = after_sec.get(1..)?;
                        let mut digit_count = 0usize;
                        let mut frac_ms = 0_i64;
                        for &b in frac {
                            let Some(d) = parse_ascii_digit(b) else {
                                break;
                            };
                            if digit_count == 0 {
                                frac_ms += d * 100;
                            } else if digit_count == 1 {
                                frac_ms += d * 10;
                            } else if digit_count == 2 {
                                frac_ms += d;
                            }
                            digit_count += 1;
                        }
                        if digit_count == 0 {
                            return None;
                        }
                        ms = frac_ms;
                        frac.get(digit_count..)?
                    } else {
                        after_sec
                    }
                }
                _ => after_hm,
            };

            // ECMA-262 §21.4.1.32: hour 24 is valid only at exact midnight 24:00:00.000.
            if hour == 24 && (min != 0 || sec != 0 || ms != 0) {
                return None;
            }

            let offset_ms = parse_timezone_offset_ms(tz_slice)?;
            let day_ms = days_from_civil(year, month, day).checked_mul(MS_PER_DAY)?;
            day_ms
                .checked_add(hour * MS_PER_HOUR)?
                .checked_add(min * MS_PER_MIN)?
                .checked_add(sec * MS_PER_SEC)?
                .checked_add(ms)?
                .checked_sub(offset_ms)
        }
    }
}

fn set_kv<V>(
    entries: &mut Vec<(String, V)>,
    positions: &mut BTreeMap<String, usize>,
    key: String,
    value: V,
) {
    if let Some(&idx) = positions.get(&key) {
        if let Some(slot) = entries.get_mut(idx) {
            slot.1 = value;
            return;
        }
    }
    let idx = entries.len();
    positions.insert(key.clone(), idx);
    entries.push((key, value));
}

/// Resolve all claim bases, dated intervals (with `V15` fallback, `ongoing`
/// source settlement / `V22` downgrade, and cutoff clamping), and the
/// exception register in a single batch call.
///
/// Mirrors `engine.resolve()` in `src/engine.ts` lines 807-914.
pub fn resolve_batch(input: &ResolveBatchInput) -> Result<ResolveBatchOutput, TimeError> {
    let time = TimeModel::new(&input.time)?;

    let mut basis: Vec<(String, Basis)> = Vec::new();
    let mut basis_pos: BTreeMap<String, usize> = BTreeMap::new();
    let mut independent_origins: Vec<(String, usize)> = Vec::new();
    let mut origin_pos: BTreeMap<String, usize> = BTreeMap::new();
    for claim in &input.claims {
        if let (Some(confidence), Some(verification)) = (claim.confidence, claim.verification) {
            let key = format!("{}:{}", claim.kind, claim.id);
            let derived = derive_basis(confidence, verification, claim.basis);
            set_kv(&mut basis, &mut basis_pos, key, derived);
        }
        if let Some(count) = count_origins(claim.evidence.as_deref()) {
            set_kv(
                &mut independent_origins,
                &mut origin_pos,
                format!("{}:{}", claim.kind, claim.id),
                count,
            );
        }
    }

    let mut source_dates: BTreeMap<&str, i64> = BTreeMap::new();
    for source in &input.sources {
        if let Some(date) = source.date.as_deref() {
            if let Some(ms) = parse_source_date_ms(date) {
                source_dates.insert(source.id.as_str(), ms);
            }
        }
    }

    let mut intervals: Vec<(String, ResolvedInterval)> = Vec::with_capacity(input.dated.len());
    let mut interval_pos: BTreeMap<String, usize> = BTreeMap::new();
    let mut findings: Vec<Finding> = Vec::new();

    for record in &input.dated {
        let opts = ResolveOptions {
            allow_envelope_trim: record.allow_envelope_trim,
        };

        let mut interval =
            match time.resolve_interval(record.start.as_deref(), record.end.as_deref(), opts) {
                Ok(iv) => iv,
                Err(err) => {
                    findings.push(Finding {
                        rule: "V15".to_string(),
                        severity: Severity::Error,
                        record: Some(RecordRef {
                            kind: record.kind.clone(),
                            id: record.id.clone(),
                        }),
                        message: err.to_string(),
                    });
                    time.resolve_interval(None, None, opts)?
                }
            };

        if record.settled {
            if interval.status == IntervalStatus::Ongoing {
                let mut latest: Option<i64> = None;
                for source_id in &record.sources {
                    if let Some(&t) = source_dates.get(source_id.as_str()) {
                        latest = Some(match latest {
                            Some(cur) if cur >= t => cur,
                            _ => t,
                        });
                    }
                }
                let settled = time.apply_ongoing_observation(&interval, latest);
                if settled.status != IntervalStatus::Ongoing {
                    findings.push(Finding {
                        rule: "V22".to_string(),
                        severity: Severity::Warning,
                        record: Some(RecordRef {
                            kind: record.kind.clone(),
                            id: record.id.clone(),
                        }),
                        message: V22_ONGOING_DOWNGRADE_MESSAGE.to_string(),
                    });
                }
                interval = settled;
            }

            if let Some(el) = interval.end_latest {
                if el > time.cutoff() {
                    interval = time.clamp_to_cutoff(&interval);
                }
            }
        }

        let key = format!("{}:{}", record.kind, record.id);
        set_kv(&mut intervals, &mut interval_pos, key, interval);
    }

    let exceptions = convert_register(input.register.as_ref(), time.cutoff());

    Ok(ResolveBatchOutput {
        intervals,
        basis,
        exceptions,
        findings,
        independent_origins,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::time::{ApproxSlackDays, Precision, ONGOING_CONFIRMATION_DAYS};
    use crate::exceptions::{BasisOverrideEntry, SourceExceptionEntry};
    use proptest::prelude::*;

    fn ruritania_params() -> TimeParameters {
        TimeParameters {
            floor: "1900-01-01".to_string(),
            cutoff: "2026-06-01".to_string(),
            before_window_years: 8.0,
            approx_slack_days: ApproxSlackDays {
                year: 365.0,
                month: 92.0,
            },
        }
    }

    fn utc(year: i64, month: i64, day: i64) -> i64 {
        days_from_civil(year, month, day) * MS_PER_DAY
    }

    fn dated(
        kind: &str,
        id: &str,
        start: Option<&str>,
        end: Option<&str>,
        settled: bool,
        sources: &[&str],
    ) -> DatedRecordInput {
        DatedRecordInput {
            kind: kind.to_string(),
            id: id.to_string(),
            start: start.map(str::to_string),
            end: end.map(str::to_string),
            allow_envelope_trim: false,
            settled,
            sources: sources.iter().map(|s| (*s).to_string()).collect(),
        }
    }

    // -- parse_source_date_ms ----------------------------------------------

    #[test]
    fn parse_source_date_ms_valid_dates_and_timestamps() {
        assert_eq!(parse_source_date_ms("2026"), Some(utc(2026, 1, 1)));
        assert_eq!(parse_source_date_ms("2026-05"), Some(utc(2026, 5, 1)));
        assert_eq!(parse_source_date_ms("2026-05-01"), Some(utc(2026, 5, 1)));
        assert_eq!(parse_source_date_ms("2024-02-29"), Some(utc(2024, 2, 29)));
        assert_eq!(parse_source_date_ms("1956-03-20"), Some(utc(1956, 3, 20)));
        assert_eq!(parse_source_date_ms("0050-01-01"), Some(utc(50, 1, 1)));
        assert_eq!(parse_source_date_ms("0000-01-01"), Some(utc(0, 1, 1)));

        // Verified against Node V8 Date.parse exact timestamps.
        assert_eq!(
            parse_source_date_ms("2026-05-01T12:30:45Z"),
            Some(1_777_638_645_000)
        );
        assert_eq!(
            parse_source_date_ms("2026-05-01t12:30:45z"),
            Some(1_777_638_645_000)
        );
        assert_eq!(
            parse_source_date_ms("2026-05-01T12:30:45.123Z"),
            Some(1_777_638_645_123)
        );
        assert_eq!(
            parse_source_date_ms("2026-05-01T12:30:45.1Z"),
            Some(1_777_638_645_100)
        );
        assert_eq!(
            parse_source_date_ms("2026-05-01T12:30:45.12Z"),
            Some(1_777_638_645_120)
        );
        assert_eq!(
            parse_source_date_ms("2026-05-01T12:30:45.1234Z"),
            Some(1_777_638_645_123)
        );
        assert_eq!(
            parse_source_date_ms("2026-05-01T12:30Z"),
            Some(1_777_638_600_000)
        );
        assert_eq!(
            parse_source_date_ms("2026-05-01T24:00:00Z"),
            Some(1_777_680_000_000)
        );
        assert_eq!(
            parse_source_date_ms("2026-05-01T12:30:45+02:00"),
            Some(1_777_631_445_000)
        );
        assert_eq!(
            parse_source_date_ms("2026-05-01T12:30:45+0200"),
            Some(1_777_631_445_000)
        );
        assert_eq!(
            parse_source_date_ms("2026-05-01T12:30:45-05:30"),
            Some(1_777_658_445_000)
        );
        assert_eq!(
            parse_source_date_ms("2026-05-01T12:30:45-00:00"),
            Some(1_777_638_645_000)
        );
    }

    #[test]
    fn parse_source_date_ms_rejects_invalid_tokens() {
        for bad in [
            "",
            "?",
            "~2021-08",
            "not-a-date",
            "2026-02-29",
            "2026-02-30",
            "2026-13-01",
            "2026-00-01",
            "2026-01-00",
            "2026-01-32",
            "2026-5-1",
            " 2026-05-01 ",
            "2026-05-01T12:30:45",
            "2026-05-01T12:30:45.",
            "2026-05-01T24:00:01Z",
            "2026-05-01T24:01:00Z",
            "2026-05-01T25:00:00Z",
            "2026-05-01T12:60:00Z",
            "2026-05-01T12:30:60Z",
            "2026-05-01T12:30:45+24:00",
            "2026-05-01T12:30:45+02:60",
            "2026-05-01T12:30:45+02",
            "2026-05-01T12:30:45Zextra",
        ] {
            assert_eq!(parse_source_date_ms(bad), None, "expected None for {bad:?}");
        }
    }

    // -- resolve_batch -----------------------------------------------------

    #[test]
    fn resolve_batch_empty_dataset() {
        let out = resolve_batch(&ResolveBatchInput {
            time: ruritania_params(),
            sources: Vec::new(),
            claims: Vec::new(),
            dated: Vec::new(),
            register: None,
        })
        .unwrap();
        assert!(out.intervals.is_empty());
        assert!(out.basis.is_empty());
        assert!(out.independent_origins.is_empty());
        assert_eq!(out.exceptions, ConvertedExceptions::default());
        assert!(out.findings.is_empty());
    }

    #[test]
    fn resolve_batch_invalid_time_params_errors() {
        let err = resolve_batch(&ResolveBatchInput {
            time: TimeParameters {
                floor: "1900".to_string(),
                ..ruritania_params()
            },
            sources: Vec::new(),
            claims: Vec::new(),
            dated: Vec::new(),
            register: None,
        })
        .unwrap_err();
        assert_eq!(err, TimeError::FloorAndCutoffNotDayPrecision);
    }

    #[test]
    fn resolve_batch_engine_fixture_parity() {
        let mut pos_disputed = dated(
            "position",
            "pos-disputed",
            Some("2024-03-10"),
            Some("2024-03-01"),
            true,
            &["s-recent"],
        );
        pos_disputed.allow_envelope_trim = true;

        let input = ResolveBatchInput {
            time: ruritania_params(),
            sources: vec![
                SourceDateInput {
                    id: "s-recent".to_string(),
                    date: Some("2026-05-01".to_string()),
                },
                SourceDateInput {
                    id: "s-stale".to_string(),
                    date: Some("2024-03-10".to_string()),
                },
                SourceDateInput {
                    id: "s-undated".to_string(),
                    date: None,
                },
                SourceDateInput {
                    id: "s-approx".to_string(),
                    date: Some("~2025-01".to_string()),
                },
            ],
            claims: vec![
                ClaimBasisInput {
                    kind: "position".to_string(),
                    id: "pos-confirmed".to_string(),
                    confidence: Some(Confidence::B),
                    verification: Some(Verification::Unflagged),
                    basis: None,
                    evidence: None,
                },
                ClaimBasisInput {
                    kind: "vacancy".to_string(),
                    id: "vac-deputy".to_string(),
                    confidence: Some(Confidence::C),
                    verification: Some(Verification::NeedsPrimarySource),
                    basis: None,
                    evidence: None,
                },
                ClaimBasisInput {
                    kind: "position".to_string(),
                    id: "pos-override".to_string(),
                    confidence: Some(Confidence::C),
                    verification: Some(Verification::NeedsPrimarySource),
                    basis: Some(Basis::Documented),
                    evidence: None,
                },
                ClaimBasisInput {
                    kind: "role".to_string(),
                    id: "role-no-claim".to_string(),
                    confidence: None,
                    verification: Some(Verification::Unflagged),
                    basis: None,
                    evidence: None,
                },
            ],
            dated: vec![
                dated(
                    "position",
                    "pos-confirmed",
                    Some("2022-03-15"),
                    Some("ongoing"),
                    true,
                    &["s-recent"],
                ),
                dated(
                    "position",
                    "pos-stale",
                    Some("2022-03-15"),
                    Some("ongoing"),
                    true,
                    &["s-stale"],
                ),
                dated(
                    "position",
                    "pos-inverted",
                    Some("2024-03-10"),
                    Some("2024-03-01"),
                    true,
                    &["s-recent"],
                ),
                pos_disputed,
                dated(
                    "era",
                    "era-coalition",
                    Some("2004-06-01"),
                    Some("2026-06-01"),
                    true,
                    &["s-recent"],
                ),
                dated(
                    "era",
                    "era-overrun",
                    Some("2004-06-01"),
                    Some("~2026-06"),
                    true,
                    &["s-recent"],
                ),
                dated(
                    "institution",
                    "inst-midland",
                    Some("1962-09-01"),
                    Some("ongoing"),
                    true,
                    &["s-stale"],
                ),
                dated(
                    "licence",
                    "lic-spectrum",
                    Some("2020-07-01"),
                    None,
                    false,
                    &["s-recent"],
                ),
                dated(
                    "licence",
                    "lic-overrun-unsettled",
                    Some("2020-07-01"),
                    Some("~2026-06"),
                    false,
                    &["s-recent"],
                ),
                dated(
                    "position",
                    "pos-multi-src",
                    Some("2022-03-15"),
                    Some("ongoing"),
                    true,
                    &["s-stale", "s-undated", "s-approx", "s-recent"],
                ),
            ],
            register: Some(ExceptionRegister {
                source_exceptions: vec![
                    (
                        "position:live".to_string(),
                        SourceExceptionEntry {
                            rule: "no-source".to_string(),
                            expires: "2026-12-01".to_string(),
                            reason: "in progress".to_string(),
                        },
                    ),
                    (
                        "position:dead".to_string(),
                        SourceExceptionEntry {
                            rule: "no-source".to_string(),
                            expires: "2026-01-01".to_string(),
                            reason: "too old".to_string(),
                        },
                    ),
                ],
                basis_overrides: vec![(
                    "position:pos-override:inferred>documented".to_string(),
                    BasisOverrideEntry {
                        reason: "documented directly".to_string(),
                        source: "s-recent".to_string(),
                        expires: None,
                    },
                )],
            }),
        };

        let out = resolve_batch(&input).unwrap();
        let iv_map: BTreeMap<&str, &ResolvedInterval> =
            out.intervals.iter().map(|(k, v)| (k.as_str(), v)).collect();
        let basis_map: BTreeMap<&str, Basis> =
            out.basis.iter().map(|(k, v)| (k.as_str(), *v)).collect();

        // Derived bases: only claims with both confidence and verification.
        assert_eq!(basis_map.len(), 3);
        assert_eq!(
            basis_map.get("position:pos-confirmed"),
            Some(&Basis::Reported)
        );
        assert_eq!(basis_map.get("vacancy:vac-deputy"), Some(&Basis::Inferred));
        assert_eq!(
            basis_map.get("position:pos-override"),
            Some(&Basis::Documented)
        );
        assert!(!basis_map.contains_key("role:role-no-claim"));

        // Ongoing confirmed vs downgraded.
        assert_eq!(
            iv_map["position:pos-confirmed"].status,
            IntervalStatus::Ongoing
        );
        assert_eq!(
            iv_map["position:pos-confirmed"].last_observed,
            Some(utc(2026, 5, 1))
        );
        assert_eq!(
            iv_map["position:pos-multi-src"].status,
            IntervalStatus::Ongoing
        );
        assert_eq!(
            iv_map["position:pos-stale"].status,
            IntervalStatus::LastVerified
        );
        assert_eq!(
            iv_map["institution:inst-midland"].status,
            IntervalStatus::LastVerified
        );

        // V22 downgrade warnings.
        let v22: Vec<&Finding> = out.findings.iter().filter(|f| f.rule == "V22").collect();
        assert_eq!(v22.len(), 2);
        assert!(v22.iter().all(|f| {
            f.severity == Severity::Warning
                && f.message
                    == "ongoing with no source dated within 90 days of the cutoff — downgraded to last-verified"
        }));
        assert_eq!(
            v22[0].record.as_ref().map(|r| r.id.as_str()),
            Some("pos-stale")
        );
        assert_eq!(
            v22[1].record.as_ref().map(|r| r.id.as_str()),
            Some("inst-midland")
        );

        // Cutoff clamp on settled overrun vs unsettled overrun.
        let cutoff = utc(2026, 6, 1);
        let overrun = iv_map["era:era-overrun"];
        assert_eq!(overrun.end_latest, Some(cutoff));
        assert_eq!(overrun.trimmed, Some(true));
        assert_eq!(overrun.start_clamped, Some(false));
        assert_eq!(overrun.raw.end.as_deref(), Some("~2026-06"));

        let unsettled_overrun = iv_map["licence:lic-overrun-unsettled"];
        assert!(unsettled_overrun.end_latest.unwrap() > cutoff);
        assert_eq!(unsettled_overrun.trimmed, None);

        let lic = iv_map["licence:lic-spectrum"];
        assert_eq!(lic.status, IntervalStatus::Unknown);
        assert_eq!(lic.end_latest, Some(cutoff));
        assert_eq!(lic.trimmed, None);

        // V15 error + Unknown fallback for inverted interval.
        let v15: Vec<&Finding> = out.findings.iter().filter(|f| f.rule == "V15").collect();
        assert_eq!(v15.len(), 1);
        assert_eq!(v15[0].severity, Severity::Error);
        assert_eq!(
            v15[0].record,
            Some(RecordRef {
                kind: "position".to_string(),
                id: "pos-inverted".to_string(),
            })
        );
        assert_eq!(
            v15[0].message,
            "Interval ends before it begins: start=\"2024-03-10\" end=\"2024-03-01\""
        );
        assert_eq!(
            iv_map["position:pos-inverted"].status,
            IntervalStatus::Unknown
        );

        // allow_envelope_trim keeps inverted envelope with no finding.
        let disputed = iv_map["position:pos-disputed"];
        assert_eq!(disputed.start_latest, utc(2024, 3, 10));
        assert_eq!(disputed.end_earliest, Some(utc(2024, 3, 1)));
        assert_eq!(disputed.trimmed, None);
        assert!(!out
            .findings
            .iter()
            .any(|f| f.record.as_ref().map(|r| r.id.as_str()) == Some("pos-disputed")));

        // Exceptions converted at cutoff.
        assert!(out.exceptions.empty_sources.contains("position:live"));
        assert!(!out.exceptions.empty_sources.contains("position:dead"));
        assert!(out
            .exceptions
            .basis_overrides
            .contains("position:pos-override:inferred>documented"));
        assert_eq!(out.exceptions.expired.len(), 1);
        assert_eq!(out.exceptions.expired[0].key, "position:dead");
    }

    #[test]
    fn resolve_batch_v15_unparseable_token_fallback_and_v22_90day_boundary() {
        let cutoff_ms = utc(2026, 6, 1);
        let threshold_ms = cutoff_ms - ONGOING_CONFIRMATION_DAYS * MS_PER_DAY;
        // threshold_ms is 2026-03-03T00:00:00Z
        assert_eq!(parse_source_date_ms("2026-03-03"), Some(threshold_ms));
        assert_eq!(
            parse_source_date_ms("2026-03-02T23:59:59.999Z"),
            Some(threshold_ms - 1)
        );

        let out = resolve_batch(&ResolveBatchInput {
            time: ruritania_params(),
            sources: vec![
                SourceDateInput {
                    id: "s-exact-boundary".to_string(),
                    date: Some("2026-03-03".to_string()),
                },
                SourceDateInput {
                    id: "s-one-ms-stale".to_string(),
                    date: Some("2026-03-02T23:59:59.999Z".to_string()),
                },
            ],
            claims: Vec::new(),
            dated: vec![
                dated(
                    "position",
                    "pos-edge-ok",
                    Some("2024-01-01"),
                    Some("ongoing"),
                    true,
                    &["s-exact-boundary"],
                ),
                dated(
                    "position",
                    "pos-edge-stale",
                    Some("2024-01-01"),
                    Some("ongoing"),
                    true,
                    &["s-one-ms-stale"],
                ),
                dated(
                    "position",
                    "pos-bad-date",
                    Some("not-a-date"),
                    Some("2025-01-01"),
                    true,
                    &[],
                ),
            ],
            register: None,
        })
        .unwrap();

        let iv_map: BTreeMap<&str, &ResolvedInterval> =
            out.intervals.iter().map(|(k, v)| (k.as_str(), v)).collect();

        assert_eq!(
            iv_map["position:pos-edge-ok"].status,
            IntervalStatus::Ongoing
        );
        assert_eq!(
            iv_map["position:pos-edge-stale"].status,
            IntervalStatus::LastVerified
        );
        assert_eq!(
            iv_map["position:pos-bad-date"].status,
            IntervalStatus::Unknown
        );
        assert_eq!(
            iv_map["position:pos-bad-date"].start_precision,
            Precision::Unknown
        );

        assert_eq!(out.findings.len(), 2);
        assert_eq!(out.findings[0].rule, "V22");
        assert_eq!(
            out.findings[0].record.as_ref().map(|r| r.id.as_str()),
            Some("pos-edge-stale")
        );
        assert_eq!(out.findings[1].rule, "V15");
        assert_eq!(
            out.findings[1].message,
            "Unparseable date token: \"not-a-date\""
        );
    }

    #[test]
    fn resolve_batch_settled_year_clamps_both_start_and_end_to_cutoff() {
        let out = resolve_batch(&ResolveBatchInput {
            time: ruritania_params(),
            sources: Vec::new(),
            claims: Vec::new(),
            dated: vec![dated(
                "era",
                "era-wide",
                Some("2026"),
                Some("2030"),
                true,
                &[],
            )],
            register: None,
        })
        .unwrap();
        let cutoff = utc(2026, 6, 1);
        let iv = &out.intervals[0].1;
        assert_eq!(iv.end_latest, Some(cutoff));
        assert_eq!(iv.start_latest, cutoff);
        assert_eq!(iv.trimmed, Some(true));
        assert_eq!(iv.start_clamped, Some(true));
        assert!(out.findings.is_empty());
    }

    #[test]
    fn resolve_batch_independent_origins_collapse_wire_copies() {
        use crate::origins::LineageStep;

        fn step(publisher: &str, url: Option<&str>) -> LineageStep {
            LineageStep {
                publisher: publisher.to_string(),
                url: url.map(str::to_string),
            }
        }

        let claim = |kind: &str, id: &str, evidence: Option<Vec<EvidenceLike>>| ClaimBasisInput {
            kind: kind.to_string(),
            id: id.to_string(),
            confidence: None,
            verification: None,
            basis: None,
            evidence,
        };

        let wire_chain = vec![
            EvidenceLike {
                lineage: Some(vec![
                    step("Wire News Service", Some("https://wire.example/story")),
                    step("Daily One", Some("https://daily-one.example/reprint")),
                ]),
            },
            EvidenceLike {
                lineage: Some(vec![step(
                    "wire news service",
                    Some("https://wire.example/other"),
                )]),
            },
            EvidenceLike {
                lineage: Some(vec![step(
                    "Wire News Service",
                    Some("https://WWW.Wire.Example/third"),
                )]),
            },
        ];
        let distinct = vec![
            EvidenceLike {
                lineage: Some(vec![step("Alpha News", Some("https://alpha.example/1"))]),
            },
            EvidenceLike {
                lineage: Some(vec![step("Beta News", Some("https://beta.example/1"))]),
            },
        ];

        let out = resolve_batch(&ResolveBatchInput {
            time: ruritania_params(),
            sources: Vec::new(),
            claims: vec![
                claim("position", "pos-wire", Some(wire_chain)),
                claim("position", "pos-none", None),
                claim(
                    "position",
                    "pos-empty",
                    Some(Vec::new()),
                ),
                claim("event", "ev-distinct", Some(distinct)),
            ],
            dated: Vec::new(),
            register: None,
        })
        .unwrap();

        assert_eq!(
            out.independent_origins,
            vec![
                ("position:pos-wire".to_string(), 1),
                ("event:ev-distinct".to_string(), 2),
            ]
        );
    }

    proptest! {
        #[test]
        fn prop_parse_source_date_ms_utc_iso_roundtrip(
            year in 1900i64..=2100i64,
            month in 1i64..=12i64,
            day_raw in 1i64..=31i64,
            hour in 0i64..=23i64,
            min in 0i64..=59i64,
            sec in 0i64..=59i64,
            ms in 0i64..=999i64,
        ) {
            let day = day_raw.min(days_in_month(year, month));
            let date_only = format!("{year:04}-{month:02}-{day:02}");
            let expected_day = utc(year, month, day);
            prop_assert_eq!(parse_source_date_ms(&date_only), Some(expected_day));

            let ts_z = format!("{date_only}T{hour:02}:{min:02}:{sec:02}.{ms:03}Z");
            let expected_ts = expected_day + hour * MS_PER_HOUR + min * MS_PER_MIN + sec * MS_PER_SEC + ms;
            prop_assert_eq!(parse_source_date_ms(&ts_z), Some(expected_ts));

            let ts_plus = format!("{date_only}T{hour:02}:{min:02}:{sec:02}.{ms:03}+02:00");
            prop_assert_eq!(parse_source_date_ms(&ts_plus), Some(expected_ts - 2 * MS_PER_HOUR));
        }
    }
}
