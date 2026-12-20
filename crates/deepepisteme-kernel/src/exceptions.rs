//! kernel/exceptions: the dated escape register.
//!
//! A rule may be broken on purpose, by name and until a date. Two shapes:
//!
//!   ConvertedExceptions  what the schema-time envelope needs: which empty
//!                        source lists and which basis overrides are live.
//!                        Keys are `${kind}:${id}` and
//!                        `${kind}:${id}:${derived}>${authored}`.
//!   ExceptionRegister    the 1.0 register: source exceptions with an owner, a
//!                        deadline and a reason, plus basis overrides.
//!                        [`convert_register`] takes one and converts it once
//!                        per call.
//!
//! Both are values, passed in rather than installed, so two engines cannot
//! see each other's escapes. Conversion is a pure function of the register
//! and the cutoff: no clock is read anywhere.
//!
//! Expiry detail strings mirror `src/kernel/exceptions.ts` byte-for-byte,
//! including the `ISO_DAY` shape test: an `expires` of `"2026-02-30"` has the
//! ISO shape, so its detail is `"the deadline 2026-02-30 passed"` even though
//! it is not a calendar-valid date and therefore never live.

use std::collections::BTreeSet;
use std::str::FromStr;

use serde::{Deserialize, Serialize};

use crate::core::basis::{is_basis_upgrade, Basis};

const MS_PER_DAY: i64 = 86_400_000;
/// Milliseconds from the start of a day to its last millisecond
/// (`23:59:59.999`).
const END_OF_DAY_OFFSET_MS: i64 = 86_399_999;

// ---------------------------------------------------------------------------
// Calendar-valid ISO days
// ---------------------------------------------------------------------------

fn is_leap_year(year: i32) -> bool {
    (year % 4 == 0 && year % 100 != 0) || year % 400 == 0
}

fn days_in_month(year: i32, month: u8) -> u8 {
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

/// The `ISO_DAY` shape test from `src/kernel/exceptions.ts`:
/// `^\d{4}-\d{2}-\d{2}$` with ASCII digits. Shape only -- `"2026-02-30"`
/// passes this test while not being a calendar-valid date.
fn is_iso_day_shape(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 10 {
        return false;
    }
    for &index in &[4_usize, 7_usize] {
        if bytes.get(index) != Some(&b'-') {
            return false;
        }
    }
    for &index in &[0_usize, 1, 2, 3, 5, 6, 8, 9] {
        match bytes.get(index) {
            Some(byte) if byte.is_ascii_digit() => {}
            _ => return false,
        }
    }
    true
}

/// Parse a calendar-valid ISO day `YYYY-MM-DD` into `(year, month, day)`.
///
/// The shape must be exactly `^\d{4}-\d{2}-\d{2}$` (ASCII digits), the year
/// must lie in `0001..=9999`, the month in `1..=12`, and the day must exist
/// in that month of that year under proleptic Gregorian leap rules -- so
/// `"2026-02-29"` and `"1900-02-29"` are rejected while `"2000-02-29"` and
/// `"2024-02-29"` parse.
pub fn parse_iso_day(value: &str) -> Option<(i32, u8, u8)> {
    let bytes = value.as_bytes();
    if bytes.len() != 10 {
        return None;
    }
    if bytes.get(4) != Some(&b'-') || bytes.get(7) != Some(&b'-') {
        return None;
    }
    let digit = |index: usize| -> Option<i32> {
        bytes.get(index).and_then(|byte| {
            if byte.is_ascii_digit() {
                Some(i32::from(byte - b'0'))
            } else {
                None
            }
        })
    };
    let year = digit(0)? * 1000 + digit(1)? * 100 + digit(2)? * 10 + digit(3)?;
    let month_raw = digit(5)? * 10 + digit(6)?;
    let day_raw = digit(8)? * 10 + digit(9)?;

    if !(1..=9999).contains(&year) {
        return None;
    }
    let month = u8::try_from(month_raw).ok()?;
    let day = u8::try_from(day_raw).ok()?;
    if month == 0 || month > 12 {
        return None;
    }
    if day == 0 || day > days_in_month(year, month) {
        return None;
    }
    Some((year, month, day))
}

/// Howard Hinnant's `days_from_civil`: days from 1970-01-01 to
/// `year-month-day` in the proleptic Gregorian calendar.
fn days_from_civil(year: i32, month: u8, day: u8) -> i64 {
    let mut y = i64::from(year);
    let m = i64::from(month);
    let d = i64::from(day);
    if m <= 2 {
        y -= 1;
    }
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400; // [0, 399]
    let mp = if m > 2 { m - 3 } else { m + 9 }; // [0, 11]
    let doy = (153 * mp + 2) / 5 + d - 1; // [0, 365]
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy; // [0, 146096]
    era * 146_097 + doe - 719_468
}

/// The last millisecond of an ISO day: the UTC timestamp of
/// `YYYY-MM-DD 23:59:59.999`, matching JS
/// `Date.UTC(y, m - 1, d, 23, 59, 59, 999)` for years `0001..=9999`.
/// Returns `None` for text that is not a calendar-valid ISO day (the TS
/// `endOfDay` returns `NaN` there).
pub fn end_of_day_ms(value: &str) -> Option<i64> {
    let (year, month, day) = parse_iso_day(value)?;
    days_from_civil(year, month, day)
        .checked_mul(MS_PER_DAY)
        .and_then(|start| start.checked_add(END_OF_DAY_OFFSET_MS))
}

// ---------------------------------------------------------------------------
// Register types
// ---------------------------------------------------------------------------

/// One `sourceExceptions` entry: a record allowed to break its named rule
/// until `expires`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SourceExceptionEntry {
    pub rule: String,
    pub expires: String,
    pub reason: String,
}

/// One `basisOverrides` entry. `expires` is optional: an override with no
/// deadline never expires.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BasisOverrideEntry {
    pub reason: String,
    pub source: String,
    #[serde(default)]
    pub expires: Option<String>,
}

