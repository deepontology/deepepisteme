//! kernel/alignment: claim-source alignment records and span checks.
//!
//! An alignment record is a slot-by-slot reading of one source capture
//! against one canonical record. The verdict aggregation and the byte-level
//! span check are pure and deterministic so TypeScript, N-API, WASM, the
//! standalone CLI and the formal proofs all share one definition.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::core::rules::{Finding, Severity};
use crate::exceptions::RecordRef;

/// The overall or per-slot alignment verdict, serialised kebab-case:
/// `"supported"`, `"partly"`, `"contradicted"`, `"not-stated"`, `"unreadable"`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AlignmentVerdict {
    Supported,
    Partly,
    Contradicted,
    #[default]
    NotStated,
    Unreadable,
}

fn default_record_ref() -> RecordRef {
    RecordRef {
        kind: String::new(),
        id: String::new(),
    }
}

impl AlignmentVerdict {
    /// The serde / TS spelling of the verdict.
    pub const fn as_str(self) -> &'static str {
        match self {
            AlignmentVerdict::Supported => "supported",
            AlignmentVerdict::Partly => "partly",
            AlignmentVerdict::Contradicted => "contradicted",
            AlignmentVerdict::NotStated => "not-stated",
            AlignmentVerdict::Unreadable => "unreadable",
        }
    }

    /// Parse the kebab-case spelling, returning `None` when unknown.
    pub fn parse(text: &str) -> Option<Self> {
        match text {
            "supported" => Some(AlignmentVerdict::Supported),
            "partly" => Some(AlignmentVerdict::Partly),
            "contradicted" => Some(AlignmentVerdict::Contradicted),
            "not-stated" => Some(AlignmentVerdict::NotStated),
            "unreadable" => Some(AlignmentVerdict::Unreadable),
            _ => None,
        }
    }
}

/// A quoted span inside a capture. Byte offsets are UTF-8 bytes into the raw
/// capture; page and line locators are optional metadata.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AlignmentSpan {
    #[serde(default)]
    pub quote: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_byte: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_byte: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page_end: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_line: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_line: Option<u64>,
}

/// One slot's alignment outcome.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SlotAlignmentResult {
    #[serde(default)]
    pub slot: String,
    #[serde(default)]
    pub verdict: AlignmentVerdict,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub span: Option<AlignmentSpan>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub probability: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confidence: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flag: Option<String>,
}

/// One opt-in alignment record, outside canonical data.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlignmentRecord {
    #[serde(default)]
    pub id: String,
    #[serde(default = "default_record_ref")]
    pub record: RecordRef,
    #[serde(default)]
    pub source_id: String,
    #[serde(default)]
    pub capture_hash: String,
    #[serde(default)]
    pub dataset_hash: String,
    #[serde(default)]
    pub model_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_family: Option<String>,
    #[serde(default)]
    pub rubric_hash: String,
    #[serde(default)]
    pub evaluated_at: String,
    #[serde(default)]
    pub verdict: AlignmentVerdict,
    #[serde(default)]
    pub slots: Vec<SlotAlignmentResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disagreement: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy_route: Option<String>,
}

/// Issue codes for the byte-level span check, serialised kebab-case.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SpanCheckIssueCode {
    MissingQuote,
    InvalidRange,
    OutOfBounds,
    SpanMismatch,
    QuoteNotFound,
}

impl SpanCheckIssueCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            SpanCheckIssueCode::MissingQuote => "missing-quote",
            SpanCheckIssueCode::InvalidRange => "invalid-range",
            SpanCheckIssueCode::OutOfBounds => "out-of-bounds",
            SpanCheckIssueCode::SpanMismatch => "span-mismatch",
            SpanCheckIssueCode::QuoteNotFound => "quote-not-found",
        }
    }
}

/// One span problem on one slot.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpanCheckIssue {
    pub slot: String,
    pub code: SpanCheckIssueCode,
    pub message: String,
}

