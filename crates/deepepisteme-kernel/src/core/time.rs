//! Fuzzy interval resolver and certainty predicates.
//!
//! Pure value-based Rust port of `src/kernel/time.ts`, designed to remain
//! Aeneas-friendly (no interior mutability, no dynamic dispatch, no regex,
//! zero `unsafe`, zero panics in library code) while preserving exact
//! ECMAScript `Date.UTC`, IEEE-754 float, and JSON wire parity.

use core::fmt;
use serde::{Deserialize, Serialize};

/// How recent an observation must be for `ongoing` to remain certain at cutoff.
pub const ONGOING_CONFIRMATION_DAYS: i64 = 90;

/// Milliseconds per UTC day.
pub const MS_PER_DAY: i64 = 86_400_000;

/// Mean Gregorian year in milliseconds (`365.2425 * 86_400_000.0`).
pub const MS_PER_YEAR: f64 = 365.2425 * 86_400_000.0;

/// Approximate date edge slack in days for year- and month-precision tokens.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApproxSlackDays {
    pub year: f64,
    pub month: f64,
}

/// Configuration parameters for one self-contained [`TimeModel`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimeParameters {
    /// Day-precision lower bound, e.g. `"1956-03-20"`.
    pub floor: String,
    /// Day-precision upper horizon, e.g. `"2026-06-01"`.
    pub cutoff: String,
    pub before_window_years: f64,
    pub approx_slack_days: ApproxSlackDays,
}

/// Precision classification of one resolved date edge.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Precision {
    Day,
    Month,
    Year,
    Approx,
    Before,
    After,
    Unknown,
}

/// Status describing what is known about an interval's end.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum IntervalStatus {
    Ended,
    Ongoing,
    LastVerified,
    Unknown,
}

/// One resolved date edge: the UTC epoch millisecond range a token stands for,
/// plus its precision label.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DateEdge {
    pub earliest: i64,
    pub latest: i64,
    pub precision: Precision,
}

/// Authored start and end tokens preserved verbatim alongside a resolved interval.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawInterval {
    pub start: Option<String>,
    pub end: Option<String>,
}

/// Options controlling [`TimeModel::resolve_interval`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveOptions {
    #[serde(default)]
    pub allow_envelope_trim: bool,
}

/// Resolved interval carrying certainty core, outer envelope, status, and raw tokens.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedInterval {
    pub start_earliest: i64,
    pub start_latest: i64,
    pub end_earliest: Option<i64>,
    pub end_latest: Option<i64>,
    pub start_precision: Precision,
    pub end_precision: Precision,
    pub status: IntervalStatus,
    /// Latest instant at which the interval is positively observed active.
    pub last_observed: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trimmed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_clamped: Option<bool>,
    pub raw: RawInterval,
}

/// Errors produced by [`TimeModel`] construction, date parsing, and interval resolution.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TimeError {
    UnparseableToken {
        token: String,
    },
    InvalidMonth {
        token: String,
    },
    InvalidCalendarDate {
        token: String,
    },
    FloorAndCutoffNotDayPrecision,
    NonPositiveBeforeWindowYears,
    NonPositiveApproxSlackDays,
    EndsBeforeStart {
        start: Option<String>,
        end: Option<String>,
    },
}

impl fmt::Display for TimeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnparseableToken { token } => write!(f, "Unparseable date token: \"{token}\""),
            Self::InvalidMonth { token } => write!(f, "Invalid month in \"{token}\""),
            Self::InvalidCalendarDate { token } => write!(f, "Invalid calendar date: \"{token}\""),
            Self::FloorAndCutoffNotDayPrecision => {
                f.write_str("time parameters: floor and cutoff must be day-precision dates")
            }
            Self::NonPositiveBeforeWindowYears => {
                f.write_str("time parameters: beforeWindowYears must be positive")
            }
            Self::NonPositiveApproxSlackDays => {
                f.write_str("time parameters: approxSlackDays must be positive")
            }
            Self::EndsBeforeStart { start, end } => {
                let s = start.as_deref().unwrap_or("null");
                let e = end.as_deref().unwrap_or("null");
                write!(
                    f,
                    "Interval ends before it begins: start=\"{s}\" end=\"{e}\""
                )
            }
        }
    }
}

impl std::error::Error for TimeError {}

/// Self-contained, pure time model holding deployment floor, cutoff, window, and slack.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct TimeModel {
    floor: i64,
    cutoff: i64,
    before_window_years: f64,
    before_window_ms: f64,
    approx_slack_days: ApproxSlackDays,
}

impl TimeModel {
    /// Build one self-contained time model, validating parameters identically to `createTime`.
    pub fn new(params: &TimeParameters) -> Result<Self, TimeError> {
        let floor_edge = parse_bare(&params.floor)?;
        let cutoff_edge = parse_bare(&params.cutoff)?;
        if floor_edge.precision != Precision::Day || cutoff_edge.precision != Precision::Day {
            return Err(TimeError::FloorAndCutoffNotDayPrecision);
        }
        if params.before_window_years.is_nan() || params.before_window_years <= 0.0 {
            return Err(TimeError::NonPositiveBeforeWindowYears);
        }
        if params.approx_slack_days.year.is_nan()
            || params.approx_slack_days.year <= 0.0
            || params.approx_slack_days.month.is_nan()
            || params.approx_slack_days.month <= 0.0
        {
            return Err(TimeError::NonPositiveApproxSlackDays);
        }

        Ok(Self {
            floor: floor_edge.earliest,
            cutoff: cutoff_edge.latest,
            before_window_years: params.before_window_years,
            before_window_ms: params.before_window_years * MS_PER_YEAR,
            approx_slack_days: params.approx_slack_days,
        })
    }

    /// Dataset cutoff instant (UTC midnight ms of the day-precision cutoff date).
    pub const fn cutoff(&self) -> i64 {
        self.cutoff
    }

    /// Dataset floor instant (UTC midnight ms of the day-precision floor date).
    pub const fn floor(&self) -> i64 {
        self.floor
    }

    /// Configured window in years for `<=` and `>=` bounds.
    pub const fn before_window_years(&self) -> f64 {
        self.before_window_years
    }

    /// Configured slack in days for `~` approximate bounds.
    pub const fn approx_slack_days(&self) -> ApproxSlackDays {
        self.approx_slack_days
    }