/// The dated escape register, as owned key/value pairs in register order.
/// (The TS register is a `Map`; a `Vec` of pairs keeps this crate free of
/// hash-iteration nondeterminism and preserves the register's own order.)
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExceptionRegister {
    #[serde(default, alias = "sourceExceptions")]
    pub source_exceptions: Vec<(String, SourceExceptionEntry)>,
    #[serde(default, alias = "basisOverrides")]
    pub basis_overrides: Vec<(String, BasisOverrideEntry)>,
}

/// The record an expired entry meant to excuse.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecordRef {
    pub kind: String,
    pub id: String,
}

/// One register entry that no longer counts, kept so the caller can report it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExpiredException {
    /// The register key.
    pub key: String,
    /// The register's rule name.
    pub rule: String,
    /// The rule id a finding should cite: V12, V25, V27, or V19 for an
    /// unknown name.
    #[serde(rename = "findingRule")]
    pub finding_rule: String,
    /// The record the entry meant to excuse, when the key names one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub record: Option<RecordRef>,
    /// Why it no longer counts: the deadline, or a key that is not a date.
    pub detail: String,
}

/// The converted register: the key sets the envelope reads, plus the entries
/// that died. The empty value is the `NO_EXCEPTIONS` equivalent.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConvertedExceptions {
    /// `${kind}:${id}` whose empty `sources` list is live.
    #[serde(rename = "emptySources")]
    pub empty_sources: BTreeSet<String>,
    /// `${kind}:${id}:${derived}>${authored}` overrides that are live.
    #[serde(rename = "basisOverrides")]
    pub basis_overrides: BTreeSet<String>,
    /// `${kind}:${id}` whose grade-A primary-source check is waived (V25).
    #[serde(rename = "gradeAPrimary")]
    pub grade_a_primary: BTreeSet<String>,
    /// Entries dropped because the deadline passed before the cutoff.
    pub expired: Vec<ExpiredException>,
}

/// The register's rule names for source exceptions. Serialises kebab-case:
/// `"no-source"`, `"grade-a-primary"`, `"basis-override"`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SourceExceptionRule {
    NoSource,
    GradeAPrimary,
    BasisOverride,
}

impl SourceExceptionRule {
    /// The serde / register spelling of the rule.
    pub const fn as_str(self) -> &'static str {
        match self {
            SourceExceptionRule::NoSource => "no-source",
            SourceExceptionRule::GradeAPrimary => "grade-a-primary",
            SourceExceptionRule::BasisOverride => "basis-override",
        }
    }

    /// Parse a register rule name; `None` for an unknown name.
    pub fn from_name(name: &str) -> Option<Self> {
        match name {
            "no-source" => Some(SourceExceptionRule::NoSource),
            "grade-a-primary" => Some(SourceExceptionRule::GradeAPrimary),
            "basis-override" => Some(SourceExceptionRule::BasisOverride),
            _ => None,
        }
    }
}

impl FromStr for SourceExceptionRule {
    type Err = ();

    fn from_str(name: &str) -> Result<Self, Self::Err> {
        Self::from_name(name).ok_or(())
    }
}

// ---------------------------------------------------------------------------
// Conversion
// ---------------------------------------------------------------------------

/// The `RULE_IDS` table from `src/kernel/exceptions.ts`.
fn finding_rule_for(rule: &str) -> &'static str {
    match rule {
        "no-source" => "V12",
        "grade-a-primary" => "V25",
        "basis-override" => "V27",
        _ => "V19",
    }
}

/// An entry is live while its deadline day has not ended before `cutoff`.
fn live(expires: &str, cutoff_ms: i64) -> bool {
    match end_of_day_ms(expires) {
        Some(end) => end >= cutoff_ms,
        None => false,
    }
}

/// The first two `:`-separated segments of a key, when both are non-empty.
/// Mirrors `recordOf` in `src/kernel/exceptions.ts`.
fn record_of(key: &str) -> Option<RecordRef> {
    let mut parts = key.split(':');
    let kind = parts.next()?;
    let id = parts.next()?;
    if kind.is_empty() || id.is_empty() {
        return None;
    }
    Some(RecordRef {
        kind: kind.to_string(),
        id: id.to_string(),
    })
}

/// The `detail` of an expired entry. The branch is the ISO *shape* test,
/// not calendar validity: `"2026-02-30"` reports `the deadline 2026-02-30
/// passed`, while `"junk"` reports `the deadline "junk" is not an ISO date`.
fn expired_detail(expires: &str) -> String {
    if is_iso_day_shape(expires) {
        format!("the deadline {expires} passed")
    } else {
        format!("the deadline \"{expires}\" is not an ISO date")
    }
}

/// Convert one register into the shape the pipeline reads. Called once per
/// parse; an expired entry never silences anything and is reported instead.
///
/// Mirrors `convertRegister` in `src/kernel/exceptions.ts` entry by entry:
/// a live `no-source` source exception lands in `empty_sources`, a live
/// `grade-a-primary` lands in `grade_a_primary`, and any other live source
/// exception (including a live `basis-override` source entry or an unknown
/// rule name) lands nowhere. A basis override with no `expires` is live; one
/// with a deadline is live exactly while that day has not ended by the
/// cutoff.
pub fn convert_register(
    register: Option<&ExceptionRegister>,
    cutoff_ms: i64,
) -> ConvertedExceptions {
    let register = match register {
        Some(register) => register,
        None => return ConvertedExceptions::default(),
    };

    let mut converted = ConvertedExceptions::default();

    for (key, entry) in &register.source_exceptions {
        if !live(&entry.expires, cutoff_ms) {
            converted.expired.push(ExpiredException {
                key: key.clone(),
                rule: entry.rule.clone(),
                finding_rule: finding_rule_for(&entry.rule).to_string(),
                record: record_of(key),
                detail: expired_detail(&entry.expires),
            });
            continue;
        }
        match entry.rule.as_str() {
            "no-source" => {
                converted.empty_sources.insert(key.clone());
            }
            "grade-a-primary" => {
                converted.grade_a_primary.insert(key.clone());
            }
            _ => {}
        }
    }

    for (key, entry) in &register.basis_overrides {
        if let Some(expires) = &entry.expires {
            if !live(expires, cutoff_ms) {
                converted.expired.push(ExpiredException {
                    key: key.clone(),
                    rule: "basis-override".to_string(),
                    finding_rule: "V27".to_string(),
                    record: record_of(key),
                    detail: expired_detail(expires),
                });
                continue;
            }
        }
        converted.basis_overrides.insert(key.clone());
    }

    converted
}