/// Aggregate span check result: `ok` is true exactly when no issue fires.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpanCheckResult {
    pub ok: bool,
    pub issues: Vec<SpanCheckIssue>,
}

/// Flexible span input for the span check: `start_byte` / `end_byte` keep
/// the raw JSON so a non-integer range reports `invalid-range` instead of
/// failing deserialization.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CheckableSpan {
    #[serde(default)]
    pub quote: String,
    #[serde(default)]
    pub start_byte: Option<Value>,
    #[serde(default)]
    pub end_byte: Option<Value>,
}

/// Flexible slot input for the span check.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CheckableSlot {
    #[serde(default)]
    pub slot: String,
    #[serde(default)]
    pub span: Option<CheckableSpan>,
}

/// Flexible alignment-line input: `{ slots: [...] }`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CheckableAlignmentLine {
    #[serde(default)]
    pub slots: Vec<CheckableSlot>,
}

impl From<&AlignmentSpan> for CheckableSpan {
    fn from(span: &AlignmentSpan) -> Self {
        CheckableSpan {
            quote: span.quote.clone(),
            start_byte: span.start_byte.map(Value::from),
            end_byte: span.end_byte.map(Value::from),
        }
    }
}

impl From<&SlotAlignmentResult> for CheckableSlot {
    fn from(slot: &SlotAlignmentResult) -> Self {
        CheckableSlot {
            slot: slot.slot.clone(),
            span: slot.span.as_ref().map(CheckableSpan::from),
        }
    }
}

/// The overall verdict a slot list carries, in five steps:
/// zero slots or all unreadable is unreadable, any contradiction dominates,
/// all supported is supported, any support or partial support is partly,
/// and otherwise the slots say nothing stated.
pub fn derive_record_verdict(verdicts: &[AlignmentVerdict]) -> AlignmentVerdict {
    if verdicts.is_empty() {
        return AlignmentVerdict::Unreadable;
    }
    if verdicts.contains(&AlignmentVerdict::Contradicted) {
        return AlignmentVerdict::Contradicted;
    }
    if verdicts
        .iter()
        .all(|verdict| *verdict == AlignmentVerdict::Unreadable)
    {
        return AlignmentVerdict::Unreadable;
    }
    if verdicts
        .iter()
        .all(|verdict| *verdict == AlignmentVerdict::Supported)
    {
        return AlignmentVerdict::Supported;
    }
    if verdicts.iter().any(|verdict| {
        matches!(
            verdict,
            AlignmentVerdict::Supported | AlignmentVerdict::Partly
        )
    }) {
        return AlignmentVerdict::Partly;
    }
    AlignmentVerdict::NotStated
}

/// Format a finite JavaScript number the way `String(n)` does. Whole safe
/// integers print without a fractional part; other values use the ryu-js
/// ECMAScript formatter.
pub fn format_js_number(value: f64) -> String {
    if value == 0.0 {
        return "0".to_string();
    }
    if value.is_finite()
        && value.fract() == 0.0
        && (-9_007_199_254_740_991.0..=9_007_199_254_740_991.0).contains(&value)
    {
        return format!("{}", value as i64);
    }
    let mut buffer = ryu_js::Buffer::new();
    buffer.format(value).to_string()
}

fn json_integer_value(value: &Value) -> Option<f64> {
    match value {
        Value::Number(number) => {
            if let Some(integer) = number.as_i64() {
                Some(integer as f64)
            } else if let Some(unsigned) = number.as_u64() {
                Some(unsigned as f64)
            } else {
                number
                    .as_f64()
                    .filter(|float| float.is_finite() && float.fract() == 0.0)
            }
        }
        _ => None,
    }
}