    /// Parse one date token into a `DateEdge`.
    pub fn parse_date_edge(&self, input: &str) -> Result<DateEdge, TimeError> {
        let token = trim_js(input);
        if token == "?" || token.is_empty() {
            return Ok(DateEdge {
                earliest: self.floor,
                latest: self.cutoff,
                precision: Precision::Unknown,
            });
        }
        if let Some(rest) = token.strip_prefix('~') {
            let base = parse_bare(trim_js(rest))?;
            let slack = if base.precision == Precision::Year {
                self.approx_slack_days.year
            } else {
                self.approx_slack_days.month
            };
            let ms = slack * (MS_PER_DAY as f64);
            let earliest = ((base.earliest as f64) - ms).round() as i64;
            let latest = ((base.latest as f64) + ms).round() as i64;
            return Ok(DateEdge {
                earliest,
                latest,
                precision: Precision::Approx,
            });
        }
        if let Some(rest) = token.strip_prefix("<=") {
            let base = parse_bare(trim_js(rest))?;
            let earliest = ((base.latest as f64) - self.before_window_ms)
                .max(self.floor as f64)
                .round() as i64;
            return Ok(DateEdge {
                earliest,
                latest: base.latest,
                precision: Precision::Before,
            });
        }
        if let Some(rest) = token.strip_prefix(">=") {
            let base = parse_bare(trim_js(rest))?;
            let latest = ((base.earliest as f64) + self.before_window_ms)
                .min(self.cutoff as f64)
                .round() as i64;
            return Ok(DateEdge {
                earliest: base.earliest,
                latest,
                precision: Precision::After,
            });
        }
        parse_bare(token)
    }

    /// Resolve a start and end token pair into a [`ResolvedInterval`].
    pub fn resolve_interval(
        &self,
        start: Option<&str>,
        end: Option<&str>,
        opts: ResolveOptions,
    ) -> Result<ResolvedInterval, TimeError> {
        let raw_start = start.map(str::to_string);
        let raw_end = end.map(str::to_string);
        let mut trimmed = false;
        let mut start_clamped = false;

        let mut start_edge = match start {
            Some(s) if !s.is_empty() => self.parse_date_edge(s)?,
            _ => DateEdge {
                earliest: self.floor,
                latest: self.cutoff,
                precision: Precision::Unknown,
            },
        };

        let end_str = end.unwrap_or("?");
        let token = trim_js(end_str);

        let mut end_earliest: Option<i64>;
        let end_latest: Option<i64>;
        let end_precision: Precision;
        let status: IntervalStatus;
        let observed: Option<i64>;

        if token == "ongoing" {
            end_earliest = None;
            end_latest = None;
            end_precision = Precision::After;
            status = IntervalStatus::Ongoing;
            observed = None;
        } else if let Some(rest) = token.strip_prefix("verified:") {
            let at = self.parse_date_edge(rest)?;
            // Month-only observation: certainty at the month midpoint, not its last day.
            // Use div_euclid(2) on i128 so negative pre-1970 timestamps match JS Math.floor.
            let instant = if at.precision == Precision::Month {
                ((at.earliest as i128 + at.latest as i128).div_euclid(2)) as i64
            } else {
                at.latest
            };
            end_earliest = Some(at.latest.min(self.cutoff));
            end_latest = Some(self.cutoff);
            end_precision = at.precision;
            status = IntervalStatus::LastVerified;
            observed = Some(instant.min(self.cutoff));
        } else if token == "?" {
            end_earliest = None;
            end_latest = Some(self.cutoff);
            end_precision = Precision::Unknown;
            status = IntervalStatus::Unknown;
            observed = None;
        } else {
            let e = self.parse_date_edge(token)?;
            end_earliest = Some(e.earliest);
            end_latest = Some(e.latest);
            end_precision = e.precision;
            status = IntervalStatus::Ended;
            observed = Some(e.earliest);
        }

        if !opts.allow_envelope_trim {
            if let Some(el) = end_latest {
                if el < start_edge.earliest {
                    return Err(TimeError::EndsBeforeStart {
                        start: raw_start,
                        end: raw_end,
                    });
                }
                if start_edge.latest > el {
                    start_edge.latest = el;
                    start_clamped = true;
                }
            }
            if let Some(ee) = end_earliest {
                if ee < start_edge.latest {
                    end_earliest = Some(start_edge.latest);
                    trimmed = true;
                }
            }
        }

        let last_observed = match status {
            IntervalStatus::Ongoing => None,
            IntervalStatus::Unknown => Some(start_edge.latest),
            IntervalStatus::LastVerified => observed,
            IntervalStatus::Ended => end_earliest,
        };

        Ok(ResolvedInterval {
            start_earliest: start_edge.earliest,
            start_latest: start_edge.latest,
            end_earliest,
            end_latest,
            start_precision: start_edge.precision,
            end_precision,
            status,
            last_observed,
            trimmed: if trimmed { Some(true) } else { None },
            start_clamped: if start_clamped { Some(true) } else { None },
            raw: RawInterval {
                start: raw_start,
                end: raw_end,
            },
        })
    }

    /// Resolve an `ongoing` interval against its latest observation.
    pub fn apply_ongoing_observation(
        &self,
        iv: &ResolvedInterval,
        last_observation: Option<i64>,
    ) -> ResolvedInterval {
        if iv.status != IntervalStatus::Ongoing {
            return iv.clone();
        }
        let cutoff = self.cutoff;
        let threshold = cutoff.saturating_sub(ONGOING_CONFIRMATION_DAYS * MS_PER_DAY);
        if let Some(obs) = last_observation {
            if obs >= threshold {
                let mut next = iv.clone();
                next.last_observed = Some(obs.min(cutoff));
                return next;
            }
        }
        let obs_or_start = last_observation.unwrap_or(iv.start_latest);
        let observed = iv.start_latest.max(obs_or_start).min(cutoff);
        let mut next = iv.clone();
        next.status = IntervalStatus::LastVerified;
        next.end_earliest = Some(observed);
        next.end_latest = Some(cutoff);
        if next.end_precision == Precision::After {
            next.end_precision = Precision::Unknown;
        }
        next.last_observed = Some(observed);
        next
    }