// ---------------------------------------------------------------------------
// SourceExceptionSchema validation
// ---------------------------------------------------------------------------

/// The fields of one `SourceExceptionSchema` entry
/// (`src/kernel/exceptions.ts`), as an owned value.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SourceExceptionInput {
    pub rule: String,
    pub kind: String,
    pub id: String,
    pub owner: String,
    pub deadline: String,
    pub reason: String,
    pub implied: Option<Basis>,
    pub authored: Option<Basis>,
}

impl SourceExceptionInput {
    /// Validate this entry; see [`validate_source_exception`].
    pub fn validate(&self) -> Vec<String> {
        validate_source_exception(
            &self.rule,
            &self.kind,
            &self.id,
            &self.owner,
            &self.deadline,
            &self.reason,
            self.implied,
            self.authored,
        )
    }
}

/// Validate a [`SourceExceptionInput`]; see [`validate_source_exception`].
pub fn validate_source_exception_input(input: &SourceExceptionInput) -> Vec<String> {
    input.validate()
}

/// `nonBlank` from `src/kernel/envelope.ts`: at least `min` UTF-16 code
/// units of non-blank text. JS `trim` removes White_Space, line terminators
/// and the BOM; the trim here matches that set.
fn non_blank(value: &str, min: usize) -> bool {
    let trimmed = value.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
    trimmed.encode_utf16().count() >= min
}

/// The `slug` from `src/kernel/envelope.ts`: `^[a-z0-9][a-z0-9-]*$`.
fn is_slug(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.is_empty() {
        return false;
    }
    for (index, byte) in bytes.iter().enumerate() {
        let allowed =
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || (index > 0 && *byte == b'-');
        if !allowed {
            return false;
        }
    }
    true
}