fn js_string_of_optional(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => "undefined".to_string(),
        Some(Value::Bool(flag)) => flag.to_string(),
        Some(Value::Number(number)) => {
            if let Some(integer) = number.as_i64() {
                integer.to_string()
            } else if let Some(unsigned) = number.as_u64() {
                unsigned.to_string()
            } else if let Some(float) = number.as_f64() {
                format_js_number(float)
            } else {
                "NaN".to_string()
            }
        }
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| match item {
                Value::Null => String::new(),
                other => js_string_of_optional(Some(other)),
            })
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".to_string(),
    }
}

fn check_slot_span_issue(slot: &CheckableSlot, capture_bytes: &[u8]) -> Option<SpanCheckIssue> {
    let span = slot.span.as_ref()?;
    if span.quote.is_empty() {
        return Some(SpanCheckIssue {
            slot: slot.slot.clone(),
            code: SpanCheckIssueCode::MissingQuote,
            message: format!("slot \"{}\": span quote must be non-empty", slot.slot),
        });
    }
    let quote_bytes = span.quote.as_bytes();
    let start_value = span.start_byte.as_ref();
    let end_value = span.end_byte.as_ref();
    if start_value.is_none() && end_value.is_none() {
        let found = capture_bytes.len() >= quote_bytes.len()
            && capture_bytes
                .windows(quote_bytes.len())
                .any(|window| window == quote_bytes);
        if !found {
            return Some(SpanCheckIssue {
                slot: slot.slot.clone(),
                code: SpanCheckIssueCode::QuoteNotFound,
                message: format!("slot \"{}\": quoted span not found in capture bytes", slot.slot),
            });
        }
        return None;
    }

    let start_number = start_value.and_then(json_integer_value);
    let end_number = end_value.and_then(json_integer_value);
    let valid_range = match (start_number, end_number) {
        (Some(start), Some(end)) => start >= 0.0 && end >= start,
        _ => false,
    };
    let start_text = js_string_of_optional(start_value);
    let end_text = js_string_of_optional(end_value);
    if !valid_range {
        return Some(SpanCheckIssue {
            slot: slot.slot.clone(),
            code: SpanCheckIssueCode::InvalidRange,
            message: format!(
                "slot \"{}\": invalid byte range [{start_text}, {end_text})",
                slot.slot
            ),
        });
    }

    let start = start_number.unwrap_or(0.0);
    let end = end_number.unwrap_or(0.0);
    if end > capture_bytes.len() as f64 {
        return Some(SpanCheckIssue {
            slot: slot.slot.clone(),
            code: SpanCheckIssueCode::OutOfBounds,
            message: format!(
                "slot \"{}\": byte range [{start_text}, {end_text}) exceeds capture length {}",
                slot.slot,
                capture_bytes.len()
            ),
        });
    }

    let start_index = start as usize;
    let end_index = end as usize;
    if capture_bytes.get(start_index..end_index) != Some(quote_bytes) {
        return Some(SpanCheckIssue {
            slot: slot.slot.clone(),
            code: SpanCheckIssueCode::SpanMismatch,
            message: format!(
                "slot \"{}\": quoted span does not match capture bytes at [{start_text}, {end_text})",
                slot.slot
            ),
        });
    }
    None
}

/// Check the quoted spans of alignment slots against the raw capture bytes.
/// Slots without a span are skipped. The first failing check on a slot is
/// reported; issue order follows slot order.
pub fn check_alignment_span_entries(
    slots: &[CheckableSlot],
    capture_bytes: &[u8],
) -> SpanCheckResult {
    let mut issues = Vec::new();
    for slot in slots {
        if let Some(issue) = check_slot_span_issue(slot, capture_bytes) {
            issues.push(issue);
        }
    }
    SpanCheckResult {
        ok: issues.is_empty(),
        issues,
    }
}

/// Parse flexible JSON for the span check: a `{ slots: [...] }` line, a bare
/// slot object, or an array of slot objects all reduce to the slot list.
pub fn checkable_slots_from_json_value(value: &Value) -> Result<Vec<CheckableSlot>, String> {
    match value {
        Value::Array(items) => parse_checkable_slots(items),
        Value::Object(object) => match object.get("slots") {
            Some(Value::Array(items)) => parse_checkable_slots(items),
            Some(_) => Err("invalid alignment: \"slots\" must be an array".to_string()),
            None => Ok(vec![parse_checkable_slot(value)?]),
        },
        _ => Err("invalid alignment: expected an object or array of slots".to_string()),
    }
}