    /// True when the interval is definitely active at `at` (inside the confident core).
    pub fn certainly_active(&self, iv: &ResolvedInterval, at: i64) -> bool {
        if at > self.cutoff {
            return false;
        }
        if at < iv.start_latest {
            return false;
        }
        let core_end = match (iv.end_earliest, iv.last_observed) {
            (Some(ee), Some(lo)) => Some(ee.min(lo)),
            (Some(ee), None) => Some(ee),
            (None, lo) => lo,
        };
        if let Some(ce) = core_end {
            if at > ce {
                return false;
            }
        }
        true
    }

    /// True when the interval may be active at `at` (inside the outer envelope).
    pub fn possibly_active(&self, iv: &ResolvedInterval, at: i64) -> bool {
        if at > self.cutoff {
            return false;
        }
        if at < iv.start_earliest {
            return false;
        }
        if let Some(el) = iv.end_latest {
            if at > el {
                return false;
            }
        }
        true
    }

    /// Mean duration in tropical years between midpoint of start and midpoint of end (or cutoff).
    pub fn duration_years(&self, iv: &ResolvedInterval) -> f64 {
        let start_mid = (iv.start_earliest as f64 + iv.start_latest as f64) / 2.0;
        let end_mid = match (iv.end_earliest, iv.end_latest) {
            (Some(ee), Some(el)) => (ee as f64 + el as f64) / 2.0,
            _ => self.cutoff as f64,
        };
        let years = (end_mid - start_mid) / MS_PER_YEAR;
        if years > 0.0 {
            years
        } else {
            0.0
        }
    }

    /// Clamp an interval whose `end_latest` exceeds `cutoff` back to `cutoff`,
    /// matching `src/engine.ts` lines 883-899 verbatim.
    pub fn clamp_to_cutoff(&self, iv: &ResolvedInterval) -> ResolvedInterval {
        let Some(el) = iv.end_latest else {
            return iv.clone();
        };
        if el <= self.cutoff {
            return iv.clone();
        }
        let end_latest = self.cutoff;
        let end_earliest = iv.end_earliest.map(|ee| ee.min(end_latest));
        let start_latest = if iv.start_latest > end_latest {
            end_latest
        } else {
            iv.start_latest
        };
        let start_clamped = iv.start_clamped == Some(true) || start_latest < iv.start_latest;
        let last_observed = iv.last_observed.map(|lo| lo.min(end_latest));
        ResolvedInterval {
            start_earliest: iv.start_earliest,
            start_latest,
            end_earliest,
            end_latest: Some(end_latest),
            start_precision: iv.start_precision,
            end_precision: iv.end_precision,
            status: iv.status,
            last_observed,
            trimmed: Some(true),
            start_clamped: Some(start_clamped),
            raw: iv.raw.clone(),
        }
    }
}

/// Match ECMAScript `String.prototype.trim()` whitespace (including U+FEFF BOM).
fn trim_js(s: &str) -> &str {
    s.trim_matches(|c: char| c.is_whitespace() || c == '\u{FEFF}')
}

const fn parse_ascii_digit(b: u8) -> Option<u32> {
    if b >= b'0' && b <= b'9' {
        Some((b - b'0') as u32)
    } else {
        None
    }
}

const fn parse_2_digits(a: u8, b: u8) -> Option<u32> {
    match (parse_ascii_digit(a), parse_ascii_digit(b)) {
        (Some(d0), Some(d1)) => Some(d0 * 10 + d1),
        _ => None,
    }
}

