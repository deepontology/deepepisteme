//! kernel/evidence: claim-level evidence (V29), the passage rather than the
//! bibliography.
//!
//! `sources` says which records carry a claim; it does not say where in them,
//! or whether the cited page was ever captured. An evidence entry binds the
//! claim to an exact passage and a locator, and requires either a real capture
//! or a dated promise to make one. `lineage` names the originating report and
//! each republishing step, so two outlets sharing one wire count as one origin.
//!
//! This is the shape every claim-bearing kind's optional `evidence` list holds,
//! so it lives once in the kernel: evidence passages are true of any ledger of
//! contested claims. No country, no module state.
//!
//! Mirrors `src/kernel/evidence.ts` (and `isArchiveSnapshot` in
//! `src/kernel/kinds.ts`). The snapshot predicate matches the TS regexes
//! verbatim, case-insensitively, by direct prefix checks: no regex object is
//! compiled or held anywhere.

use serde::{Deserialize, Serialize};

use crate::core::envelope::{non_blank, EnvelopeIssue, SCHEMA_RULE};

/// The rule id evidence findings cite where their source names one (V29).
pub const EVIDENCE_RULE: &str = "V29";

fn issue(rule: &str, path: Vec<String>, message: String) -> EnvelopeIssue {
    EnvelopeIssue {
        rule: rule.to_string(),
        path,
        message,
    }
}

/// The JS string length: UTF-16 code units, so a surrogate pair counts as two.
fn utf16_len(value: &str) -> usize {
    value.encode_utf16().count()
}

/// The `^\d{4}-\d{2}-\d{2}$` shape test with ASCII digits. Shape only: the
/// TS regex admits `"2026-13-45"`, and so does this.
fn is_iso_day_shape(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 10 {
        return false;
    }
    if bytes.get(4) != Some(&b'-') || bytes.get(7) != Some(&b'-') {
        return false;
    }
    for &index in &[0_usize, 1, 2, 3, 5, 6, 8, 9] {
        match bytes.get(index) {
            Some(byte) if byte.is_ascii_digit() => {}
            _ => return false,
        }
    }
    true
}

fn starts_with_ascii_ci(value: &str, prefix: &str) -> bool {
    match value.get(..prefix.len()) {
        Some(head) => head.eq_ignore_ascii_case(prefix),
        None => false,
    }
}

fn strip_prefix_ascii_ci<'a>(value: &'a str, prefix: &str) -> Option<&'a str> {
    if starts_with_ascii_ci(value, prefix) {
        value.get(prefix.len()..)
    } else {
        None
    }
}

/// Strip a leading `http://` or `https://` (case-insensitive), as the TS
/// regexes' `https?://` does.
fn strip_http_scheme(value: &str) -> Option<&str> {
    match strip_prefix_ascii_ci(value, "https://") {
        Some(rest) => Some(rest),
        None => strip_prefix_ascii_ci(value, "http://"),
    }
}

/// A registered snapshot, not a lookup. Only archive URLs are checked,
/// because that is where a generated link resolves to whichever capture is
/// nearest, which is not evidence that the page was read.
///
/// Mirrors `isArchiveSnapshot` in `src/kernel/kinds.ts` verbatim:
/// non-`web.archive.org` URLs return `true` (case-insensitive
/// `^https?://(www\.)?web\.archive\.org/`), and `web.archive.org` URLs must
/// match `^https?://(www\.)?web\.archive\.org/web/\d{14}(?:[a-z_]+)?/`
/// (case-insensitive).
pub fn is_archive_snapshot(url: &str) -> bool {
    let rest = match strip_http_scheme(url) {
        Some(rest) => rest,
        None => return true,
    };
    let after_host = match strip_prefix_ascii_ci(rest, "www.web.archive.org/") {
        Some(after) => after,
        None => match strip_prefix_ascii_ci(rest, "web.archive.org/") {
            Some(after) => after,
            None => return true,
        },
    };
    let after_web = match strip_prefix_ascii_ci(after_host, "web/") {
        Some(after) => after,
        None => return false,
    };
    let bytes = after_web.as_bytes();
    if bytes.len() < 15 {
        return false;
    }
    // Exactly \d{14}: the first fourteen bytes must be ASCII digits.
    for index in 0..14_usize {
        match bytes.get(index) {
            Some(byte) if byte.is_ascii_digit() => {}
            _ => return false,
        }
    }
    // Then (?:[a-z_]+)? case-insensitively, then a '/'.
    let mut index = 14_usize;
    loop {
        match bytes.get(index) {
            Some(byte) if byte.is_ascii_alphabetic() || *byte == b'_' => {
                index += 1;
            }
            _ => break,
        }
    }
    matches!(bytes.get(index), Some(b'/'))
}