fn parse_checkable_slots(items: &[Value]) -> Result<Vec<CheckableSlot>, String> {
    items
        .iter()
        .map(parse_checkable_slot)
        .collect::<Result<Vec<_>, _>>()
}

fn parse_checkable_slot(value: &Value) -> Result<CheckableSlot, String> {
    serde_json::from_value(value.clone())
        .map_err(|error| format!("invalid alignment slot: {error}"))
}

/// Parse flexible JSON for verdict aggregation: verdict strings or slot
/// objects with a `verdict` field, optionally wrapped in `{ slots: [...] }`.
pub fn verdicts_from_json_value(value: &Value) -> Result<Vec<AlignmentVerdict>, String> {
    let items = match value {
        Value::Array(items) => items.as_slice(),
        Value::Object(object) => match object.get("slots") {
            Some(Value::Array(items)) => items.as_slice(),
            Some(_) => return Err("invalid slots: \"slots\" must be an array".to_string()),
            None => return Err("invalid slots: expected an array of verdicts or slots".to_string()),
        },
        _ => return Err("invalid slots: expected an array of verdicts or slots".to_string()),
    };
    let mut verdicts = Vec::with_capacity(items.len());
    for item in items {
        match item {
            Value::String(text) => {
                let verdict = AlignmentVerdict::parse(text)
                    .ok_or_else(|| format!("invalid alignment verdict \"{text}\""))?;
                verdicts.push(verdict);
            }
            Value::Object(object) => match object.get("verdict") {
                Some(Value::String(text)) => {
                    let verdict = AlignmentVerdict::parse(text)
                        .ok_or_else(|| format!("invalid alignment verdict \"{text}\""))?;
                    verdicts.push(verdict);
                }
                Some(_) => return Err("invalid slot: \"verdict\" must be a string".to_string()),
                None => return Err("invalid slot: missing \"verdict\"".to_string()),
            },
            _ => return Err("invalid slot: expected a verdict string or slot object".to_string()),
        }
    }
    Ok(verdicts)
}

/// True when V35 must flag an alignment: either the overall verdict is
/// contradicted or at least one slot verdict is contradicted.
pub fn v35_flags(verdict: AlignmentVerdict, slot_verdicts: &[AlignmentVerdict]) -> bool {
    verdict == AlignmentVerdict::Contradicted || slot_verdicts.contains(&AlignmentVerdict::Contradicted)
}