const fn parse_4_digits(a: u8, b: u8, c: u8, d: u8) -> Option<u32> {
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

/// ECMAScript `Date.UTC` maps integer years `0..=99` to `1900 + year`.
const fn ecmascript_year(y: i64) -> i64 {
    if y >= 0 && y <= 99 {
        y + 1900
    } else {
        y
    }
}

const fn is_leap_year(y: i64) -> bool {
    (y % 4 == 0 && y % 100 != 0) || (y % 400 == 0)
}

const fn days_in_month(y: i64, m: u8) -> u8 {
    match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if is_leap_year(y) {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

/// Howard Hinnant's proleptic Gregorian `days_from_civil` algorithm.
/// Returns days since 1970-01-01 for a valid `(year, month 1..=12, day 1..=31)`.
const fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400; // [0, 399]
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1; // [0, 365]
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy; // [0, 146096]
    era * 146_097 + doe - 719_468
}

const fn date_utc_ms_proleptic(y: i64, m: u8, d: u8, hour: i64, min: i64, sec: i64) -> i64 {
    let days = days_from_civil(y, m as i64, d as i64);
    let secs = days * 86_400 + hour * 3_600 + min * 60 + sec;
    secs * 1_000
}

const fn start_of_year(y: i64) -> i64 {
    date_utc_ms_proleptic(ecmascript_year(y), 1, 1, 0, 0, 0)
}

const fn end_of_year(y: i64) -> i64 {
    date_utc_ms_proleptic(ecmascript_year(y), 12, 31, 23, 59, 59)
}

const fn start_of_month(y: i64, m: u8) -> i64 {
    date_utc_ms_proleptic(ecmascript_year(y), m, 1, 0, 0, 0)
}

const fn end_of_month(y: i64, m: u8) -> i64 {
    let ey = ecmascript_year(y);
    let last_day = days_in_month(ey, m);
    date_utc_ms_proleptic(ey, m, last_day, 23, 59, 59)
}

fn parse_bare(token: &str) -> Result<DateEdge, TimeError> {
    let bytes = token.as_bytes();
    match *bytes {
        [y0, y1, y2, y3] => {
            let Some(year_u) = parse_4_digits(y0, y1, y2, y3) else {
                return Err(TimeError::UnparseableToken {
                    token: token.to_string(),
                });
            };
            let year = year_u as i64;
            Ok(DateEdge {
                earliest: start_of_year(year),
                latest: end_of_year(year),
                precision: Precision::Year,
            })
        }
        [y0, y1, y2, y3, b'-', m0, m1] => {
            let (Some(year_u), Some(mo_u)) =
                (parse_4_digits(y0, y1, y2, y3), parse_2_digits(m0, m1))
            else {
                return Err(TimeError::UnparseableToken {
                    token: token.to_string(),
                });
            };
            if !(1..=12).contains(&mo_u) {
                return Err(TimeError::InvalidMonth {
                    token: token.to_string(),
                });
            }
            let year = year_u as i64;
            let mo = mo_u as u8;
            Ok(DateEdge {
                earliest: start_of_month(year, mo),
                latest: end_of_month(year, mo),
                precision: Precision::Month,
            })
        }
        [y0, y1, y2, y3, b'-', m0, m1, b'-', d0, d1] => {
            let (Some(year_u), Some(mo_u), Some(da_u)) = (
                parse_4_digits(y0, y1, y2, y3),
                parse_2_digits(m0, m1),
                parse_2_digits(d0, d1),
            ) else {
                return Err(TimeError::UnparseableToken {
                    token: token.to_string(),
                });
            };
            if !(1..=12).contains(&mo_u) {
                return Err(TimeError::InvalidMonth {
                    token: token.to_string(),
                });
            }
            let year = year_u as i64;
            let eff_year = ecmascript_year(year);
            let mo = mo_u as u8;
            let da = da_u as u8;
            if eff_year != year || da == 0 || da > days_in_month(eff_year, mo) {
                return Err(TimeError::InvalidCalendarDate {
                    token: token.to_string(),
                });
            }
            let t = date_utc_ms_proleptic(eff_year, mo, da, 0, 0, 0);
            Ok(DateEdge {
                earliest: t,
                latest: t,
                precision: Precision::Day,
            })
        }
        _ => Err(TimeError::UnparseableToken {
            token: token.to_string(),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;
    use std::collections::BTreeSet;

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

    fn utc(y: i64, m: u8, d: u8) -> i64 {
        date_utc_ms_proleptic(y, m, d, 0, 0, 0)
    }

    fn utc_hms(y: i64, m: u8, d: u8, h: i64, min: i64, s: i64) -> i64 {
        date_utc_ms_proleptic(y, m, d, h, min, s)
    }

    #[test]
    fn exact_interval_from_test_time() {
        let time = TimeModel::new(&ruritania_params()).unwrap();
        let iv = time
            .resolve_interval(
                Some("2020-01-01"),
                Some("2020-12-31"),
                ResolveOptions::default(),
            )
            .unwrap();
        assert!(time.certainly_active(&iv, utc(2020, 6, 15)));
        assert!(time.possibly_active(&iv, utc(2020, 6, 15)));
        assert!(!time.certainly_active(&iv, utc(2019, 1, 1)));
        assert!(!time.possibly_active(&iv, utc(2019, 1, 1)));
    }

    #[test]
    fn approx_ongoing_verified_before_from_test_time() {
        let time = TimeModel::new(&ruritania_params()).unwrap();

        let approx = time
            .resolve_interval(Some("~2020"), Some("2021-01-01"), ResolveOptions::default())
            .unwrap();
        assert_eq!(approx.start_precision, Precision::Approx);

        let ongoing = time
            .resolve_interval(
                Some("2022-01-01"),
                Some("ongoing"),
                ResolveOptions::default(),
            )
            .unwrap();
        assert_eq!(ongoing.end_earliest, None);
        assert_eq!(ongoing.end_latest, None);
        assert_eq!(ongoing.end_precision, Precision::After);
        assert_eq!(ongoing.status, IntervalStatus::Ongoing);
        assert_eq!(ongoing.last_observed, None);

        let verified = time
            .resolve_interval(
                Some("2020-01-01"),
                Some("verified:2024-06"),
                ResolveOptions::default(),
            )
            .unwrap();
        assert_eq!(verified.status, IntervalStatus::LastVerified);
        assert!(verified.last_observed.is_some());

        let bw = time
            .resolve_interval(
                Some("<=2020-06"),
                Some("2020-06-15"),
                ResolveOptions::default(),
            )
            .unwrap();
        assert_eq!(bw.start_precision, Precision::Before);
    }

    #[test]
    fn unknown_end_from_test_time() {
        let time = TimeModel::new(&ruritania_params()).unwrap();
        let unknown = time
            .resolve_interval(Some("2020-01-01"), Some("?"), ResolveOptions::default())
            .unwrap();
        let past_cutoff = time.cutoff() + MS_PER_DAY;
        assert!(!time.certainly_active(&unknown, past_cutoff));
        assert!(
            !time.certainly_active(&unknown, past_cutoff)
                || time.possibly_active(&unknown, past_cutoff)
        );
        assert_eq!(unknown.last_observed, Some(unknown.start_latest));

        // Omitted end (None) resolves identically to Some("?") except for raw.end.
        let omitted = time
            .resolve_interval(Some("2020-01-01"), None, ResolveOptions::default())
            .unwrap();
        assert_eq!(omitted.status, IntervalStatus::Unknown);
        assert_eq!(omitted.end_earliest, None);
        assert_eq!(omitted.end_latest, Some(time.cutoff()));
        assert_eq!(omitted.raw.end, None);
    }

    #[test]
    fn month_only_observation_and_pre1970_midpoint() {
        let time = TimeModel::new(&ruritania_params()).unwrap();
        let month_verified = time
            .resolve_interval(
                Some("2019-01-01"),
                Some("verified:2020-06"),
                ResolveOptions::default(),
            )
            .unwrap();
        let month_mid = ((utc(2020, 6, 1) as i128 + utc_hms(2020, 6, 30, 23, 59, 59) as i128)
            .div_euclid(2)) as i64;
        assert!(time.certainly_active(&month_verified, month_mid));
        assert!(!time.certainly_active(&month_verified, utc_hms(2020, 6, 30, 23, 59, 59)));

        // Pre-1970 negative timestamps: Math.floor((earliest + latest) / 2) == div_euclid(2).
        let pre1970 = time
            .resolve_interval(
                Some("1950-01-01"),
                Some("verified:1956-02"),
                ResolveOptions::default(),
            )
            .unwrap();
        let start_feb_1956 = utc(1956, 2, 1);
        let end_feb_1956 = utc_hms(1956, 2, 29, 23, 59, 59);
        let expected_mid = ((start_feb_1956 as i128 + end_feb_1956 as i128).div_euclid(2)) as i64;
        assert!(expected_mid < 0);
        assert_eq!(pre1970.last_observed, Some(expected_mid));
        assert!(time.certainly_active(&pre1970, expected_mid));
        assert!(!time.certainly_active(&pre1970, expected_mid + 1));

        // Verify negative odd sum div_euclid matches Math.floor(-3 / 2) == -2 (not -1).
        assert_eq!((-3_i128).div_euclid(2), -2);
    }

    #[test]
    fn ongoing_confirmation_from_test_time() {
        let time = TimeModel::new(&ruritania_params()).unwrap();
        let base = time
            .resolve_interval(
                Some("2022-01-01"),
                Some("ongoing"),
                ResolveOptions::default(),
            )
            .unwrap();

        let confirmed =
            time.apply_ongoing_observation(&base, Some(time.cutoff() - 10 * MS_PER_DAY));
        assert_eq!(confirmed.status, IntervalStatus::Ongoing);
        assert!(!time.certainly_active(&confirmed, time.cutoff()));

        let edge = time.apply_ongoing_observation(
            &base,
            Some(time.cutoff() - (ONGOING_CONFIRMATION_DAYS - 1) * MS_PER_DAY),
        );
        assert_eq!(edge.status, IntervalStatus::Ongoing);

        // Exact inclusive boundary: cutoff - 90 days stays ongoing; 1 ms older downgrades.
        let exact_boundary = time.apply_ongoing_observation(
            &base,
            Some(time.cutoff() - ONGOING_CONFIRMATION_DAYS * MS_PER_DAY),
        );
        assert_eq!(exact_boundary.status, IntervalStatus::Ongoing);
        let just_outside = time.apply_ongoing_observation(
            &base,
            Some(time.cutoff() - ONGOING_CONFIRMATION_DAYS * MS_PER_DAY - 1),
        );
        assert_eq!(just_outside.status, IntervalStatus::LastVerified);

        let stale = time.apply_ongoing_observation(&base, Some(utc(2024, 1, 1)));
        assert_eq!(stale.status, IntervalStatus::LastVerified);
        assert!(time.certainly_active(&stale, utc(2024, 1, 1)));
        assert!(!time.certainly_active(&stale, utc(2025, 1, 1)));

        // Non-ongoing intervals are returned unchanged.
        let ended = time
            .resolve_interval(
                Some("2020-01-01"),
                Some("2021-01-01"),
                ResolveOptions::default(),
            )
            .unwrap();
        assert_eq!(
            time.apply_ongoing_observation(&ended, Some(utc(2025, 1, 1))),
            ended
        );
    }

    #[test]
    fn envelope_trim_from_test_time() {
        let time = TimeModel::new(&ruritania_params()).unwrap();
        let err = time
            .resolve_interval(
                Some("2020-06-01"),
                Some("2020-01-01"),
                ResolveOptions::default(),
            )
            .unwrap_err();
        assert_eq!(
            err.to_string(),
            "Interval ends before it begins: start=\"2020-06-01\" end=\"2020-01-01\""
        );

        let trimmed = time
            .resolve_interval(
                Some("2020-06-01"),
                Some("2020-01-01"),
                ResolveOptions {
                    allow_envelope_trim: true,
                },
            )
            .unwrap();
        assert_eq!(trimmed.start_latest, utc(2020, 6, 1));
        assert!(trimmed.end_latest.unwrap() < trimmed.start_earliest);
        assert_eq!(trimmed.trimmed, None);
        assert_eq!(trimmed.start_clamped, None);
    }

    #[test]
    fn generated_sweep_from_test_time() {
        let time = TimeModel::new(&ruritania_params()).unwrap();
        let starts = [
            "2018-06-01",
            "2018-06",
            "2018",
            "~2017",
            "~2017-06",
            "<=2018-06",
            ">=1984",
            "?",
        ];
        let ends = [
            "2020-06-01",
            "2020-06",
            "2020",
            "~2020",
            "ongoing",
            "verified:2020-06",
            "verified:2020-06-15",
            "?",
        ];
        let mut queries = BTreeSet::new();
        for t in [time.floor(), time.cutoff()] {
            queries.insert(t - MS_PER_DAY);
            queries.insert(t);
            queries.insert(t + MS_PER_DAY);
        }
        for q in [
            utc(2020, 2, 29),
            utc(2024, 2, 29),
            utc(2017, 1, 1),
            utc(2018, 6, 15),
            utc(2020, 6, 15),
            utc(2021, 6, 15),
        ] {
            queries.insert(q);
        }

        let mut pool = Vec::with_capacity(starts.len() * ends.len());
        for s in starts {
            for e in ends {
                pool.push((s, e));
            }
        }

        let mut seed: i32 = 20260910;
        let mut next_rand = || -> f64 {
            seed = seed.wrapping_mul(1103515245).wrapping_add(12345) & 0x7fff_ffff;
            (seed as f64) / (0x7fff_ffff_u32 as f64)
        };

        for i in 0..1000 {
            let idx = if i < pool.len() {
                i
            } else {
                (next_rand() * (pool.len() as f64)).floor() as usize
            };
            let (s, e) = pool[idx];
            let Ok(iv) = time.resolve_interval(Some(s), Some(e), ResolveOptions::default()) else {
                continue;
            };
            assert!(iv.start_earliest <= iv.start_latest, "ordering {s}/{e}");
            if let (Some(ee), Some(el)) = (iv.end_earliest, iv.end_latest) {
                assert!(ee <= el, "end ordering {s}/{e}");
            }
            for &t in &queries {
                assert!(
                    !time.certainly_active(&iv, t) || time.possibly_active(&iv, t),
                    "certain without possible {s}/{e} @ {t}"
                );
                assert!(
                    !time.certainly_active(&iv, time.cutoff() + 1)
                        && !time.possibly_active(&iv, time.cutoff() + 1),
                    "assertion past cutoff {s}/{e}"
                );
            }
        }
    }

    #[test]
    fn two_isolated_models_from_test_two_engines() {
        let later = TimeModel::new(&ruritania_params()).unwrap();
        let earlier = TimeModel::new(&TimeParameters {
            cutoff: "2024-01-01".to_string(),
            ..ruritania_params()
        })
        .unwrap();

        let at = utc(2025, 6, 1);
        let iv_later = later
            .resolve_interval(
                Some("2022-01-01"),
                Some("ongoing"),
                ResolveOptions::default(),
            )
            .unwrap();
        let iv_earlier = earlier
            .resolve_interval(
                Some("2022-01-01"),
                Some("ongoing"),
                ResolveOptions::default(),
            )
            .unwrap();

        assert!(later.certainly_active(&iv_later, at));
        assert!(!earlier.certainly_active(&iv_earlier, at));
        assert!(later.duration_years(&iv_later) > earlier.duration_years(&iv_earlier) + 2.0);
        assert_eq!(later.cutoff(), utc(2026, 6, 1));
        assert_eq!(earlier.cutoff(), utc(2024, 1, 1));

        let old_floor = TimeModel::new(&TimeParameters {
            floor: "1900-01-01".to_string(),
            ..ruritania_params()
        })
        .unwrap();
        let new_floor = TimeModel::new(&TimeParameters {
            floor: "1956-03-20".to_string(),
            ..ruritania_params()
        })
        .unwrap();
        assert_eq!(
            old_floor.parse_date_edge("?").unwrap().earliest,
            utc(1900, 1, 1)
        );
        assert_eq!(
            new_floor.parse_date_edge("?").unwrap().earliest,
            utc(1956, 3, 20)
        );
    }

    #[test]
    fn calendar_edge_cases_and_v8_parity() {
        let time = TimeModel::new(&ruritania_params()).unwrap();

        assert_eq!(time.floor(), -2_208_988_800_000);
        assert_eq!(time.cutoff(), 1_780_272_000_000);

        // 1900: century non-leap year
        assert_eq!(
            time.parse_date_edge("1900-02").unwrap(),
            DateEdge {
                earliest: -2_206_310_400_000,
                latest: -2_203_891_201_000,
                precision: Precision::Month,
            }
        );
        assert_eq!(
            time.parse_date_edge("1900-02-28").unwrap().earliest,
            -2_203_977_600_000
        );
        assert_eq!(
            time.parse_date_edge("1900-02-29").unwrap_err().to_string(),
            "Invalid calendar date: \"1900-02-29\""
        );

        // 1956: pre-1970 leap year
        assert_eq!(
            time.parse_date_edge("1956-02-29").unwrap().earliest,
            -436_752_000_000
        );
        assert_eq!(
            time.parse_date_edge("1956-03-20").unwrap().earliest,
            -435_024_000_000
        );

        // 2000: 400-year leap year
        assert_eq!(
            time.parse_date_edge("2000-02").unwrap(),
            DateEdge {
                earliest: 949_363_200_000,
                latest: 951_868_799_000,
                precision: Precision::Month,
            }
        );
        assert_eq!(
            time.parse_date_edge("2000-02-29").unwrap().earliest,
            951_782_400_000
        );

        // 2020 & 2024: standard leap years
        assert_eq!(
            time.parse_date_edge("2020-02-29").unwrap().earliest,
            1_582_934_400_000
        );
        assert_eq!(
            time.parse_date_edge("2024-02-29").unwrap().earliest,
            1_709_164_800_000
        );

        // 2100: century non-leap year
        assert_eq!(
            time.parse_date_edge("2100-02").unwrap(),
            DateEdge {
                earliest: 4_105_123_200_000,
                latest: 4_107_542_399_000,
                precision: Precision::Month,
            }
        );
        assert_eq!(
            time.parse_date_edge("2100-02-28").unwrap().earliest,
            4_107_456_000_000
        );
        assert_eq!(
            time.parse_date_edge("2100-02-29").unwrap_err().to_string(),
            "Invalid calendar date: \"2100-02-29\""
        );

        // End of year uses 23:59:59.000 UTC (not .999).
        assert_eq!(
            time.parse_date_edge("2020").unwrap().latest,
            1_609_459_199_000
        );
    }

    #[test]
    fn subtle_js_parity_edges_and_errors() {
        let time = TimeModel::new(&ruritania_params()).unwrap();

        // Parameter errors
        assert_eq!(
            TimeModel::new(&TimeParameters {
                floor: "1900".to_string(),
                ..ruritania_params()
            })
            .unwrap_err()
            .to_string(),
            "time parameters: floor and cutoff must be day-precision dates"
        );
        assert_eq!(
            TimeModel::new(&TimeParameters {
                cutoff: "2026-06".to_string(),
                ..ruritania_params()
            })
            .unwrap_err()
            .to_string(),
            "time parameters: floor and cutoff must be day-precision dates"
        );
        assert_eq!(
            TimeModel::new(&TimeParameters {
                floor: "1900-01-01\n".to_string(),
                ..ruritania_params()
            })
            .unwrap_err()
            .to_string(),
            "Unparseable date token: \"1900-01-01\n\""
        );
        assert_eq!(
            TimeModel::new(&TimeParameters {
                before_window_years: 0.0,
                ..ruritania_params()
            })
            .unwrap_err()
            .to_string(),
            "time parameters: beforeWindowYears must be positive"
        );
        assert_eq!(
            TimeModel::new(&TimeParameters {
                before_window_years: f64::NAN,
                ..ruritania_params()
            })
            .unwrap_err()
            .to_string(),
            "time parameters: beforeWindowYears must be positive"
        );
        assert_eq!(
            TimeModel::new(&TimeParameters {
                approx_slack_days: ApproxSlackDays {
                    year: 365.0,
                    month: 0.0,
                },
                ..ruritania_params()
            })
            .unwrap_err()
            .to_string(),
            "time parameters: approxSlackDays must be positive"
        );

        // Token errors
        assert_eq!(
            time.parse_date_edge("2020-6").unwrap_err().to_string(),
            "Unparseable date token: \"2020-6\""
        );
        assert_eq!(
            time.parse_date_edge("2020-00").unwrap_err().to_string(),
            "Invalid month in \"2020-00\""
        );
        assert_eq!(
            time.parse_date_edge("2020-13-01").unwrap_err().to_string(),
            "Invalid month in \"2020-13-01\""
        );
        assert_eq!(
            time.parse_date_edge("2020-06-31").unwrap_err().to_string(),
            "Invalid calendar date: \"2020-06-31\""
        );
        assert_eq!(
            time.parse_date_edge("~?").unwrap_err().to_string(),
            "Unparseable date token: \"?\""
        );

        // Interval error with None (null) raw token
        assert_eq!(
            time.resolve_interval(Some("2028-01-01"), None, ResolveOptions::default())
                .unwrap_err()
                .to_string(),
            "Interval ends before it begins: start=\"2028-01-01\" end=\"null\""
        );

        // Empty end string "" is NOT treated as "?" (unlike None); it parses as empty edge -> Ended + trimmed.
        let empty_end = time
            .resolve_interval(Some("2020-01-01"), Some(""), ResolveOptions::default())
            .unwrap();
        assert_eq!(empty_end.status, IntervalStatus::Ended);
        assert_eq!(empty_end.end_precision, Precision::Unknown);
        assert_eq!(empty_end.end_earliest, Some(utc(2020, 1, 1)));
        assert_eq!(empty_end.end_latest, Some(time.cutoff()));
        assert_eq!(empty_end.trimmed, Some(true));
        assert_eq!(empty_end.raw.end, Some(String::new()));

        // `~YYYY-MM-DD` falls back to month slack (`approx_slack_days.month`) matching JS.
        assert_eq!(
            time.parse_date_edge("~2020-06-15").unwrap(),
            DateEdge {
                earliest: 1_584_230_400_000,
                latest: 1_600_128_000_000,
                precision: Precision::Approx,
            }
        );

        // Whitespace and BOM trimming in parse_date_edge.
        assert_eq!(
            time.parse_date_edge("<= 2018-06\n").unwrap(),
            DateEdge {
                earliest: 1_277_947_583_000,
                latest: 1_530_403_199_000,
                precision: Precision::Before,
            }
        );

        // Overlapping start/end clamps both start_latest and end_earliest.
        let overlap = time
            .resolve_interval(Some("2020"), Some("2020-06"), ResolveOptions::default())
            .unwrap();
        assert_eq!(overlap.start_clamped, Some(true));
        assert_eq!(overlap.trimmed, Some(true));
        assert_eq!(overlap.start_latest, overlap.end_latest.unwrap());
        assert_eq!(overlap.end_earliest, Some(overlap.start_latest));
        assert_eq!(overlap.last_observed, overlap.end_earliest);
    }

    #[test]
    fn clamp_to_cutoff_and_serde_wire_format() {
        let time = TimeModel::new(&ruritania_params()).unwrap();

        // Matches `era:era-overrun` from `test/engine.ts` verbatim.
        let overrun = time
            .resolve_interval(
                Some("2004-06-01"),
                Some("~2026-06"),
                ResolveOptions::default(),
            )
            .unwrap();
        let clamped = time.clamp_to_cutoff(&overrun);
        let json = serde_json::to_string(&clamped).unwrap();
        assert_eq!(
            json,
            r#"{"startEarliest":1086048000000,"startLatest":1086048000000,"endEarliest":1772323200000,"endLatest":1780272000000,"startPrecision":"day","endPrecision":"approx","status":"ended","lastObserved":1772323200000,"trimmed":true,"startClamped":false,"raw":{"start":"2004-06-01","end":"~2026-06"}}"#
        );

        // When resolve_interval sets neither trimmed nor start_clamped, both keys are omitted.
        let plain = time
            .resolve_interval(
                Some("2020-01-01"),
                Some("2021-01-01"),
                ResolveOptions::default(),
            )
            .unwrap();
        let plain_json = serde_json::to_string(&plain).unwrap();
        assert!(!plain_json.contains("trimmed"));
        assert!(!plain_json.contains("startClamped"));

        // Round-trip deserialization preserves exact values.
        let decoded: ResolvedInterval = serde_json::from_str(&plain_json).unwrap();
        assert_eq!(decoded, plain);

        // Year-precision start overlapping cutoff clamps both start and end.
        let wide = time
            .resolve_interval(Some("2026"), Some("2030"), ResolveOptions::default())
            .unwrap();
        let wide_clamped = time.clamp_to_cutoff(&wide);
        assert_eq!(wide_clamped.end_latest, Some(time.cutoff()));
        assert_eq!(wide_clamped.start_latest, time.cutoff());
        assert_eq!(wide_clamped.trimmed, Some(true));
        assert_eq!(wide_clamped.start_clamped, Some(true));

        // Ongoing (end_latest == None) and already-within-cutoff intervals are untouched.
        let ongoing = time
            .resolve_interval(
                Some("2022-01-01"),
                Some("ongoing"),
                ResolveOptions::default(),
            )
            .unwrap();
        assert_eq!(time.clamp_to_cutoff(&ongoing), ongoing);
        assert_eq!(time.clamp_to_cutoff(&plain), plain);

        // Wire format for TimeParameters and IntervalStatus.
        let params_json = r#"{"floor":"1900-01-01","cutoff":"2026-06-01","beforeWindowYears":8,"approxSlackDays":{"year":365,"month":92}}"#;
        let parsed_params: TimeParameters = serde_json::from_str(params_json).unwrap();
        assert_eq!(parsed_params, ruritania_params());
        assert_eq!(
            serde_json::to_string(&IntervalStatus::LastVerified).unwrap(),
            "\"last-verified\""
        );
    }

    fn arb_date_in_range(min_year: i64, max_year: i64) -> impl Strategy<Value = (i64, u8, u8)> {
        (min_year..=max_year, 1u8..=12u8, 1u8..=31u8).prop_map(|(y, m, d)| {
            let clamped_d = d.min(days_in_month(y, m));
            (y, m, clamped_d)
        })
    }

    fn format_bare(y: i64, m: u8, d: u8, prec: u8) -> String {
        match prec % 3 {
            0 => format!("{y:04}"),
            1 => format!("{y:04}-{m:02}"),
            _ => format!("{y:04}-{m:02}-{d:02}"),
        }
    }

    fn arb_start_token() -> impl Strategy<Value = Option<String>> {
        prop_oneof![
            2 => Just(None),
            2 => Just(Some("?".to_string())),
            6 => (arb_date_in_range(1900, 2025), 0u8..6u8, 0u8..3u8).prop_map(|((y, m, d), kind, prec)| {
                let bare = format_bare(y, m, d, prec);
                match kind {
                    0 => Some(bare),
                    1 => Some(format!("~{}", format_bare(y, m, d, prec % 2))),
                    2 => Some(format!("<={}", format_bare(y.max(1901), m, d, prec))),
                    3 => Some(format!(">={}", format_bare(y.min(2025), m, d, prec))),
                    4 => Some(format!(" {bare} ")),
                    _ => Some(bare),
                }
            }),
        ]
    }

    fn arb_end_token() -> impl Strategy<Value = Option<String>> {
        prop_oneof![
            2 => Just(None),
            2 => Just(Some("?".to_string())),
            2 => Just(Some("ongoing".to_string())),
            6 => (arb_date_in_range(1900, 2025), 0u8..7u8, 0u8..3u8).prop_map(|((y, m, d), kind, prec)| {
                let bare = format_bare(y, m, d, prec);
                match kind {
                    0 => Some(bare),
                    1 => Some(format!("~{}", format_bare(y, m, d, prec % 2))),
                    2 => Some(format!("<={}", format_bare(y.max(1901), m, d, prec))),
                    3 => Some(format!(">={}", format_bare(y.min(2025), m, d, prec))),
                    4 => Some(format!("verified:{bare}")),
                    5 => Some(format!(" {bare} ")),
                    _ => Some(bare),
                }
            }),
        ]
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(1000))]

        #[test]
        fn prop_certain_implies_possible_and_cutoff_horizon(
            start in arb_start_token(),
            end in arb_end_token(),
            allow_trim in any::<bool>(),
            query_offset_days in -40_000i64..40_000i64,
            obs_offset_days in -2_000i64..500i64,
            obs_is_some in any::<bool>(),
        ) {
            let time = TimeModel::new(&ruritania_params()).unwrap();
            let opts = ResolveOptions { allow_envelope_trim: allow_trim };
            if let Ok(iv) = time.resolve_interval(start.as_deref(), end.as_deref(), opts) {
                let query_ts = utc(2000, 1, 1) + query_offset_days * MS_PER_DAY;
                let after_cutoff = time.cutoff() + 1 + query_offset_days.abs();

                prop_assert!(!time.certainly_active(&iv, after_cutoff));
                prop_assert!(!time.possibly_active(&iv, after_cutoff));
                prop_assert!(
                    !time.certainly_active(&iv, query_ts) || time.possibly_active(&iv, query_ts)
                );

                let obs = if obs_is_some {
                    Some(time.cutoff() + obs_offset_days * MS_PER_DAY)
                } else {
                    None
                };
                let settled = time.apply_ongoing_observation(&iv, obs);
                prop_assert!(
                    !time.certainly_active(&settled, query_ts) || time.possibly_active(&settled, query_ts)
                );
                prop_assert!(!time.certainly_active(&settled, after_cutoff));
                prop_assert!(!time.possibly_active(&settled, after_cutoff));
                if let Some(lo) = settled.last_observed {
                    // `apply_ongoing_observation` always clamps `last_observed` to `cutoff`,
                    // and non-trimmed intervals whose upper bound is at or before `cutoff`
                    // clamp `start_latest`/`end_earliest` to `end_latest <= cutoff`.
                    // Intervals with `allow_envelope_trim` or an explicit end envelope past
                    // `cutoff` (e.g. `~2025` extending to 2026-12-31) preserve raw bounds.
                    if iv.status == IntervalStatus::Ongoing
                        || (!allow_trim && iv.end_latest.is_some_and(|el| el <= time.cutoff()))
                    {
                        prop_assert!(lo <= time.cutoff());
                    }
                }
                prop_assert!(time.duration_years(&settled) >= 0.0);
            }
        }

        #[test]
        fn prop_arbitrary_ordered_interval_certain_implies_possible(
            cutoff_days in -30_000i64..30_000i64,
            s_early_days in -40_000i64..40_000i64,
            s_span in 0i64..5_000i64,
            e_early_days in -40_000i64..40_000i64,
            e_span in 0i64..5_000i64,
            has_end_early in any::<bool>(),
            has_end_late in any::<bool>(),
            last_obs_opt in prop::option::of(-45_000i64..45_000i64),
            query_ts in (-45_000i64 * MS_PER_DAY)..(45_000i64 * MS_PER_DAY),
        ) {
            let model = TimeModel {
                floor: -50_000 * MS_PER_DAY,
                cutoff: cutoff_days * MS_PER_DAY,
                before_window_years: 8.0,
                before_window_ms: 8.0 * MS_PER_YEAR,
                approx_slack_days: ApproxSlackDays { year: 365.0, month: 92.0 },
            };
            let s_early = s_early_days * MS_PER_DAY;
            let s_late = s_early + s_span * MS_PER_DAY;
            let e_early = e_early_days * MS_PER_DAY;
            let e_late = e_early + e_span * MS_PER_DAY;
            let iv = ResolvedInterval {
                start_earliest: s_early,
                start_latest: s_late,
                end_earliest: if has_end_early { Some(e_early) } else { None },
                end_latest: if has_end_late {
                    Some(if has_end_early { e_late } else { model.cutoff() })
                } else {
                    None
                },
                start_precision: Precision::Day,
                end_precision: Precision::Day,
                status: IntervalStatus::Ended,
                last_observed: last_obs_opt.map(|d| d * MS_PER_DAY),
                trimmed: None,
                start_clamped: None,
                raw: RawInterval::default(),
            };
            // When end_earliest is None (open certainty core), valid envelopes have
            // end_latest == None (ongoing) or end_latest >= cutoff (unknown).
            let valid_envelope = match (iv.end_earliest, iv.end_latest) {
                (Some(ee), Some(el)) => ee <= el,
                (None, Some(el)) => el >= model.cutoff(),
                _ => true,
            };
            prop_assume!(valid_envelope);
            prop_assert!(
                !model.certainly_active(&iv, query_ts) || model.possibly_active(&iv, query_ts)
            );
            let past = model.cutoff() + 1;
            prop_assert!(!model.certainly_active(&iv, past));
            prop_assert!(!model.possibly_active(&iv, past));
        }

        #[test]
        fn prop_calendar_days_roundtrip(
            (y, m, d) in arb_date_in_range(1900, 2100),
        ) {
            let time = TimeModel::new(&ruritania_params()).unwrap();
            let day_tok = format!("{y:04}-{m:02}-{d:02}");
            let edge = time.parse_date_edge(&day_tok).unwrap();
            prop_assert_eq!(edge.precision, Precision::Day);
            prop_assert_eq!(edge.earliest, edge.latest);

            let month_tok = format!("{y:04}-{m:02}");
            let month_edge = time.parse_date_edge(&month_tok).unwrap();
            prop_assert_eq!(month_edge.precision, Precision::Month);
            prop_assert!(month_edge.earliest <= edge.earliest);
            prop_assert!(edge.latest <= month_edge.latest);

            let year_tok = format!("{y:04}");
            let year_edge = time.parse_date_edge(&year_tok).unwrap();
            prop_assert_eq!(year_edge.precision, Precision::Year);
            prop_assert!(year_edge.earliest <= month_edge.earliest);
            prop_assert!(month_edge.latest <= year_edge.latest);
        }
    }
}