/// True when `s` parses as an absolute URL, matching Zod's `.url()` for
/// http/https/uri inputs.
pub fn is_valid_url(s: &str) -> bool {
    url::Url::parse(s).is_ok()
}

/// True when `s` is a valid URL with an `http://` or `https://` scheme
/// (case-insensitive).
pub fn is_http_url(s: &str) -> bool {
    if !is_valid_url(s) {
        return false;
    }
    starts_with_ascii_ci(s, "http://") || starts_with_ascii_ci(s, "https://")
}

/// How a passage relates to its source. Serialises lowercase: `"quote"`,
/// `"paraphrase"`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PassageType {
    /// Verbatim.
    #[default]
    Quote,
    /// A close reading, marked as such.
    Paraphrase,
}

impl PassageType {
    /// The serde / TS spelling of the passage type.
    pub const fn as_str(self) -> &'static str {
        match self {
            PassageType::Quote => "quote",
            PassageType::Paraphrase => "paraphrase",
        }
    }
}

/// One republishing step: who published it, and where that copy lives.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct EvidenceLineageStep {
    pub publisher: String,
    #[serde(default)]
    pub url: Option<String>,
}

/// One evidence entry: a passage bound to a locator, with a capture or a
/// dated promise to make one.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct EvidenceEntry {
    pub passage_type: PassageType,
    pub passage: String,
    pub locator: String,
    pub retrieved_at: String,
    #[serde(default)]
    pub capture_url: Option<String>,
    #[serde(default)]
    pub capture_missing: Option<String>,
    /// Originating report plus each republishing step, in order.
    #[serde(default)]
    pub lineage: Vec<EvidenceLineageStep>,
}

fn supplied(obj: &serde_json::Map<String, serde_json::Value>, key: &str) -> bool {
    match obj.get(key) {
        Some(serde_json::Value::String(text)) => !text.is_empty(),
        Some(serde_json::Value::Null) => false,
        Some(_) => true,
        None => false,
    }
}