/// Pure single-alignment V35 check.
pub fn check_v35_alignment(alignment: &AlignmentRecord) -> Option<Finding> {
    let slot_verdicts: Vec<AlignmentVerdict> =
        alignment.slots.iter().map(|slot| slot.verdict).collect();
    if !v35_flags(alignment.verdict, &slot_verdicts) {
        return None;
    }
    let contradicted_slots: Vec<&str> = alignment
        .slots
        .iter()
        .filter(|slot| slot.verdict == AlignmentVerdict::Contradicted)
        .map(|slot| slot.slot.as_str())
        .collect();
    if !contradicted_slots.is_empty() {
        Some(Finding {
            rule: "V35".to_string(),
            severity: Severity::Warning,
            record: Some(alignment.record.clone()),
            message: format!(
                "alignment {} ({}) contradicts record on slot(s) {}; flagged for human review (V35)",
                alignment.id,
                alignment.source_id,
                contradicted_slots.join(", ")
            ),
        })
    } else {
        Some(Finding {
            rule: "V35".to_string(),
            severity: Severity::Warning,
            record: Some(alignment.record.clone()),
            message: format!(
                "alignment {} ({}) has verdict \"contradicted\"; flagged for human review (V35)",
                alignment.id, alignment.source_id
            ),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;
    use serde_json::json;

    fn span(quote: &str, start: Option<i64>, end: Option<i64>) -> CheckableSpan {
        CheckableSpan {
            quote: quote.to_string(),
            start_byte: start.map(Value::from),
            end_byte: end.map(Value::from),
        }
    }

    fn slot(name: &str, span: Option<CheckableSpan>) -> CheckableSlot {
        CheckableSlot {
            slot: name.to_string(),
            span,
        }
    }

    #[test]
    fn verdict_serde_spellings_and_roundtrip() {
        let cases = [
            (AlignmentVerdict::Supported, "\"supported\""),
            (AlignmentVerdict::Partly, "\"partly\""),
            (AlignmentVerdict::Contradicted, "\"contradicted\""),
            (AlignmentVerdict::NotStated, "\"not-stated\""),
            (AlignmentVerdict::Unreadable, "\"unreadable\""),
        ];
        for (verdict, json_text) in cases {
            assert_eq!(serde_json::to_string(&verdict).unwrap(), json_text);
            let parsed: AlignmentVerdict = serde_json::from_str(json_text).unwrap();
            assert_eq!(parsed, verdict);
            assert_eq!(AlignmentVerdict::parse(verdict.as_str()), Some(verdict));
            assert_eq!(verdict.as_str(), json_text.trim_matches('"'));
        }
        assert_eq!(AlignmentVerdict::parse("maybe"), None);
    }

    #[test]
    fn derive_record_verdict_five_steps() {
        use AlignmentVerdict::*;
        assert_eq!(derive_record_verdict(&[]), Unreadable);
        assert_eq!(derive_record_verdict(&[Contradicted, Supported]), Contradicted);
        assert_eq!(derive_record_verdict(&[Unreadable, Unreadable]), Unreadable);
        assert_eq!(derive_record_verdict(&[Supported, Supported]), Supported);
        assert_eq!(derive_record_verdict(&[Supported, NotStated]), Partly);
        assert_eq!(derive_record_verdict(&[Partly]), Partly);
        assert_eq!(derive_record_verdict(&[Partly, Unreadable]), Partly);
        assert_eq!(derive_record_verdict(&[Supported, Unreadable]), Partly);
        assert_eq!(derive_record_verdict(&[NotStated]), NotStated);
        assert_eq!(derive_record_verdict(&[NotStated, Unreadable]), NotStated);
    }

    #[test]
    fn check_span_ok_and_skips_spanless_slots() {
        let slots = vec![
            slot("empty", None),
            slot("ascii", Some(span("quick brown", Some(4), Some(15)))),
        ];
        let capture = b"the quick brown fox";
        let result = check_alignment_span_entries(&slots, capture);
        assert!(result.ok);
        assert!(result.issues.is_empty());
    }

    #[test]
    fn check_span_omitted_range_searches_subsequence() {
        let slots = vec![slot("found", Some(span("quick brown", None, None)))];
        let result = check_alignment_span_entries(&slots, b"the quick brown fox");
        assert!(result.ok);

        let missing = check_alignment_span_entries(
            &[slot("missing", Some(span("slow green", None, None)))],
            b"the quick brown fox",
        );
        assert!(!missing.ok);
        assert_eq!(missing.issues.len(), 1);
        assert_eq!(missing.issues[0].slot, "missing");
        assert_eq!(missing.issues[0].code, SpanCheckIssueCode::QuoteNotFound);
        assert_eq!(
            missing.issues[0].message,
            "slot \"missing\": quoted span not found in capture bytes"
        );

        let longer = check_alignment_span_entries(
            &[slot("long", Some(span("the quick brown fox jumped", None, None)))],
            b"the quick brown fox",
        );
        assert_eq!(longer.issues[0].code, SpanCheckIssueCode::QuoteNotFound);
    }

    #[test]
    fn check_span_missing_quote_and_range_errors() {
        let empty = check_alignment_span_entries(
            &[slot("q", Some(span("", None, None)))],
            b"anything",
        );
        assert_eq!(empty.issues.len(), 1);
        assert_eq!(empty.issues[0].code, SpanCheckIssueCode::MissingQuote);
        assert_eq!(
            empty.issues[0].message,
            "slot \"q\": span quote must be non-empty"
        );

        let cases: Vec<(Option<Value>, Option<Value>, &str)> = vec![
            (None, Some(json!(5)), "[undefined, 5)"),
            (Some(json!(0)), None, "[0, undefined)"),
            (Some(json!(5)), Some(json!(4)), "[5, 4)"),
            (Some(json!(-1)), Some(json!(2)), "[-1, 2)"),
            (Some(json!(1.5)), Some(json!(2)), "[1.5, 2)"),
            (Some(json!("0")), Some(json!(2)), "[0, 2)"),
            (Some(json!(0)), Some(json!(null)), "[0, undefined)"),
        ];
        for (start, end, shown) in cases {
            let slots = vec![slot(
                "r",
                Some(CheckableSpan {
                    quote: "a".to_string(),
                    start_byte: start,
                    end_byte: end,
                }),
            )];
            let result = check_alignment_span_entries(&slots, b"abc");
            assert_eq!(result.issues.len(), 1, "range {shown}");
            assert_eq!(result.issues[0].code, SpanCheckIssueCode::InvalidRange);
            assert_eq!(
                result.issues[0].message,
                format!("slot \"r\": invalid byte range {shown}")
            );
        }
    }

    #[test]
    fn check_span_accepts_integral_float_json_numbers() {
        let parsed: CheckableSlot =
            serde_json::from_value(json!({ "slot": "f", "span": { "quote": "bc", "startByte": 1.0, "endByte": 3.0 } }))
                .unwrap();
        let result = check_alignment_span_entries(&[parsed], b"abcd");
        assert!(result.ok, "{:?}", result.issues);
    }

    #[test]
    fn check_span_out_of_bounds_and_mismatch_messages() {
        let oob = check_alignment_span_entries(
            &[slot("o", Some(span("cd", Some(2), Some(5))))],
            b"abcd",
        );
        assert_eq!(oob.issues[0].code, SpanCheckIssueCode::OutOfBounds);
        assert_eq!(
            oob.issues[0].message,
            "slot \"o\": byte range [2, 5) exceeds capture length 4"
        );

        let mismatch = check_alignment_span_entries(
            &[slot("m", Some(span("ce", Some(2), Some(4))))],
            b"abcd",
        );
        assert_eq!(mismatch.issues[0].code, SpanCheckIssueCode::SpanMismatch);
        assert_eq!(
            mismatch.issues[0].message,
            "slot \"m\": quoted span does not match capture bytes at [2, 4)"
        );

        // Equal-length slice with one different byte.
        let one_byte = check_alignment_span_entries(
            &[slot("b", Some(span("cX", Some(2), Some(4))))],
            b"abcd",
        );
        assert_eq!(one_byte.issues[0].code, SpanCheckIssueCode::SpanMismatch);
    }

    #[test]
    fn check_span_utf8_multibyte_byte_offsets() {
        let capture = "Le café coûte 5 €".as_bytes();
        let quote = "coûte";
        let start = capture
            .windows(quote.len())
            .position(|window| window == quote.as_bytes())
            .unwrap() as i64;
        let end = start + quote.len() as i64;
        let slots = vec![slot("u", Some(span(quote, Some(start), Some(end))))];
        assert!(check_alignment_span_entries(&slots, capture).ok);

        // Character offsets instead of byte offsets hit the wrong bytes.
        let char_start = "Le café ".chars().count() as i64;
        let wrong = check_alignment_span_entries(
            &[slot("u", Some(span(quote, Some(char_start), Some(char_start + quote.len() as i64))))],
            capture,
        );
        assert_eq!(wrong.issues[0].code, SpanCheckIssueCode::SpanMismatch);

        // Omitted range finds the quote across multibyte text.
        assert!(check_alignment_span_entries(&[slot("u", Some(span(quote, None, None)))], capture).ok);
    }

    #[test]
    fn span_check_result_serde_shape() {
        let result = check_alignment_span_entries(
            &[slot("m", Some(span("x", Some(0), Some(1))))],
            b"ab",
        );
        let value = serde_json::to_value(&result).unwrap();
        assert_eq!(value["ok"], json!(false));
        assert_eq!(value["issues"][0]["slot"], json!("m"));
        assert_eq!(value["issues"][0]["code"], json!("span-mismatch"));
        let roundtrip: SpanCheckResult = serde_json::from_value(value).unwrap();
        assert_eq!(roundtrip, result);
    }

    #[test]
    fn alignment_record_roundtrip_and_selection_fields() {
        let record = AlignmentRecord {
            id: "align-1".to_string(),
            record: RecordRef {
                kind: "position".to_string(),
                id: "pos-1".to_string(),
            },
            source_id: "s-1".to_string(),
            capture_hash: "a".repeat(64),
            dataset_hash: "b".repeat(64),
            model_id: "model-x".to_string(),
            model_family: Some("family-y".to_string()),
            rubric_hash: "c".repeat(64),
            evaluated_at: "2026-11-12T03:04:05Z".to_string(),
            verdict: AlignmentVerdict::Partly,
            slots: vec![SlotAlignmentResult {
                slot: "holder".to_string(),
                verdict: AlignmentVerdict::Supported,
                span: Some(AlignmentSpan {
                    quote: "Alice".to_string(),
                    start_byte: Some(0),
                    end_byte: Some(5),
                    page: Some(1),
                    page_end: Some(2),
                    start_line: Some(3),
                    end_line: Some(4),
                }),
                probability: Some(0.75),
                confidence: Some(0.9),
                flag: None,
            }],
            disagreement: Some(false),
            policy_route: Some("desk".to_string()),
        };
        let value = serde_json::to_value(&record).unwrap();
        assert_eq!(value["sourceId"], json!("s-1"));
        assert_eq!(value["captureHash"], json!("a".repeat(64)));
        assert_eq!(value["modelFamily"], json!("family-y"));
        assert_eq!(value["policyRoute"], json!("desk"));
        assert_eq!(value["slots"][0]["span"]["startByte"], json!(0));
        assert_eq!(value["slots"][0]["verdict"], json!("supported"));
        let roundtrip: AlignmentRecord = serde_json::from_value(value).unwrap();
        assert_eq!(roundtrip, record);
    }

    #[test]
    fn json_value_parsers_accept_all_shapes() {
        let verdicts = verdicts_from_json_value(&json!([
            "supported",
            { "verdict": "contradicted", "slot": "a" }
        ]))
        .unwrap();
        assert_eq!(
            verdicts,
            vec![AlignmentVerdict::Supported, AlignmentVerdict::Contradicted]
        );
        assert_eq!(
            verdicts_from_json_value(&json!({ "slots": [{ "verdict": "partly" }] })).unwrap(),
            vec![AlignmentVerdict::Partly]
        );
        assert!(verdicts_from_json_value(&json!({ "verdict": "partly" })).is_err());

        let line = json!({ "slots": [{ "slot": "a", "span": { "quote": "ok" } }] });
        let slots = checkable_slots_from_json_value(&line).unwrap();
        assert_eq!(slots.len(), 1);
        assert_eq!(slots[0].slot, "a");
        let single = checkable_slots_from_json_value(&json!({ "slot": "b" })).unwrap();
        assert_eq!(single[0].slot, "b");
        assert!(checkable_slots_from_json_value(&json!({ "slots": {} })).is_err());
    }

    proptest! {
        #[test]
        fn prop_derive_record_verdict_is_permutation_invariant(
            verdicts in prop::collection::vec(
                prop_oneof![
                    Just(AlignmentVerdict::Supported),
                    Just(AlignmentVerdict::Partly),
                    Just(AlignmentVerdict::Contradicted),
                    Just(AlignmentVerdict::NotStated),
                    Just(AlignmentVerdict::Unreadable),
                ],
                0..12
            ),
            key in any::<u64>(),
        ) {
            let base = derive_record_verdict(&verdicts);
            let mut reversed = verdicts.clone();
            reversed.reverse();
            prop_assert_eq!(derive_record_verdict(&reversed), base);

            let mut rotated = verdicts.clone();
            if !rotated.is_empty() {
                let shift = (key as usize) % rotated.len();
                rotated.rotate_left(shift);
            }
            prop_assert_eq!(derive_record_verdict(&rotated), base);
        }

        #[test]
        fn prop_span_match_tamper_and_utf8(
            prefix in proptest::collection::vec(any::<char>(), 0..8),
            quote in proptest::collection::vec(any::<char>(), 1..8),
            suffix in proptest::collection::vec(any::<char>(), 0..8),
        ) {
            let prefix_text: String = prefix.into_iter().collect();
            let quote_text: String = quote.into_iter().collect();
            let suffix_text: String = suffix.into_iter().collect();
            let mut capture = String::new();
            capture.push_str(&prefix_text);
            capture.push_str(&quote_text);
            capture.push_str(&suffix_text);
            let capture_bytes = capture.as_bytes();
            let start = prefix_text.len() as i64;
            let end = start + quote_text.len() as i64;

            // Exact range matches.
            let exact = check_alignment_span_entries(
                &[slot("q", Some(span(&quote_text, Some(start), Some(end))))],
                capture_bytes,
            );
            prop_assert!(exact.ok, "{:?}", exact.issues);

            // Omitted range finds the quote.
            let search = check_alignment_span_entries(
                &[slot("q", Some(span(&quote_text, None, None)))],
                capture_bytes,
            );
            prop_assert!(search.ok, "{:?}", search.issues);

            // One byte tampered inside the range mismatches.
            let mut tampered = capture_bytes.to_vec();
            let first_byte = tampered[start as usize];
            tampered[start as usize] = first_byte.wrapping_add(1);
            let mismatch = check_alignment_span_entries(
                &[slot("q", Some(span(&quote_text, Some(start), Some(end))))],
                &tampered,
            );
            prop_assert!(!mismatch.ok);
            prop_assert_eq!(mismatch.issues.len(), 1);
            prop_assert_eq!(mismatch.issues[0].code, SpanCheckIssueCode::SpanMismatch);

            // Shifting either boundary by one byte breaks an exact match.
            let out_of_bounds = check_alignment_span_entries(
                &[slot("q", Some(span(&quote_text, Some(start), Some(capture_bytes.len() as i64 + 1))))],
                capture_bytes,
            );
            prop_assert!(!out_of_bounds.ok);
            prop_assert_eq!(out_of_bounds.issues[0].code, SpanCheckIssueCode::OutOfBounds);
        }

        #[test]
        fn prop_span_check_never_panics_on_symbolic_ranges(
            start in -8i64..40i64,
            end in -8i64..40i64,
            quote_len in 1usize..6usize,
        ) {
            let quote: String = "a".repeat(quote_len);
            let capture = b"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
            let result = check_alignment_span_entries(
                &[slot("q", Some(span(&quote, Some(start), Some(end))))],
                capture,
            );
            prop_assert_eq!(result.ok, result.issues.is_empty());
            if !result.ok {
                prop_assert!(matches!(
                    result.issues[0].code,
                    SpanCheckIssueCode::InvalidRange
                        | SpanCheckIssueCode::OutOfBounds
                        | SpanCheckIssueCode::SpanMismatch
                ));
            }
        }
    }
}