/// Validate one source-exception entry exactly as `SourceExceptionSchema`
/// does, returning the issue messages in schema order (empty when valid):
/// rule, kind, id, owner, deadline, reason, then the cross-field
/// implied/authored check.
///
/// The deadline chain mirrors the Zod `.regex(...).refine(...)` pair: a
/// malformed deadline reports both `deadline must be an ISO date
/// (YYYY-MM-DD)` and `deadline must be a calendar-valid date`, while a
/// well-shaped but impossible date reports only the latter.
///
/// `rule` is taken as a string so that an unknown rule name is reported
/// (`Invalid option: expected one of "no-source"|"grade-a-primary"|
/// "basis-override"`), as the schema does; when the rule is unknown the
/// cross-field check does not run, again as in the schema.
#[allow(clippy::too_many_arguments)] // one parameter per schema field, in schema order
pub fn validate_source_exception(
    rule: &str,
    kind: &str,
    id: &str,
    owner: &str,
    deadline: &str,
    reason: &str,
    implied: Option<Basis>,
    authored: Option<Basis>,
) -> Vec<String> {
    let mut issues: Vec<String> = Vec::new();

    let known_rule = SourceExceptionRule::from_name(rule);
    if known_rule.is_none() {
        issues.push(
            "Invalid option: expected one of \"no-source\"|\"grade-a-primary\"|\"basis-override\""
                .to_string(),
        );
    }

    if kind.is_empty() {
        issues.push("Too small: expected string to have >=1 characters".to_string());
    }

    if !is_slug(id) {
        issues.push("ids must be lowercase kebab-case".to_string());
    }

    if !non_blank(owner, 2) {
        issues.push("owner must be at least 2 non-blank characters".to_string());
    }

    if !is_iso_day_shape(deadline) {
        issues.push("deadline must be an ISO date (YYYY-MM-DD)".to_string());
        issues.push("deadline must be a calendar-valid date".to_string());
    } else if parse_iso_day(deadline).is_none() {
        issues.push("deadline must be a calendar-valid date".to_string());
    }

    if !non_blank(reason, 10) {
        issues.push(
            "reason must state, in at least 10 non-blank characters, why the exception exists"
                .to_string(),
        );
    }

    if let Some(known) = known_rule {
        if matches!(known, SourceExceptionRule::BasisOverride) {
            match (implied, authored) {
                (Some(implied_basis), Some(authored_basis)) => {
                    if !is_basis_upgrade(authored_basis, implied_basis) {
                        issues.push(format!(
                            "basis-override exception is not an upgrade: \"{}\" \u{2192} \"{}\"",
                            implied_basis.as_str(),
                            authored_basis.as_str()
                        ));
                    }
                }
                _ => {
                    issues.push(
                        "a basis-override exception must name implied and authored bases"
                            .to_string(),
                    );
                }
            }
        } else if implied.is_some() || authored.is_some() {
            issues.push(format!(
                "implied/authored are only valid on basis-override entries (rule \"{rule}\")"
            ));
        }
    }

    issues
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    // -- helpers -----------------------------------------------------------

    fn fmt_ymd(year: i32, month: i32, day: i32) -> String {
        format!("{year:04}-{month:02}-{day:02}")
    }

    fn ref_is_leap(year: i32) -> bool {
        (year % 4 == 0 && year % 100 != 0) || year % 400 == 0
    }

    fn ref_days_in_month(year: i32, month: i32) -> i32 {
        match month {
            1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
            4 | 6 | 9 | 11 => 30,
            2 => {
                if ref_is_leap(year) {
                    29
                } else {
                    28
                }
            }
            _ => 0,
        }
    }

    /// Inverse of `days_from_civil` (Hinnant `civil_from_days`), so the
    /// round-trip is checked against an independent algorithm.
    fn civil_from_days(z_in: i64) -> (i32, u8, u8) {
        let z = z_in + 719_468;
        let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
        let doe = z - era * 146_097; // [0, 146096]
        let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
        let mut y = yoe + era * 400;
        let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
        let mp = (5 * doy + 2) / 153;
        let d = doy - (153 * mp + 2) / 5 + 1;
        let m = if mp < 10 { mp + 3 } else { mp - 9 };
        if m <= 2 {
            y += 1;
        }
        (y as i32, m as u8, d as u8)
    }

    fn source_entry(rule: &str, expires: &str) -> SourceExceptionEntry {
        SourceExceptionEntry {
            rule: rule.to_string(),
            expires: expires.to_string(),
            reason: "because".to_string(),
        }
    }

    fn register_with_source(key: &str, entry: SourceExceptionEntry) -> ExceptionRegister {
        ExceptionRegister {
            source_exceptions: vec![(key.to_string(), entry)],
            basis_overrides: Vec::new(),
        }
    }

    fn validate_base(rule: &str, implied: Option<Basis>, authored: Option<Basis>) -> Vec<String> {
        validate_source_exception(
            rule,
            "person",
            "some-person",
            "maintainer",
            "2027-01-01",
            "the source archive is not yet public",
            implied,
            authored,
        )
    }

    // -- parse_iso_day / end_of_day_ms -------------------------------------

    #[test]
    fn parse_iso_day_accepts_calendar_valid_dates() {
        assert_eq!(parse_iso_day("2024-02-29"), Some((2024, 2, 29))); // leap year
        assert_eq!(parse_iso_day("2000-02-29"), Some((2000, 2, 29))); // divisible by 400
        assert_eq!(parse_iso_day("2026-12-01"), Some((2026, 12, 1)));
        assert_eq!(parse_iso_day("0001-01-01"), Some((1, 1, 1)));
        assert_eq!(parse_iso_day("0100-01-01"), Some((100, 1, 1)));
        assert_eq!(parse_iso_day("9999-12-31"), Some((9999, 12, 31)));
        assert_eq!(parse_iso_day("2026-04-30"), Some((2026, 4, 30)));
        assert_eq!(parse_iso_day("2026-01-31"), Some((2026, 1, 31)));
    }

    #[test]
    fn parse_iso_day_rejects_calendar_invalid_and_malformed() {
        // Leap-year mistakes and other impossible days.
        assert_eq!(parse_iso_day("2026-02-29"), None);
        assert_eq!(parse_iso_day("2026-02-30"), None);
        assert_eq!(parse_iso_day("1900-02-29"), None); // century not divisible by 400
        assert_eq!(parse_iso_day("2100-02-29"), None);
        assert_eq!(parse_iso_day("2026-04-31"), None);
        assert_eq!(parse_iso_day("2026-13-01"), None);
        assert_eq!(parse_iso_day("2026-00-01"), None);
        assert_eq!(parse_iso_day("2026-01-00"), None);
        assert_eq!(parse_iso_day("2026-01-32"), None);
        // Year range of the contract is 0001..=9999.
        assert_eq!(parse_iso_day("0000-01-01"), None);
        // Malformed shapes.
        assert_eq!(parse_iso_day("2026-1-01"), None);
        assert_eq!(parse_iso_day("2026-01-1"), None);
        assert_eq!(parse_iso_day("26-01-01"), None);
        assert_eq!(parse_iso_day("02026-01-01"), None);
        assert_eq!(parse_iso_day("2026/01/01"), None);
        assert_eq!(parse_iso_day("01/01/2027"), None);
        assert_eq!(parse_iso_day("2026-01-01 "), None);
        assert_eq!(parse_iso_day(" 2026-01-01"), None);
        assert_eq!(parse_iso_day("2026-01-01\n"), None);
        assert_eq!(parse_iso_day("202a-01-01"), None);
        assert_eq!(parse_iso_day(""), None);
        assert_eq!(parse_iso_day("not-a-date"), None);
    }

    #[test]
    fn end_of_day_ms_matches_js_date_utc() {
        // JS: Date.UTC(y, m-1, d, 23, 59, 59, 999)
        assert_eq!(end_of_day_ms("1970-01-01"), Some(86_399_999));
        assert_eq!(end_of_day_ms("2026-01-01"), Some(1_767_311_999_999));
        assert_eq!(end_of_day_ms("2026-12-01"), Some(1_796_169_599_999));
        assert_eq!(end_of_day_ms("2024-02-29"), Some(1_709_251_199_999));
        assert_eq!(end_of_day_ms("2000-02-29"), Some(951_868_799_999));
        assert_eq!(end_of_day_ms("9999-12-31"), Some(253_402_300_799_999));
        // Years below 100: JS Date.UTC maps 0..99 onto 1900..1999, so the TS
        // endOfDay back-check rejects them; the contract here is the
        // proleptic `days_from_civil` value across 0001..=9999, which is the
        // true UTC instant for year 0001 (JS setUTCFullYear agrees).
        assert_eq!(end_of_day_ms("0001-01-01"), Some(-62_135_510_400_001));
        assert_eq!(end_of_day_ms("0100-01-01"), Some(-59_011_372_800_001));
    }

    #[test]
    fn end_of_day_ms_rejects_invalid_dates() {
        assert_eq!(end_of_day_ms("2026-02-29"), None);
        assert_eq!(end_of_day_ms("2026-02-30"), None);
        assert_eq!(end_of_day_ms("0000-06-15"), None);
        assert_eq!(end_of_day_ms("junk"), None);
        assert_eq!(end_of_day_ms(""), None);
    }

    // -- convert_register ----------------------------------------------------

    #[test]
    fn convert_none_register_is_empty() {
        let converted = convert_register(None, 0);
        assert_eq!(converted, ConvertedExceptions::default());
        assert!(converted.empty_sources.is_empty());
        assert!(converted.basis_overrides.is_empty());
        assert!(converted.grade_a_primary.is_empty());
        assert!(converted.expired.is_empty());
    }

    #[test]
    fn convert_live_and_expired_source_exceptions() {
        // Cutoff 2026-01-01T00:00:00Z.
        let cutoff = 1_767_225_600_000_i64;
        let register = ExceptionRegister {
            source_exceptions: vec![
                (
                    "person:live-no-source".to_string(),
                    source_entry("no-source", "2026-12-01"),
                ),
                (
                    "person:live-grade-a".to_string(),
                    source_entry("grade-a-primary", "2027-06-30"),
                ),
                (
                    "person:live-unknown".to_string(),
                    source_entry("something-else", "2027-06-30"),
                ),
                (
                    "person:live-basis-rule".to_string(),
                    source_entry("basis-override", "2027-06-30"),
                ),
                (
                    "person:gone".to_string(),
                    source_entry("no-source", "2020-01-01"),
                ),
            ],
            basis_overrides: Vec::new(),
        };
        let converted = convert_register(Some(&register), cutoff);
        assert!(converted.empty_sources.contains("person:live-no-source"));
        assert!(converted.grade_a_primary.contains("person:live-grade-a"));
        // Live entries with other rule names land nowhere and are not expired.
        assert!(!converted.empty_sources.contains("person:live-unknown"));
        assert!(!converted.grade_a_primary.contains("person:live-unknown"));
        assert!(!converted.empty_sources.contains("person:live-basis-rule"));
        assert_eq!(converted.expired.len(), 1);
        let gone = converted
            .expired
            .first()
            .cloned()
            .unwrap_or(ExpiredException {
                key: String::new(),
                rule: String::new(),
                finding_rule: String::new(),
                record: None,
                detail: String::new(),
            });
        assert_eq!(gone.key, "person:gone");
        assert_eq!(gone.rule, "no-source");
        assert_eq!(gone.finding_rule, "V12");
        assert_eq!(
            gone.record,
            Some(RecordRef {
                kind: "person".to_string(),
                id: "gone".to_string()
            })
        );
        assert_eq!(gone.detail, "the deadline 2020-01-01 passed");
    }

    #[test]
    fn convert_expired_detail_distinguishes_shape_from_garbage() {
        let cutoff = 1_767_225_600_000_i64; // 2026-01-01
        let register = ExceptionRegister {
            source_exceptions: vec![
                // ISO shape, impossible calendar day: "passed", never live.
                (
                    "person:a".to_string(),
                    source_entry("no-source", "2026-02-30"),
                ),
                (
                    "person:b".to_string(),
                    source_entry("no-source", "not-a-date"),
                ),
                (
                    "person:c".to_string(),
                    source_entry("mystery", "2020-01-01"),
                ),
                (
                    "person:d".to_string(),
                    source_entry("grade-a-primary", "2020-01-01"),
                ),
                (
                    "person:e".to_string(),
                    source_entry("basis-override", "2020-01-01"),
                ),
            ],
            basis_overrides: Vec::new(),
        };
        let converted = convert_register(Some(&register), cutoff);
        assert!(converted.empty_sources.is_empty());
        assert!(converted.grade_a_primary.is_empty());
        let details: Vec<(&str, &str, &str)> = converted
            .expired
            .iter()
            .map(|e| (e.key.as_str(), e.finding_rule.as_str(), e.detail.as_str()))
            .collect();
        assert_eq!(
            details,
            vec![
                ("person:a", "V12", "the deadline 2026-02-30 passed"),
                (
                    "person:b",
                    "V12",
                    "the deadline \"not-a-date\" is not an ISO date"
                ),
                ("person:c", "V19", "the deadline 2020-01-01 passed"),
                ("person:d", "V25", "the deadline 2020-01-01 passed"),
                ("person:e", "V27", "the deadline 2020-01-01 passed"),
            ]
        );
    }

    #[test]
    fn convert_record_of_key_shapes() {
        let cutoff = i64::MAX; // everything expired
        let register = ExceptionRegister {
            source_exceptions: vec![
                ("a:b:c".to_string(), source_entry("no-source", "2020-01-01")),
                (
                    "nocolon".to_string(),
                    source_entry("no-source", "2020-01-01"),
                ),
                (":x".to_string(), source_entry("no-source", "2020-01-01")),
                ("kind:".to_string(), source_entry("no-source", "2020-01-01")),
                (String::new(), source_entry("no-source", "2020-01-01")),
            ],
            basis_overrides: Vec::new(),
        };
        let converted = convert_register(Some(&register), cutoff);
        assert_eq!(converted.expired.len(), 5);
        assert_eq!(
            converted.expired.first().and_then(|e| e.record.as_ref()),
            Some(&RecordRef {
                kind: "a".to_string(),
                id: "b".to_string()
            })
        );
        for entry in converted.expired.iter().skip(1) {
            assert_eq!(entry.record, None, "key {:?}", entry.key);
        }
    }

    #[test]
    fn convert_basis_overrides() {
        let cutoff = 1_767_225_600_000_i64; // 2026-01-01
        let register = ExceptionRegister {
            source_exceptions: Vec::new(),
            basis_overrides: vec![
                (
                    "position:p1:reported>documented".to_string(),
                    BasisOverrideEntry {
                        reason: "r".to_string(),
                        source: "s".to_string(),
                        expires: None,
                    },
                ),
                (
                    "position:p2:reported>documented".to_string(),
                    BasisOverrideEntry {
                        reason: "r".to_string(),
                        source: "s".to_string(),
                        expires: Some("2027-01-01".to_string()),
                    },
                ),
                (
                    "position:p3:reported>documented".to_string(),
                    BasisOverrideEntry {
                        reason: "r".to_string(),
                        source: "s".to_string(),
                        expires: Some("2020-01-01".to_string()),
                    },
                ),
                (
                    "position:p4:reported>documented".to_string(),
                    BasisOverrideEntry {
                        reason: "r".to_string(),
                        source: "s".to_string(),
                        expires: Some("2026-02-30".to_string()),
                    },
                ),
                (
                    "position:p5:reported>documented".to_string(),
                    BasisOverrideEntry {
                        reason: "r".to_string(),
                        source: "s".to_string(),
                        expires: Some("junk".to_string()),
                    },
                ),
            ],
        };
        let converted = convert_register(Some(&register), cutoff);
        assert!(converted
            .basis_overrides
            .contains("position:p1:reported>documented"));
        assert!(converted
            .basis_overrides
            .contains("position:p2:reported>documented"));
        assert_eq!(converted.basis_overrides.len(), 2);
        assert_eq!(converted.expired.len(), 3);
        let got: Vec<(&str, &str, &str, &str)> = converted
            .expired
            .iter()
            .map(|e| {
                (
                    e.key.as_str(),
                    e.rule.as_str(),
                    e.finding_rule.as_str(),
                    e.detail.as_str(),
                )
            })
            .collect();
        assert_eq!(
            got,
            vec![
                (
                    "position:p3:reported>documented",
                    "basis-override",
                    "V27",
                    "the deadline 2020-01-01 passed"
                ),
                (
                    "position:p4:reported>documented",
                    "basis-override",
                    "V27",
                    "the deadline 2026-02-30 passed"
                ),
                (
                    "position:p5:reported>documented",
                    "basis-override",
                    "V27",
                    "the deadline \"junk\" is not an ISO date"
                ),
            ]
        );
        assert_eq!(
            converted.expired.first().and_then(|e| e.record.as_ref()),
            Some(&RecordRef {
                kind: "position".to_string(),
                id: "p3".to_string()
            })
        );
    }

    #[test]
    fn convert_cutoff_boundary_is_live_at_end_of_day() {
        let register = register_with_source("person:z", source_entry("no-source", "2026-01-01"));
        let end = end_of_day_ms("2026-01-01").unwrap_or(0);
        let at = convert_register(Some(&register), end);
        assert!(at.empty_sources.contains("person:z"));
        assert!(at.expired.is_empty());
        let after = convert_register(Some(&register), end + 1);
        assert!(!after.empty_sources.contains("person:z"));
        assert_eq!(after.expired.len(), 1);
        assert_eq!(
            after.expired.first().map(|e| e.detail.as_str()),
            Some("the deadline 2026-01-01 passed")
        );
    }

    #[test]
    fn convert_sets_are_sorted_and_deduplicated() {
        let register = ExceptionRegister {
            source_exceptions: vec![
                (
                    "person:zebra".to_string(),
                    source_entry("no-source", "2027-01-01"),
                ),
                (
                    "person:alpha".to_string(),
                    source_entry("no-source", "2027-01-01"),
                ),
                (
                    "person:zebra".to_string(),
                    source_entry("no-source", "2027-01-01"),
                ),
            ],
            basis_overrides: Vec::new(),
        };
        let converted = convert_register(Some(&register), 0);
        let keys: Vec<&str> = converted.empty_sources.iter().map(String::as_str).collect();
        assert_eq!(keys, vec!["person:alpha", "person:zebra"]);
    }

    // -- serde -----------------------------------------------------------------

    #[test]
    fn converted_exceptions_serde_field_names() {
        let mut converted = ConvertedExceptions::default();
        converted.empty_sources.insert("person:a".to_string());
        converted
            .basis_overrides
            .insert("position:p:reported>documented".to_string());
        converted.grade_a_primary.insert("person:b".to_string());
        converted.expired.push(ExpiredException {
            key: "person:c".to_string(),
            rule: "no-source".to_string(),
            finding_rule: "V12".to_string(),
            record: None,
            detail: "the deadline 2020-01-01 passed".to_string(),
        });
        let json = serde_json::to_string(&converted).unwrap_or_default();
        assert!(json.contains("\"emptySources\":[\"person:a\"]"), "{json}");
        assert!(
            json.contains("\"basisOverrides\":[\"position:p:reported>documented\"]"),
            "{json}"
        );
        assert!(json.contains("\"gradeAPrimary\":[\"person:b\"]"), "{json}");
        assert!(json.contains("\"findingRule\":\"V12\""), "{json}");
        // record is omitted entirely when None (TS conditional spread).
        assert!(!json.contains("\"record\""), "{json}");

        if let Some(first) = converted.expired.first_mut() {
            first.record = Some(RecordRef {
                kind: "person".to_string(),
                id: "c".to_string(),
            });
        }
        let json = serde_json::to_string(&converted).unwrap_or_default();
        assert!(
            json.contains("\"record\":{\"kind\":\"person\",\"id\":\"c\"}"),
            "{json}"
        );

        let back = serde_json::from_str::<ConvertedExceptions>(&json).ok();
        assert_eq!(back, Some(converted));
    }

    #[test]
    fn register_and_rule_serde() {
        let json = "{\"source_exceptions\":[[\"person:a\",{\"rule\":\"no-source\",\"expires\":\"2026-12-01\",\"reason\":\"r\"}]],\"basis_overrides\":[[\"position:p:reported>documented\",{\"reason\":\"r\",\"source\":\"s\"}]]}";
        let register = serde_json::from_str::<ExceptionRegister>(json).ok();
        assert!(register.is_some());
        let register = register.unwrap_or_default();
        assert_eq!(register.source_exceptions.len(), 1);
        assert_eq!(register.basis_overrides.len(), 1);
        assert_eq!(
            register
                .basis_overrides
                .first()
                .map(|(_, e)| e.expires.clone()),
            Some(None)
        );
        // Missing register fields default to empty, as `?? []` in TS.
        assert_eq!(
            serde_json::from_str::<ExceptionRegister>("{}").ok(),
            Some(ExceptionRegister::default())
        );

        assert_eq!(
            serde_json::to_string(&SourceExceptionRule::NoSource).unwrap_or_default(),
            "\"no-source\""
        );
        assert_eq!(
            serde_json::to_string(&SourceExceptionRule::GradeAPrimary).unwrap_or_default(),
            "\"grade-a-primary\""
        );
        assert_eq!(
            serde_json::to_string(&SourceExceptionRule::BasisOverride).unwrap_or_default(),
            "\"basis-override\""
        );
        assert_eq!(
            SourceExceptionRule::from_str("grade-a-primary").ok(),
            Some(SourceExceptionRule::GradeAPrimary)
        );
        assert_eq!(SourceExceptionRule::from_name("nope"), None);
    }

    // -- validate_source_exception ----------------------------------------------

    #[test]
    fn validate_accepts_valid_entries() {
        assert!(validate_base("no-source", None, None).is_empty());
        assert!(validate_base("grade-a-primary", None, None).is_empty());
        assert!(validate_base(
            "basis-override",
            Some(Basis::Reported),
            Some(Basis::Documented)
        )
        .is_empty());
        assert!(validate_base(
            "basis-override",
            Some(Basis::Inferred),
            Some(Basis::Documented)
        )
        .is_empty());
        assert!(validate_base(
            "basis-override",
            Some(Basis::Unsubstantiated),
            Some(Basis::Inferred)
        )
        .is_empty());
    }

    #[test]
    fn validate_deadline_messages() {
        let check = |deadline: &str| {
            validate_source_exception(
                "no-source",
                "person",
                "some-person",
                "maintainer",
                deadline,
                "the source archive is not yet public",
                None,
                None,
            )
        };
        assert_eq!(
            check("2026-02-30"),
            vec!["deadline must be a calendar-valid date"]
        );
        assert_eq!(
            check("2026-13-01"),
            vec!["deadline must be a calendar-valid date"]
        );
        assert_eq!(
            check("2026-02-29"),
            vec!["deadline must be a calendar-valid date"]
        );
        assert!(check("2024-02-29").is_empty());
        // Malformed: Zod reports the regex issue and the refine issue.
        assert_eq!(
            check("01/01/2027"),
            vec![
                "deadline must be an ISO date (YYYY-MM-DD)",
                "deadline must be a calendar-valid date"
            ]
        );
        assert_eq!(
            check("2027-1-1"),
            vec![
                "deadline must be an ISO date (YYYY-MM-DD)",
                "deadline must be a calendar-valid date"
            ]
        );
    }

    #[test]
    fn validate_basis_override_cross_field() {
        assert_eq!(
            validate_base(
                "basis-override",
                Some(Basis::Documented),
                Some(Basis::Reported)
            ),
            vec![
                "basis-override exception is not an upgrade: \"documented\" \u{2192} \"reported\""
            ]
        );
        assert_eq!(
            validate_base(
                "basis-override",
                Some(Basis::Reported),
                Some(Basis::Reported)
            ),
            vec!["basis-override exception is not an upgrade: \"reported\" \u{2192} \"reported\""]
        );
        assert_eq!(
            validate_base("basis-override", None, None),
            vec!["a basis-override exception must name implied and authored bases"]
        );
        assert_eq!(
            validate_base("basis-override", Some(Basis::Reported), None),
            vec!["a basis-override exception must name implied and authored bases"]
        );
        assert_eq!(
            validate_base("basis-override", None, Some(Basis::Documented)),
            vec!["a basis-override exception must name implied and authored bases"]
        );
        assert_eq!(
            validate_base("no-source", Some(Basis::Reported), None),
            vec!["implied/authored are only valid on basis-override entries (rule \"no-source\")"]
        );
        assert_eq!(
            validate_base("no-source", None, Some(Basis::Documented)),
            vec!["implied/authored are only valid on basis-override entries (rule \"no-source\")"]
        );
        assert_eq!(
            validate_base("grade-a-primary", Some(Basis::Reported), Some(Basis::Documented)),
            vec!["implied/authored are only valid on basis-override entries (rule \"grade-a-primary\")"]
        );
    }

    #[test]
    fn validate_field_messages() {
        let with = |rule: &str, kind: &str, id: &str, owner: &str, reason: &str| {
            validate_source_exception(rule, kind, id, owner, "2027-01-01", reason, None, None)
        };
        assert_eq!(
            with("something-else", "person", "some-person", "maintainer", "the source archive is not yet public"),
            vec!["Invalid option: expected one of \"no-source\"|\"grade-a-primary\"|\"basis-override\""]
        );
        assert_eq!(
            with(
                "no-source",
                "",
                "some-person",
                "maintainer",
                "the source archive is not yet public"
            ),
            vec!["Too small: expected string to have >=1 characters"]
        );
        for bad_id in [
            "Bad_ID",
            "",
            "-leading-hyphen",
            "UPPER",
            "has space",
            "under_score",
            "dot.name",
            "é",
        ] {
            assert_eq!(
                with(
                    "no-source",
                    "person",
                    bad_id,
                    "maintainer",
                    "the source archive is not yet public"
                ),
                vec!["ids must be lowercase kebab-case"],
                "id {bad_id:?}"
            );
        }
        for good_id in ["a", "1", "a-1", "some-person", "trailing-", "a--b"] {
            assert!(
                with(
                    "no-source",
                    "person",
                    good_id,
                    "maintainer",
                    "the source archive is not yet public"
                )
                .is_empty(),
                "id {good_id:?}"
            );
        }
        for bad_owner in ["x", " x ", "  ", ""] {
            assert_eq!(
                with(
                    "no-source",
                    "person",
                    "some-person",
                    bad_owner,
                    "the source archive is not yet public"
                ),
                vec!["owner must be at least 2 non-blank characters"],
                "owner {bad_owner:?}"
            );
        }
        assert!(with(
            "no-source",
            "person",
            "some-person",
            " ab ",
            "the source archive is not yet public"
        )
        .is_empty());
        for bad_reason in ["too short", "123456789", "         "] {
            assert_eq!(
                with("no-source", "person", "some-person", "maintainer", bad_reason),
                vec!["reason must state, in at least 10 non-blank characters, why the exception exists"],
                "reason {bad_reason:?}"
            );
        }
        assert!(with(
            "no-source",
            "person",
            "some-person",
            "maintainer",
            "  1234567890  "
        )
        .is_empty());
    }

    #[test]
    fn validate_issue_order_matches_schema() {
        // Field issues in schema order, cross-field issue last (as Zod).
        let issues = validate_source_exception(
            "basis-override",
            "person",
            "Bad_ID",
            "x",
            "2026-02-30",
            "short",
            None,
            None,
        );
        assert_eq!(
            issues,
            vec![
                "ids must be lowercase kebab-case".to_string(),
                "owner must be at least 2 non-blank characters".to_string(),
                "deadline must be a calendar-valid date".to_string(),
                "reason must state, in at least 10 non-blank characters, why the exception exists"
                    .to_string(),
                "a basis-override exception must name implied and authored bases".to_string(),
            ]
        );
        // Unknown rule: the cross-field check does not run (matches Zod).
        let issues = validate_source_exception(
            "something-else",
            "person",
            "some-person",
            "maintainer",
            "2027-01-01",
            "the source archive is not yet public",
            Some(Basis::Reported),
            None,
        );
        assert_eq!(issues.len(), 1);
        assert!(issues
            .first()
            .is_some_and(|m| m.starts_with("Invalid option:")));
    }

    #[test]
    fn validate_struct_wrapper() {
        let input = SourceExceptionInput {
            rule: "basis-override".to_string(),
            kind: "person".to_string(),
            id: "some-person".to_string(),
            owner: "maintainer".to_string(),
            deadline: "2027-01-01".to_string(),
            reason: "the source archive is not yet public".to_string(),
            implied: Some(Basis::Reported),
            authored: Some(Basis::Documented),
        };
        assert!(input.validate().is_empty());
        assert!(validate_source_exception_input(&input).is_empty());
    }

    // -- proptest ---------------------------------------------------------------

    proptest! {
        /// Calendar round-trip: a generated valid day parses back to itself,
        /// and its end-of-day timestamp lands on that same civil day under
        /// the inverse Hinnant algorithm.
        #[test]
        fn prop_calendar_round_trip(
            year in 1..=9999i32,
            month in 1..=12i32,
            day in 1..=28i32,
        ) {
            let text = fmt_ymd(year, month, day);
            let parsed = parse_iso_day(&text);
            prop_assert_eq!(parsed, Some((year, month as u8, day as u8)));
            let end = end_of_day_ms(&text);
            prop_assert!(end.is_some());
            let end = end.unwrap_or(0);
            prop_assert_eq!(end.rem_euclid(MS_PER_DAY), END_OF_DAY_OFFSET_MS);
            prop_assert_eq!(civil_from_days(end.div_euclid(MS_PER_DAY)), (year, month as u8, day as u8));
        }

        /// parse_iso_day is Some exactly for calendar-valid dates, judged by
        /// an independent reference implementation in this test module.
        #[test]
        fn prop_parse_agrees_with_reference(
            year in 0..=9999i32,
            month in 0..=13i32,
            day in 0..=32i32,
        ) {
            let text = fmt_ymd(year, month, day);
            let valid = (1..=9999).contains(&year)
                && (1..=12).contains(&month)
                && day >= 1
                && day <= ref_days_in_month(year, month);
            let parsed = parse_iso_day(&text);
            if valid {
                prop_assert_eq!(parsed, Some((year, month as u8, day as u8)));
                prop_assert!(end_of_day_ms(&text).is_some());
            } else {
                prop_assert_eq!(parsed, None);
                prop_assert_eq!(end_of_day_ms(&text), None);
            }
        }

        #[test]
        fn prop_end_of_day_advances_by_one_day(
            year in 1..=9998i32,
            month in 1..=12i32,
            day in 1..=27i32,
        ) {
            let today = fmt_ymd(year, month, day);
            let tomorrow = fmt_ymd(year, month, day + 1);
            let a = end_of_day_ms(&today).unwrap_or(0);
            let b = end_of_day_ms(&tomorrow).unwrap_or(0);
            prop_assert_eq!(b - a, MS_PER_DAY);
        }

        /// An expired exception never appears in any live set, and a live
        /// entry never appears in `expired` -- for generated dates, rules
        /// and cutoffs straddling the deadline.
        #[test]
        fn prop_expired_exception_never_live(
            year in 0..=9999i32,
            month in 0..=13i32,
            day in 0..=32i32,
            offset in -2..=2i64,
            junk in proptest::bool::ANY,
            rule_index in 0_usize..4,
        ) {
            let rules = ["no-source", "grade-a-primary", "basis-override", "unknown-rule"];
            let rule = rules.get(rule_index).copied().unwrap_or("no-source");
            let mut expires = fmt_ymd(year, month, day);
            if junk {
                expires.push('x');
            }
            let end = end_of_day_ms(&expires);
            let cutoff = end.map(|e| e + offset).unwrap_or(0);
            let key = "person:prop-person";
            let register = register_with_source(key, source_entry(rule, &expires));
            let converted = convert_register(Some(&register), cutoff);

            let in_live_sets = converted.empty_sources.contains(key)
                || converted.grade_a_primary.contains(key)
                || converted.basis_overrides.contains(key);
            let in_expired = converted.expired.iter().any(|e| e.key == key);
            prop_assert!(!(in_live_sets && in_expired), "key both live and expired");

            let is_live = matches!(end, Some(e) if e >= cutoff);
            if is_live {
                prop_assert!(!in_expired);
                prop_assert_eq!(converted.expired.len(), 0);
                match rule {
                    "no-source" => prop_assert!(converted.empty_sources.contains(key)),
                    "grade-a-primary" => prop_assert!(converted.grade_a_primary.contains(key)),
                    _ => prop_assert!(!in_live_sets),
                }
            } else {
                prop_assert!(!in_live_sets, "expired entry silenced a rule");
                prop_assert_eq!(converted.expired.len(), 1);
                let entry = converted.expired.first().unwrap();
                prop_assert_eq!(entry.rule.as_str(), rule);
                let expected_detail = if is_iso_day_shape(&expires) {
                    format!("the deadline {expires} passed")
                } else {
                    format!("the deadline \"{expires}\" is not an ISO date")
                };
                prop_assert_eq!(entry.detail.as_str(), expected_detail.as_str());
            }
        }

        #[test]
        fn prop_basis_override_expires_option(
            year in 0..=9999i32,
            month in 0..=13i32,
            day in 0..=32i32,
            offset in -2..=2i64,
            has_expiry in proptest::bool::ANY,
        ) {
            let expires = fmt_ymd(year, month, day);
            let end = end_of_day_ms(&expires);
            let cutoff = end.map(|e| e + offset).unwrap_or(0);
            let entry = BasisOverrideEntry {
                reason: "r".to_string(),
                source: "s".to_string(),
                expires: if has_expiry { Some(expires.clone()) } else { None },
            };
            let key = "position:p:reported>documented";
            let register = ExceptionRegister {
                source_exceptions: Vec::new(),
                basis_overrides: vec![(key.to_string(), entry)],
            };
            let converted = convert_register(Some(&register), cutoff);
            let is_live_key = converted.basis_overrides.contains(key);
            let is_expired = converted.expired.iter().any(|e| e.key == key);
            prop_assert!(!(is_live_key && is_expired));
            if has_expiry {
                let is_live = matches!(end, Some(e) if e >= cutoff);
                prop_assert_eq!(is_live_key, is_live);
                prop_assert_eq!(is_expired, !is_live);
            } else {
                // No deadline: always live, whatever the cutoff.
                prop_assert!(is_live_key);
                prop_assert!(!is_expired);
            }
        }
    }
}