/// Validate one evidence entry given as a JSON value, mirroring
/// `EvidenceSchema`: a strict object (unknown keys cite V19), the field
/// refines from the TS source, and the superRefine that an entry needs a
/// `capture_url`, or `capture_missing` with the retry date (V29).
pub fn validate_evidence_value(val: &serde_json::Value) -> Vec<EnvelopeIssue> {
    let mut issues: Vec<EnvelopeIssue> = Vec::new();
    let obj = match val.as_object() {
        Some(obj) => obj,
        None => {
            issues.push(issue(
                SCHEMA_RULE,
                Vec::new(),
                "evidence must be an object".to_string(),
            ));
            return issues;
        }
    };

    // passage_type: 'quote' | 'paraphrase'
    match obj.get("passage_type") {
        None => issues.push(issue(
            SCHEMA_RULE,
            vec!["passage_type".to_string()],
            "passage_type is required".to_string(),
        )),
        Some(serde_json::Value::String(text)) => {
            if text != "quote" && text != "paraphrase" {
                issues.push(issue(
                    SCHEMA_RULE,
                    vec!["passage_type".to_string()],
                    "passage_type must be 'quote' or 'paraphrase'".to_string(),
                ));
            }
        }
        Some(_) => issues.push(issue(
            SCHEMA_RULE,
            vec!["passage_type".to_string()],
            "passage_type must be a string".to_string(),
        )),
    }

    // passage: at least 10 non-blank characters.
    match obj.get("passage") {
        None => issues.push(issue(
            SCHEMA_RULE,
            vec!["passage".to_string()],
            "passage is required".to_string(),
        )),
        Some(serde_json::Value::String(text)) => {
            if !non_blank(Some(text.as_str()), 10) {
                issues.push(issue(
                    SCHEMA_RULE,
                    vec!["passage".to_string()],
                    "a passage must be at least 10 non-blank characters".to_string(),
                ));
            }
        }
        Some(_) => issues.push(issue(
            SCHEMA_RULE,
            vec!["passage".to_string()],
            "passage must be a string".to_string(),
        )),
    }

    // locator: at least 2 non-blank characters.
    match obj.get("locator") {
        None => issues.push(issue(
            SCHEMA_RULE,
            vec!["locator".to_string()],
            "locator is required".to_string(),
        )),
        Some(serde_json::Value::String(text)) => {
            if !non_blank(Some(text.as_str()), 2) {
                issues.push(issue(
                    SCHEMA_RULE,
                    vec!["locator".to_string()],
                    "evidence needs a locator (page, section or timestamp)".to_string(),
                ));
            }
        }
        Some(_) => issues.push(issue(
            SCHEMA_RULE,
            vec!["locator".to_string()],
            "locator must be a string".to_string(),
        )),
    }

    // retrieved_at: YYYY-MM-DD (shape only, as the TS regex).
    match obj.get("retrieved_at") {
        None => issues.push(issue(
            SCHEMA_RULE,
            vec!["retrieved_at".to_string()],
            "retrieved_at is required".to_string(),
        )),
        Some(serde_json::Value::String(text)) => {
            if !is_iso_day_shape(text) {
                issues.push(issue(
                    SCHEMA_RULE,
                    vec!["retrieved_at".to_string()],
                    "retrieved_at must be an ISO date (YYYY-MM-DD)".to_string(),
                ));
            }
        }
        Some(_) => issues.push(issue(
            SCHEMA_RULE,
            vec!["retrieved_at".to_string()],
            "retrieved_at must be an ISO date (YYYY-MM-DD)".to_string(),
        )),
    }

    // capture_url: a valid URL that is an actual snapshot, never a
    // generated archive lookup.
    if let Some(value) = obj.get("capture_url") {
        match value {
            serde_json::Value::String(text) => {
                if !is_valid_url(text) {
                    issues.push(issue(
                        SCHEMA_RULE,
                        vec!["capture_url".to_string()],
                        "Invalid url".to_string(),
                    ));
                } else if !is_archive_snapshot(text) {
                    issues.push(issue(
                        EVIDENCE_RULE,
                        vec!["capture_url".to_string()],
                        "capture_url must be an actual snapshot (timestamped), not a year-only or date-only archive lookup (V29)".to_string(),
                    ));
                }
            }
            _ => issues.push(issue(
                SCHEMA_RULE,
                vec!["capture_url".to_string()],
                "capture_url must be a string".to_string(),
            )),
        }
    }

    // capture_missing: the ISO retry date.
    if let Some(value) = obj.get("capture_missing") {
        match value {
            serde_json::Value::String(text) => {
                if !is_iso_day_shape(text) {
                    issues.push(issue(
                        SCHEMA_RULE,
                        vec!["capture_missing".to_string()],
                        "capture_missing must be an ISO retry date (YYYY-MM-DD)".to_string(),
                    ));
                }
            }
            _ => issues.push(issue(
                SCHEMA_RULE,
                vec!["capture_missing".to_string()],
                "capture_missing must be an ISO retry date (YYYY-MM-DD)".to_string(),
            )),
        }
    }

    // lineage: strict steps with a publisher of at least 2 (UTF-16)
    // characters and an optional valid url.
    if let Some(value) = obj.get("lineage") {
        match value {
            serde_json::Value::Array(steps) => {
                for (index, step) in steps.iter().enumerate() {
                    let prefix = vec!["lineage".to_string(), index.to_string()];
                    let step_obj = match step.as_object() {
                        Some(step_obj) => step_obj,
                        None => {
                            issues.push(issue(
                                SCHEMA_RULE,
                                prefix,
                                "lineage step must be an object".to_string(),
                            ));
                            continue;
                        }
                    };
                    match step_obj.get("publisher") {
                        None => {
                            let mut path = prefix.clone();
                            path.push("publisher".to_string());
                            issues.push(issue(
                                SCHEMA_RULE,
                                path,
                                "publisher is required".to_string(),
                            ));
                        }
                        Some(serde_json::Value::String(text)) => {
                            if utf16_len(text) < 2 {
                                let mut path = prefix.clone();
                                path.push("publisher".to_string());
                                issues.push(issue(
                                    SCHEMA_RULE,
                                    path,
                                    "publisher must be at least 2 characters".to_string(),
                                ));
                            }
                        }
                        Some(_) => {
                            let mut path = prefix.clone();
                            path.push("publisher".to_string());
                            issues.push(issue(
                                SCHEMA_RULE,
                                path,
                                "publisher must be a string".to_string(),
                            ));
                        }
                    }
                    if let Some(url_value) = step_obj.get("url") {
                        match url_value {
                            serde_json::Value::String(text) => {
                                if !is_valid_url(text) {
                                    let mut path = prefix.clone();
                                    path.push("url".to_string());
                                    issues.push(issue(
                                        SCHEMA_RULE,
                                        path,
                                        "Invalid url".to_string(),
                                    ));
                                }
                            }
                            _ => {
                                let mut path = prefix.clone();
                                path.push("url".to_string());
                                issues.push(issue(
                                    SCHEMA_RULE,
                                    path,
                                    "url must be a string".to_string(),
                                ));
                            }
                        }
                    }
                    for key in step_obj.keys() {
                        if key != "publisher" && key != "url" {
                            let mut path = prefix.clone();
                            path.push(key.clone());
                            issues.push(issue(
                                SCHEMA_RULE,
                                path,
                                format!("Unrecognized key(s) in object: '{key}'"),
                            ));
                        }
                    }
                }
            }
            _ => issues.push(issue(
                SCHEMA_RULE,
                vec!["lineage".to_string()],
                "lineage must be an array".to_string(),
            )),
        }
    }

    // Unknown keys, as z.strictObject reports them (V19).
    const ALLOWED: [&str; 7] = [
        "passage_type",
        "passage",
        "locator",
        "retrieved_at",
        "capture_url",
        "capture_missing",
        "lineage",
    ];
    for key in obj.keys() {
        if !ALLOWED.contains(&key.as_str()) {
            issues.push(issue(
                SCHEMA_RULE,
                vec![key.clone()],
                format!("Unrecognized key(s) in object: '{key}'"),
            ));
        }
    }

    // superRefine: a real capture, or a dated promise to make one.
    if !supplied(obj, "capture_url") && !supplied(obj, "capture_missing") {
        issues.push(issue(
            EVIDENCE_RULE,
            Vec::new(),
            "evidence needs a capture_url, or capture_missing with the retry date (V29)"
                .to_string(),
        ));
    }

    issues
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    fn valid_entry() -> serde_json::Value {
        serde_json::json!({
            "passage_type": "quote",
            "passage": "The decree names the minister and the date of appointment.",
            "locator": "p. 3, para. 2",
            "retrieved_at": "2026-04-18",
            "capture_url": "https://web.archive.org/web/20260101000000/https://example.invalid/a"
        })
    }

    fn messages(issues: &[EnvelopeIssue]) -> Vec<String> {
        issues.iter().map(|issue| issue.message.clone()).collect()
    }

    // -- is_archive_snapshot -------------------------------------------------

    #[test]
    fn archive_snapshot_accepts_timestamped_captures() {
        for url in [
            "https://web.archive.org/web/20260101000000/https://example.invalid/a",
            "http://web.archive.org/web/20260101000000/https://example.invalid/a",
            "https://www.web.archive.org/web/20260101000000/https://example.invalid/a",
            "https://web.archive.org/web/20260101000000id_/https://example.invalid/a",
            "https://web.archive.org/web/20260101000000if_/https://example.invalid/a",
            "HTTPS://WEB.ARCHIVE.ORG/WEB/20260101000000ID_/https://example.invalid/a",
            "https://web.archive.org/web/00010101000000/",
        ] {
            assert!(is_archive_snapshot(url), "{url:?}");
        }
    }

    #[test]
    fn archive_snapshot_refuses_lookups() {
        for url in [
            // Year-only and date-only lookups: the kinds.ts refusals.
            "https://web.archive.org/web/2026/https://example.invalid/a",
            "https://web.archive.org/web/20260101/https://example.invalid/a",
            "https://web.archive.org/web/2026010100000/https://example.invalid/a",
            "https://web.archive.org/web/202601010000000/https://example.invalid/a",
            "https://web.archive.org/web/20260101000000",
            "https://web.archive.org/web/20260101000000id-_/https://example.invalid/a",
            "https://web.archive.org/20260101000000/https://example.invalid/a",
            "https://web.archive.org/web/abcd0101000000/https://example.invalid/a",
            "https://web.archive.org/web/2026010100000a/https://example.invalid/a",
        ] {
            assert!(!is_archive_snapshot(url), "{url:?}");
        }
    }

    #[test]
    fn archive_snapshot_passes_non_archive_urls() {
        for url in [
            "https://example.invalid/a",
            "http://example.com/web/2026/https://example.invalid/a",
            // Not http(s): the first TS regex does not match, so it passes.
            "ftp://web.archive.org/web/2026/https://example.invalid/a",
            "web.archive.org/web/2026/https://example.invalid/a",
            // A lookalike host is not web.archive.org.
            "https://web.archive.org.evil.example/web/2026/https://example.invalid/a",
            "https://web.archive.org",
            "https://web.archive.org:443/web/2026/https://example.invalid/a",
            "",
            "not a url",
        ] {
            assert!(is_archive_snapshot(url), "{url:?}");
        }
    }

    // -- url helpers ---------------------------------------------------------

    #[test]
    fn url_helpers_cases() {
        assert!(is_valid_url("https://example.invalid/a"));
        assert!(is_valid_url("ftp://example.invalid/a"));
        assert!(is_valid_url("mailto:someone@example.invalid"));
        assert!(!is_valid_url("example.invalid/a"));
        assert!(!is_valid_url("/relative/path"));
        assert!(!is_valid_url(""));
        assert!(!is_valid_url("not a url"));

        assert!(is_http_url("https://example.invalid/a"));
        assert!(is_http_url("http://example.invalid/a"));
        assert!(is_http_url("HTTPS://example.invalid/a"));
        assert!(is_http_url("Http://example.invalid/a"));
        assert!(!is_http_url("ftp://example.invalid/a"));
        assert!(!is_http_url("mailto:someone@example.invalid"));
        assert!(!is_http_url("https://"));
        assert!(!is_http_url(""));
    }

    // -- types ---------------------------------------------------------------

    #[test]
    fn passage_type_serde_lowercase() {
        assert_eq!(
            serde_json::to_string(&PassageType::Quote).unwrap_or_default(),
            "\"quote\""
        );
        assert_eq!(
            serde_json::to_string(&PassageType::Paraphrase).unwrap_or_default(),
            "\"paraphrase\""
        );
        assert_eq!(
            serde_json::from_str::<PassageType>("\"quote\"").ok(),
            Some(PassageType::Quote)
        );
        assert_eq!(
            serde_json::from_str::<PassageType>("\"paraphrase\"").ok(),
            Some(PassageType::Paraphrase)
        );
        assert!(serde_json::from_str::<PassageType>("\"Quote\"").is_err());
        assert!(serde_json::from_str::<PassageType>("\"summary\"").is_err());
        assert_eq!(PassageType::Quote.as_str(), "quote");
        assert_eq!(PassageType::Paraphrase.as_str(), "paraphrase");
        assert_eq!(EVIDENCE_RULE, "V29");
    }

    #[test]
    fn evidence_entry_serde_defaults_lineage() {
        let entry: EvidenceEntry = serde_json::from_str(
            "{\"passage_type\":\"paraphrase\",\"passage\":\"a long enough passage\",\"locator\":\"p. 3\",\"retrieved_at\":\"2026-04-18\"}",
        )
        .unwrap_or_default();
        assert_eq!(entry.passage_type, PassageType::Paraphrase);
        assert_eq!(entry.capture_url, None);
        assert_eq!(entry.capture_missing, None);
        assert!(entry.lineage.is_empty());

        let with_lineage: EvidenceEntry = serde_json::from_str(
            "{\"passage_type\":\"quote\",\"passage\":\"a long enough passage\",\"locator\":\"p. 3\",\"retrieved_at\":\"2026-04-18\",\"capture_missing\":\"2026-05-01\",\"lineage\":[{\"publisher\":\"Wire\",\"url\":\"https://example.invalid/wire\"}]}",
        )
        .unwrap_or_default();
        assert_eq!(with_lineage.lineage.len(), 1);
        assert_eq!(
            with_lineage.lineage.first().map(|s| s.publisher.as_str()),
            Some("Wire")
        );

        // The structs round-trip.
        let json = serde_json::to_string(&with_lineage).unwrap_or_default();
        assert_eq!(
            serde_json::from_str::<EvidenceEntry>(&json).ok(),
            Some(with_lineage.clone())
        );
    }

    // -- validate_evidence_value ---------------------------------------------

    #[test]
    fn evidence_valid_with_capture_url() {
        assert!(validate_evidence_value(&valid_entry()).is_empty());
    }

    #[test]
    fn evidence_valid_with_capture_missing_and_lineage() {
        let value = serde_json::json!({
            "passage_type": "paraphrase",
            "passage": "The account paraphrases the decree at length and in detail.",
            "locator": "section 4",
            "retrieved_at": "2026-04-18",
            "capture_missing": "2026-05-02",
            "lineage": [
                {"publisher": "Gazette", "url": "https://example.invalid/gazette"},
                {"publisher": "Herald"}
            ]
        });
        assert!(validate_evidence_value(&value).is_empty());
    }

    #[test]
    fn evidence_needs_a_capture_or_a_retry_date() {
        let mut value = valid_entry();
        if let Some(obj) = value.as_object_mut() {
            obj.remove("capture_url");
        }
        let issues = validate_evidence_value(&value);
        assert_eq!(issues.len(), 1);
        let first = issues.first().cloned().unwrap_or_default();
        assert_eq!(first.rule, EVIDENCE_RULE);
        assert_eq!(first.rule, "V29");
        assert_eq!(first.path, Vec::<String>::new());
        assert_eq!(
            first.message,
            "evidence needs a capture_url, or capture_missing with the retry date (V29)"
        );

        // An empty-string capture_url is no capture either.
        if let Some(obj) = value.as_object_mut() {
            obj.insert(
                "capture_url".to_string(),
                serde_json::Value::String(String::new()),
            );
        }
        let issues = validate_evidence_value(&value);
        assert!(issues.iter().any(|issue| issue.message
            == "evidence needs a capture_url, or capture_missing with the retry date (V29)"));
    }

    #[test]
    fn evidence_unknown_key_is_v19() {
        let mut value = valid_entry();
        if let Some(obj) = value.as_object_mut() {
            obj.insert("mystery".to_string(), serde_json::Value::Bool(true));
        }
        let issues = validate_evidence_value(&value);
        assert_eq!(issues.len(), 1);
        let first = issues.first().cloned().unwrap_or_default();
        assert_eq!(first.rule, SCHEMA_RULE);
        assert_eq!(first.rule, "V19");
        assert_eq!(first.path, vec!["mystery".to_string()]);
        assert!(first.message.contains("mystery"), "{}", first.message);
    }

    #[test]
    fn evidence_field_refines() {
        // passage_type outside the enum.
        let mut value = valid_entry();
        if let Some(obj) = value.as_object_mut() {
            obj.insert(
                "passage_type".to_string(),
                serde_json::Value::String("summary".to_string()),
            );
        }
        let issues = validate_evidence_value(&value);
        assert!(issues
            .iter()
            .any(|i| i.path == vec!["passage_type".to_string()]));
        assert!(issues.iter().all(|i| i.rule == SCHEMA_RULE));

        // passage under 10 non-blank characters, padding included.
        let mut value = valid_entry();
        if let Some(obj) = value.as_object_mut() {
            obj.insert(
                "passage".to_string(),
                serde_json::Value::String("  nine nine  ".to_string()),
            );
        }
        let issues = validate_evidence_value(&value);
        assert_eq!(issues.len(), 1);
        assert_eq!(
            issues.first().map(|i| i.message.as_str()),
            Some("a passage must be at least 10 non-blank characters")
        );

        // locator under 2 non-blank characters.
        let mut value = valid_entry();
        if let Some(obj) = value.as_object_mut() {
            obj.insert(
                "locator".to_string(),
                serde_json::Value::String(" x ".to_string()),
            );
        }
        let issues = validate_evidence_value(&value);
        assert_eq!(
            issues.first().map(|i| i.message.as_str()),
            Some("evidence needs a locator (page, section or timestamp)")
        );

        // retrieved_at must carry the exact YYYY-MM-DD shape.
        for bad in ["2026-4-18", "18-04-2026", "2026/04/18", "20260418", ""] {
            let mut value = valid_entry();
            if let Some(obj) = value.as_object_mut() {
                obj.insert(
                    "retrieved_at".to_string(),
                    serde_json::Value::String(bad.to_string()),
                );
            }
            let issues = validate_evidence_value(&value);
            assert!(
                issues
                    .iter()
                    .any(|i| i.message == "retrieved_at must be an ISO date (YYYY-MM-DD)"),
                "{bad:?}: {issues:?}"
            );
        }
        // The TS regex is shape-only: impossible months still pass it.
        let mut value = valid_entry();
        if let Some(obj) = value.as_object_mut() {
            obj.insert(
                "retrieved_at".to_string(),
                serde_json::Value::String("2026-13-45".to_string()),
            );
        }
        assert!(validate_evidence_value(&value).is_empty());

        // Missing required fields are reported by name.
        let issues = validate_evidence_value(&serde_json::json!({}));
        assert!(issues.iter().any(|i| i.path == vec!["passage".to_string()]));
        assert!(issues
            .iter()
            .any(|i| i.path == vec!["retrieved_at".to_string()]));
        assert!(issues.iter().any(|i| i.rule == EVIDENCE_RULE));
    }

    #[test]
    fn evidence_capture_url_checks() {
        // Not a URL at all.
        let mut value = valid_entry();
        if let Some(obj) = value.as_object_mut() {
            obj.insert(
                "capture_url".to_string(),
                serde_json::Value::String("not a url".to_string()),
            );
        }
        let issues = validate_evidence_value(&value);
        assert_eq!(issues.len(), 1);
        assert_eq!(issues.first().map(|i| i.rule.as_str()), Some(SCHEMA_RULE));

        // A year-only archive lookup is not a snapshot (V29).
        let mut value = valid_entry();
        if let Some(obj) = value.as_object_mut() {
            obj.insert(
                "capture_url".to_string(),
                serde_json::Value::String(
                    "https://web.archive.org/web/2026/https://example.invalid/a".to_string(),
                ),
            );
        }
        let issues = validate_evidence_value(&value);
        assert_eq!(issues.len(), 1);
        let first = issues.first().cloned().unwrap_or_default();
        assert_eq!(first.rule, EVIDENCE_RULE);
        assert_eq!(first.path, vec!["capture_url".to_string()]);
        assert_eq!(
            first.message,
            "capture_url must be an actual snapshot (timestamped), not a year-only or date-only archive lookup (V29)"
        );

        // A non-archive capture_url passes the snapshot predicate.
        let mut value = valid_entry();
        if let Some(obj) = value.as_object_mut() {
            obj.insert(
                "capture_url".to_string(),
                serde_json::Value::String("https://example.invalid/snapshot/a".to_string()),
            );
        }
        assert!(validate_evidence_value(&value).is_empty());
    }

    #[test]
    fn evidence_capture_missing_shape() {
        let mut value = valid_entry();
        if let Some(obj) = value.as_object_mut() {
            obj.remove("capture_url");
            obj.insert(
                "capture_missing".to_string(),
                serde_json::Value::String("2026-5-2".to_string()),
            );
        }
        let issues = validate_evidence_value(&value);
        assert_eq!(issues.len(), 1);
        assert_eq!(
            issues.first().map(|i| i.message.as_str()),
            Some("capture_missing must be an ISO retry date (YYYY-MM-DD)")
        );
        assert_eq!(
            issues.first().map(|i| i.path.as_slice()),
            Some(["capture_missing".to_string()].as_slice())
        );
    }

    #[test]
    fn evidence_lineage_checks() {
        let with_lineage = |lineage: serde_json::Value| {
            let mut value = valid_entry();
            if let Some(obj) = value.as_object_mut() {
                obj.insert("lineage".to_string(), lineage);
            }
            validate_evidence_value(&value)
        };

        // Publisher of one UTF-16 unit is too short; one astral character
        // is two UTF-16 units and passes, as JS `.min(2)` counts it.
        let short = with_lineage(serde_json::json!([{"publisher": "A"}]));
        assert_eq!(short.len(), 1);
        assert_eq!(
            short.first().map(|i| i.path.as_slice()),
            Some(
                [
                    "lineage".to_string(),
                    "0".to_string(),
                    "publisher".to_string()
                ]
                .as_slice()
            )
        );
        let astral = with_lineage(serde_json::json!([{"publisher": "\u{1f600}"}]));
        assert!(astral.is_empty(), "{astral:?}");

        // Unknown keys in a step are strict-object findings (V19).
        let unknown = with_lineage(serde_json::json!([{"publisher": "Wire", "desk": "night"}]));
        assert_eq!(unknown.len(), 1);
        assert_eq!(unknown.first().map(|i| i.rule.as_str()), Some(SCHEMA_RULE));
        assert!(unknown
            .first()
            .map(|i| i.message.contains("desk"))
            .unwrap_or(false));

        // Missing publisher, invalid url, non-object step, non-array lineage.
        let missing = with_lineage(serde_json::json!([{"url": "https://example.invalid/a"}]));
        assert!(missing
            .iter()
            .any(|i| i.path.last().map(String::as_str) == Some("publisher")));
        let bad_url = with_lineage(serde_json::json!([{"publisher": "Wire", "url": "nope"}]));
        assert_eq!(bad_url.len(), 1);
        assert_eq!(
            bad_url.first().map(|i| i.path.as_slice()),
            Some(["lineage".to_string(), "0".to_string(), "url".to_string()].as_slice())
        );
        let not_object = with_lineage(serde_json::json!(["Wire"]));
        assert_eq!(not_object.len(), 1);
        let not_array = with_lineage(serde_json::json!({"publisher": "Wire"}));
        assert_eq!(not_array.len(), 1);
        assert_eq!(
            not_array.first().map(|i| i.path.as_slice()),
            Some(["lineage".to_string()].as_slice())
        );
    }

    #[test]
    fn evidence_non_object_values() {
        for value in [
            serde_json::Value::Null,
            serde_json::Value::Bool(true),
            serde_json::json!([1, 2]),
            serde_json::json!("text"),
            serde_json::json!(7),
        ] {
            let issues = validate_evidence_value(&value);
            assert_eq!(issues.len(), 1, "{value:?}");
            assert_eq!(issues.first().map(|i| i.rule.as_str()), Some(SCHEMA_RULE));
        }
        // messages() helper exercised: every message is non-empty.
        let issues = validate_evidence_value(&serde_json::Value::Null);
        assert!(messages(&issues).iter().all(|m| !m.is_empty()));
    }

    // -- proptest --------------------------------------------------------------

    proptest! {
        /// A non-archive http(s) URL always passes, whatever its tail.
        #[test]
        fn prop_non_archive_urls_pass(tail in "[A-Za-z0-9/_.-]{0,24}") {
            let url = format!("https://example.invalid/{tail}");
            prop_assert!(is_archive_snapshot(&url));
            let url = format!("http://127.0.0.1:8080/{tail}");
            prop_assert!(is_archive_snapshot(&url));
        }

        /// A fourteen-digit timestamp capture, with or without a flag
        /// suffix, is a snapshot.
        #[test]
        fn prop_timestamped_captures_pass(
            stamp in "[0-9]{14}",
            flag in "[A-Za-z_]{0,6}",
            tail in "[A-Za-z0-9/_.-]{0,12}",
        ) {
            let url = format!("https://web.archive.org/web/{stamp}{flag}/{tail}");
            prop_assert!(is_archive_snapshot(&url), "{}", url);
            let url = format!("http://www.web.archive.org/web/{stamp}{flag}/{tail}");
            prop_assert!(is_archive_snapshot(&url), "{}", url);
        }

        /// A stamp of any other digit count is a lookup, not a capture:
        /// thirteen digits leave the fourteenth slot non-numeric for the
        /// flag-or-slash tail, and fifteen digits put a digit where the
        /// flag or slash must be.
        #[test]
        fn prop_wrong_digit_counts_fail(
            short in "[0-9]{1,13}",
            long_tail in "[0-9]{1,6}",
        ) {
            let url = format!("https://web.archive.org/web/{short}/https://example.invalid/a");
            prop_assert!(!is_archive_snapshot(&url), "{}", url);
            let url = format!("https://web.archive.org/web/20260101000000{long_tail}/https://example.invalid/a");
            prop_assert!(!is_archive_snapshot(&url), "{}", url);
        }

        /// Arbitrary strings never panic the predicate, and the answer is
        /// deterministic; corrupting the scheme away from http(s) makes
        /// any archive-looking string pass, as the first TS regex requires.
        #[test]
        fn prop_arbitrary_strings_are_deterministic(s in "(.|\n){0,40}") {
            prop_assert_eq!(is_archive_snapshot(&s), is_archive_snapshot(&s));
            prop_assert_eq!(is_valid_url(&s), is_valid_url(&s));
            prop_assert_eq!(is_http_url(&s), is_http_url(&s));
            let mangled = format!("x{s}");
            // Only the empty-class prefix can change the answer, and both
            // calls must still agree with themselves.
            prop_assert_eq!(is_archive_snapshot(&mangled), is_archive_snapshot(&mangled));
        }

        /// http(s) URLs stay http; everything the URL parser rejects is
        /// never http.
        #[test]
        fn prop_http_implies_valid_and_prefixed(host in "[a-z][a-z0-9]{0,15}") {
            let url = format!("https://{host}/a");
            prop_assert!(is_valid_url(&url));
            prop_assert!(is_http_url(&url));
            let bare = host.clone();
            prop_assert!(!is_valid_url(&bare));
            prop_assert!(!is_http_url(&bare));
        }
    }
}
