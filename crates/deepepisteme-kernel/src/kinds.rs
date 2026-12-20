//! kernel/kinds: the record kinds a ledger of contested claims has, whatever
//! the subject.
//!
//! Slice 2 owns four of them: the source register, the open question, the
//! hypothesis and the independent verification. Each validator here is a
//! strict JSON-value mirror of the Zod schema in `src/kernel/kinds.ts`:
//! unknown keys cite V19 exactly as `z.strictObject` reports them, defaults
//! are applied to the returned value, and the nested shapes (narrative
//! references, hypothesis evidence, reviews, disputes) are checked where
//! the TS composes them. Hypothesis evidence items additionally run the
//! shared claim envelope under the kind name `"hypothesis-evidence"`, as
//! `withClaimEnvelope` does in TS.

use serde::{Deserialize, Serialize};

use crate::core::basis::{Basis, Confidence, Verification};
use crate::core::envelope::{
    check_claim_envelope, is_slug, non_blank, ClaimEnvelopeInput, EnvelopeIssue, SourceRelation,
    SCHEMA_RULE,
};
use crate::evidence::{is_valid_url, EVIDENCE_RULE};
use crate::exceptions::parse_iso_day;
use crate::review::{reviewer_label_matches, reviewer_label_message, REVIEW_RULE};

pub use crate::evidence::is_archive_snapshot;

/// The kinds this slice registers, in the order parse() returns them.
pub const KERNEL_KIND_NAMES: [&str; 4] = ["source", "question", "hypothesis", "verification"];

fn default_source_language_en() -> String {
    "en".to_string()
}

/// The deployment values the kernel schemas validate against.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KindLiterals {
    /// Languages a source may be written in.
    #[serde(default)]
    pub source_languages: Vec<String>,
    /// Default source language when omitted (defaults to `"en"`).
    #[serde(default = "default_source_language_en")]
    pub default_source_language: String,
    /// Languages prose is translated into.
    #[serde(default)]
    pub translated_locales: Vec<String>,
    /// The reviewer labels a review may be signed with.
    #[serde(default)]
    pub reviewer_labels: Vec<String>,
}

impl Default for KindLiterals {
    fn default() -> Self {
        KindLiterals {
            source_languages: Vec::new(),
            default_source_language: default_source_language_en(),
            translated_locales: Vec::new(),
            reviewer_labels: Vec::new(),
        }
    }
}

/// `YYYY`, `YYYY-MM` or `YYYY-MM-DD` with ASCII digits, as the TS date-token
/// regex spells the core. Shape only: `"2026-13-45"` passes.
fn is_date_core(value: &str) -> bool {
    let bytes = value.as_bytes();
    let digit =
        |index: usize| -> bool { matches!(bytes.get(index), Some(byte) if byte.is_ascii_digit()) };
    match bytes.len() {
        4 => digit(0) && digit(1) && digit(2) && digit(3),
        7 => {
            digit(0)
                && digit(1)
                && digit(2)
                && digit(3)
                && bytes.get(4) == Some(&b'-')
                && digit(5)
                && digit(6)
        }
        10 => {
            digit(0)
                && digit(1)
                && digit(2)
                && digit(3)
                && bytes.get(4) == Some(&b'-')
                && digit(5)
                && digit(6)
                && bytes.get(7) == Some(&b'-')
                && digit(8)
                && digit(9)
        }
        _ => false,
    }
}

/// A date token as the interval resolver reads one: YYYY, YYYY-MM or
/// YYYY-MM-DD, the ~, <= and >= prefixed forms, ?, ongoing, or a verified:
/// observation. Every dated record kind validates its dates with this one
/// grammar, so the resolver and the schemas cannot disagree about what a
/// record may say (V21).
///
/// Mirrors the `dateToken` regex in `src/kernel/kinds.ts` verbatim:
/// `^(?:~|<=|>=)?\d{4}(?:-\d{2}(?:-\d{2})?)?$|^(?:\?|ongoing|verified:\d{4}(?:-\d{2}(?:-\d{2})?)?)$`.
pub fn is_valid_date_token(token: &str) -> bool {
    if token == "?" || token == "ongoing" {
        return true;
    }
    if let Some(rest) = token.strip_prefix("verified:") {
        return is_date_core(rest);
    }
    let rest = if let Some(rest) = token.strip_prefix("<=") {
        rest
    } else if let Some(rest) = token.strip_prefix(">=") {
        rest
    } else if let Some(rest) = token.strip_prefix('~') {
        rest
    } else {
        token
    };
    is_date_core(rest)
}

// ---------------------------------------------------------------------------
// Small shared helpers for the strict JSON validators
// ---------------------------------------------------------------------------

fn issue(rule: &str, path: Vec<String>, message: String) -> EnvelopeIssue {
    EnvelopeIssue {
        rule: rule.to_string(),
        path,
        message,
    }
}

fn path_with(prefix: &[String], key: &str) -> Vec<String> {
    let mut path = prefix.to_vec();
    path.push(key.to_string());
    path
}

/// The JS string length: UTF-16 code units, so a surrogate pair counts as two.
fn utf16_len(value: &str) -> usize {
    value.encode_utf16().count()
}

/// The `^\d{4}-\d{2}-\d{2}$` shape test with ASCII digits.
fn is_iso_day_shape(value: &str) -> bool {
    is_date_core(value) && value.len() == 10
}

fn required_str<'a>(
    obj: &'a serde_json::Map<String, serde_json::Value>,
    key: &str,
    prefix: &[String],
    issues: &mut Vec<EnvelopeIssue>,
) -> Option<&'a str> {
    match obj.get(key) {
        None => {
            issues.push(issue(
                SCHEMA_RULE,
                path_with(prefix, key),
                format!("{key} is required"),
            ));
            None
        }
        Some(serde_json::Value::String(text)) => Some(text.as_str()),
        Some(_) => {
            issues.push(issue(
                SCHEMA_RULE,
                path_with(prefix, key),
                format!("{key} must be a string"),
            ));
            None
        }
    }
}

fn optional_str<'a>(
    obj: &'a serde_json::Map<String, serde_json::Value>,
    key: &str,
    prefix: &[String],
    issues: &mut Vec<EnvelopeIssue>,
) -> Option<&'a str> {
    match obj.get(key) {
        None => None,
        Some(serde_json::Value::String(text)) => Some(text.as_str()),
        Some(_) => {
            issues.push(issue(
                SCHEMA_RULE,
                path_with(prefix, key),
                format!("{key} must be a string"),
            ));
            None
        }
    }
}

fn check_min_len(
    value: &str,
    key: &str,
    min: usize,
    prefix: &[String],
    issues: &mut Vec<EnvelopeIssue>,
) {
    if utf16_len(value) < min {
        issues.push(issue(
            SCHEMA_RULE,
            path_with(prefix, key),
            format!("{key} must be at least {min} characters"),
        ));
    }
}

fn check_max_len(
    value: &str,
    key: &str,
    max: usize,
    prefix: &[String],
    issues: &mut Vec<EnvelopeIssue>,
) {
    if utf16_len(value) > max {
        issues.push(issue(
            SCHEMA_RULE,
            path_with(prefix, key),
            format!("{key} must be at most {max} characters"),
        ));
    }
}

fn check_slug_value(value: &str, path: Vec<String>, issues: &mut Vec<EnvelopeIssue>) {
    if !is_slug(value) {
        issues.push(issue(
            SCHEMA_RULE,
            path,
            "ids must be lowercase kebab-case".to_string(),
        ));
    }
}

fn optional_slug(
    obj: &serde_json::Map<String, serde_json::Value>,
    key: &str,
    prefix: &[String],
    issues: &mut Vec<EnvelopeIssue>,
) {
    if let Some(value) = optional_str(obj, key, prefix, issues) {
        check_slug_value(value, path_with(prefix, key), issues);
    }
}

/// When `key` is present it must be a string drawn from `allowed`; returns
/// the string when it is.
fn optional_enum_str<'a>(
    obj: &'a serde_json::Map<String, serde_json::Value>,
    key: &str,
    allowed: &[&str],
    prefix: &[String],
    issues: &mut Vec<EnvelopeIssue>,
) -> Option<&'a str> {
    match obj.get(key) {
        None => None,
        Some(serde_json::Value::String(text)) => {
            if allowed.contains(&text.as_str()) {
                Some(text.as_str())
            } else {
                issues.push(issue(
                    SCHEMA_RULE,
                    path_with(prefix, key),
                    format!("{key} must be one of: {}", allowed.join(", ")),
                ));
                None
            }
        }
        Some(_) => {
            issues.push(issue(
                SCHEMA_RULE,
                path_with(prefix, key),
                format!("{key} must be a string"),
            ));
            None
        }
    }
}

fn check_enum_value(
    value: &str,
    key: &str,
    allowed: &[&str],
    prefix: &[String],
    issues: &mut Vec<EnvelopeIssue>,
) {
    if !allowed.contains(&value) {
        issues.push(issue(
            SCHEMA_RULE,
            path_with(prefix, key),
            format!("{key} must be one of: {}", allowed.join(", ")),
        ));
    }
}

/// Validate an array-of-slugs field when present; returns the string
/// elements (valid or not) so callers can count citations.
fn slug_array(
    obj: &serde_json::Map<String, serde_json::Value>,
    key: &str,
    prefix: &[String],
    issues: &mut Vec<EnvelopeIssue>,
) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    match obj.get(key) {
        None => {}
        Some(serde_json::Value::Array(items)) => {
            for (index, item) in items.iter().enumerate() {
                let mut path = path_with(prefix, key);
                path.push(index.to_string());
                match item {
                    serde_json::Value::String(text) => {
                        check_slug_value(text, path, issues);
                        out.push(text.clone());
                    }
                    _ => issues.push(issue(
                        SCHEMA_RULE,
                        path,
                        "ids must be lowercase kebab-case".to_string(),
                    )),
                }
            }
        }
        Some(_) => issues.push(issue(
            SCHEMA_RULE,
            path_with(prefix, key),
            format!("{key} must be an array"),
        )),
    }
    out
}

fn string_array(
    obj: &serde_json::Map<String, serde_json::Value>,
    key: &str,
    prefix: &[String],
    issues: &mut Vec<EnvelopeIssue>,
) {
    match obj.get(key) {
        None => {}
        Some(serde_json::Value::Array(items)) => {
            for (index, item) in items.iter().enumerate() {
                if !item.is_string() {
                    let mut path = path_with(prefix, key);
                    path.push(index.to_string());
                    issues.push(issue(
                        SCHEMA_RULE,
                        path,
                        format!("{key} entries must be strings"),
                    ));
                }
            }
        }
        Some(_) => issues.push(issue(
            SCHEMA_RULE,
            path_with(prefix, key),
            format!("{key} must be an array"),
        )),
    }
}

fn check_unknown(
    obj: &serde_json::Map<String, serde_json::Value>,
    allowed: &[String],
    prefix: &[String],
    issues: &mut Vec<EnvelopeIssue>,
) {
    for key in obj.keys() {
        if !allowed.contains(key) {
            issues.push(issue(
                SCHEMA_RULE,
                path_with(prefix, key),
                format!("Unrecognized key(s) in object: '{key}'"),
            ));
        }
    }
}

fn allowed_list(names: &[&str]) -> Vec<String> {
    names.iter().map(|name| name.to_string()).collect()
}

/// The `name_<loc>` / `name_<loc>_by` siblings `translatable` declares.
fn translatable_allowed(base: &str, locales: &[String], allowed: &mut Vec<String>) {
    for loc in locales {
        allowed.push(format!("{base}_{loc}"));
        allowed.push(format!("{base}_{loc}_by"));
    }
}

const TRANSLATED_BY_VALUES: [&str; 4] = ["machine", "model-reviewed", "machine-reviewed", "human"];

fn check_translatable(
    obj: &serde_json::Map<String, serde_json::Value>,
    base: &str,
    locales: &[String],
    prefix: &[String],
    issues: &mut Vec<EnvelopeIssue>,
) {
    for loc in locales {
        let key = format!("{base}_{loc}");
        if obj.contains_key(&key) {
            let _ = optional_str(obj, &key, prefix, issues);
        }
        let by_key = format!("{base}_{loc}_by");
        let _ = optional_enum_str(obj, &by_key, &TRANSLATED_BY_VALUES, prefix, issues);
    }
}

fn parse_basis(value: &str) -> Option<Basis> {
    match value {
        "documented" => Some(Basis::Documented),
        "reported" => Some(Basis::Reported),
        "inferred" => Some(Basis::Inferred),
        "unsubstantiated" => Some(Basis::Unsubstantiated),
        _ => None,
    }
}

fn parse_confidence(value: &str) -> Option<Confidence> {
    match value {
        "A" => Some(Confidence::A),
        "B" => Some(Confidence::B),
        "C" => Some(Confidence::C),
        "D" => Some(Confidence::D),
        _ => None,
    }
}

fn parse_verification(value: &str) -> Option<Verification> {
    match value {
        "unflagged" => Some(Verification::Unflagged),
        "verified" => Some(Verification::Verified),
        "needs-primary-source" => Some(Verification::NeedsPrimarySource),
        "disputed" => Some(Verification::Disputed),
        _ => None,
    }
}

fn parse_source_relation(value: &str) -> Option<SourceRelation> {
    match value {
        "direct-record" => Some(SourceRelation::DirectRecord),
        "direct-report" => Some(SourceRelation::DirectReport),
        "corroborated-report" => Some(SourceRelation::CorroboratedReport),
        "single-report" => Some(SourceRelation::SingleReport),
        "inference-from-records" => Some(SourceRelation::InferenceFromRecords),
        "circulating-claim" => Some(SourceRelation::CirculatingClaim),
        _ => None,
    }
}

/// `z.number().int().min(1)` as a count: integral JSON numbers of at
/// least 1, including integral floats like `2.0` as JS numbers allow.
fn int_at_least_one(value: &serde_json::Value) -> Option<usize> {
    let number = value.as_number()?;
    if let Some(signed) = number.as_i64() {
        if signed >= 1 {
            return usize::try_from(signed).ok();
        }
        return None;
    }
    if let Some(unsigned) = number.as_u64() {
        if unsigned >= 1 {
            return usize::try_from(unsigned).ok();
        }
        return None;
    }
    let float = number.as_f64()?;
    if float.fract() == 0.0 && float >= 1.0 {
        return Some(float as usize);
    }
    None
}

/// A typed assertion a narrative claim makes about a canonical record:
/// person (and optionally role/institution slugs), an exact date, and an
/// optional note of at most 400 characters.
fn validate_narrative_reference(
    val: &serde_json::Value,
    prefix: &[String],
    issues: &mut Vec<EnvelopeIssue>,
) {
    let obj = match val.as_object() {
        Some(obj) => obj,
        None => {
            issues.push(issue(
                SCHEMA_RULE,
                prefix.to_vec(),
                "reference must be an object".to_string(),
            ));
            return;
        }
    };
    if let Some(person) = required_str(obj, "person", prefix, issues) {
        check_slug_value(person, path_with(prefix, "person"), issues);
    }
    optional_slug(obj, "role", prefix, issues);
    optional_slug(obj, "institution", prefix, issues);
    match obj.get("on") {
        None => issues.push(issue(
            SCHEMA_RULE,
            path_with(prefix, "on"),
            "on is required".to_string(),
        )),
        Some(serde_json::Value::String(text)) => {
            if !is_iso_day_shape(text) {
                issues.push(issue(
                    SCHEMA_RULE,
                    path_with(prefix, "on"),
                    "a typed reference needs an exact date (YYYY-MM-DD), not a range or a ?"
                        .to_string(),
                ));
            }
        }
        Some(_) => issues.push(issue(
            SCHEMA_RULE,
            path_with(prefix, "on"),
            "a typed reference needs an exact date (YYYY-MM-DD), not a range or a ?".to_string(),
        )),
    }
    if let Some(note) = optional_str(obj, "note", prefix, issues) {
        check_max_len(note, "note", 400, prefix, issues);
    }
    let allowed = allowed_list(&["person", "role", "institution", "on", "note"]);
    check_unknown(obj, &allowed, prefix, issues);
}

fn validate_references_field(
    obj: &serde_json::Map<String, serde_json::Value>,
    prefix: &[String],
    issues: &mut Vec<EnvelopeIssue>,
) {
    match obj.get("references") {
        None => {}
        Some(serde_json::Value::Array(items)) => {
            for (index, item) in items.iter().enumerate() {
                let mut path = path_with(prefix, "references");
                path.push(index.to_string());
                validate_narrative_reference(item, &path, issues);
            }
        }
        Some(_) => issues.push(issue(
            SCHEMA_RULE,
            path_with(prefix, "references"),
            "references must be an array".to_string(),
        )),
    }
}

/// The strict review object, checked against a deployment's reviewer
/// labels exactly as `createReviewSchema` builds it.
fn validate_review_value(
    val: &serde_json::Value,
    prefix: &[String],
    labels: &[String],
    issues: &mut Vec<EnvelopeIssue>,
) {
    let obj = match val.as_object() {
        Some(obj) => obj,
        None => {
            issues.push(issue(
                SCHEMA_RULE,
                prefix.to_vec(),
                "review must be an object".to_string(),
            ));
            return;
        }
    };
    if let Some(by) = required_str(obj, "by", prefix, issues) {
        if !reviewer_label_matches(labels, by) {
            issues.push(issue(
                REVIEW_RULE,
                path_with(prefix, "by"),
                reviewer_label_message(labels),
            ));
        }
    }
    if let Some(date) = required_str(obj, "date", prefix, issues) {
        if !is_iso_day_shape(date) {
            issues.push(issue(
                REVIEW_RULE,
                path_with(prefix, "date"),
                "review date must be an ISO date (YYYY-MM-DD)".to_string(),
            ));
        }
        if parse_iso_day(date).is_none() {
            issues.push(issue(
                REVIEW_RULE,
                path_with(prefix, "date"),
                "review date must be a calendar-valid date (V23)".to_string(),
            ));
        }
    }
    if let Some(method) = required_str(obj, "method", prefix, issues) {
        check_enum_value(
            method,
            "method",
            &[
                "source-check",
                "dedup",
                "attribute",
                "accept-reject",
                "judge",
            ],
            prefix,
            issues,
        );
    }
    let _ = optional_str(obj, "note", prefix, issues);
    let _ = optional_enum_str(obj, "actor", &["human", "agent"], prefix, issues);
    let allowed = allowed_list(&["by", "date", "method", "note", "actor"]);
    check_unknown(obj, &allowed, prefix, issues);
}

/// One dispute, mirroring `DisputeSchema` and `validate_dispute`.
fn validate_dispute_value(
    val: &serde_json::Value,
    prefix: &[String],
    issues: &mut Vec<EnvelopeIssue>,
) {
    let obj = match val.as_object() {
        Some(obj) => obj,
        None => {
            issues.push(issue(
                SCHEMA_RULE,
                prefix.to_vec(),
                "dispute must be an object".to_string(),
            ));
            return;
        }
    };
    if let Some(claim) = required_str(obj, "claim", prefix, issues) {
        if !non_blank(Some(claim), 3) {
            issues.push(issue(
                SCHEMA_RULE,
                path_with(prefix, "claim"),
                "a dispute claim must be at least 3 non-blank characters".to_string(),
            ));
        }
    }
    if let Some(held_by) = required_str(obj, "held_by", prefix, issues) {
        if !non_blank(Some(held_by), 2) {
            issues.push(issue(
                SCHEMA_RULE,
                path_with(prefix, "held_by"),
                "a dispute holder must be at least 2 non-blank characters".to_string(),
            ));
        }
    }
    optional_slug(obj, "source", prefix, issues);
    let _ = optional_str(obj, "assessment", prefix, issues);
    let _ = optional_enum_str(
        obj,
        "status",
        &["open", "adopted", "rejected"],
        prefix,
        issues,
    );
    let _ = optional_str(obj, "resolved_by", prefix, issues);
    let _ = optional_str(obj, "resolved_at", prefix, issues);
    let allowed = allowed_list(&[
        "claim",
        "held_by",
        "source",
        "assessment",
        "status",
        "resolved_by",
        "resolved_at",
    ]);
    check_unknown(obj, &allowed, prefix, issues);
}

/// One evidence finding tested against a hypothesis's falsifier clause:
/// the strict object of `hypothesisEvidenceSchema`, its claim fields, and
/// the claim envelope under `"hypothesis-evidence"`. The envelope refines
/// run only when the item's own schema checks pass, as Zod refinements do.
/// Returns the item with its defaults applied.
fn validate_hypothesis_evidence_item(
    val: &serde_json::Value,
    index: usize,
    literals: &KindLiterals,
    issues: &mut Vec<EnvelopeIssue>,
) -> Option<serde_json::Value> {
    let prefix = vec!["evidence".to_string(), index.to_string()];
    let start = issues.len();
    let obj = match val.as_object() {
        Some(obj) => obj,
        None => {
            issues.push(issue(
                SCHEMA_RULE,
                prefix,
                "evidence finding must be an object".to_string(),
            ));
            return None;
        }
    };

    let _ = optional_str(obj, "falsifier_part", &prefix, issues);
    if let Some(finding) = required_str(obj, "finding", &prefix, issues) {
        check_enum_value(
            finding,
            "finding",
            &["supports", "contradicts", "neutral"],
            &prefix,
            issues,
        );
    }
    if let Some(evidence) = required_str(obj, "evidence", &prefix, issues) {
        check_min_len(evidence, "evidence", 10, &prefix, issues);
    }
    check_translatable(
        obj,
        "evidence",
        &literals.translated_locales,
        &prefix,
        issues,
    );
    let _ = optional_str(obj, "falsifier_progress", &prefix, issues);
    check_translatable(
        obj,
        "falsifier_progress",
        &literals.translated_locales,
        &prefix,
        issues,
    );
    let _ = optional_str(obj, "note", &prefix, issues);
    check_translatable(obj, "note", &literals.translated_locales, &prefix, issues);
    validate_references_field(obj, &prefix, issues);

    // The claim fields (`claimFields` plus the claim axes).
    let _ = optional_enum_str(obj, "confidence", &["A", "B", "C", "D"], &prefix, issues);
    let _ = optional_enum_str(
        obj,
        "basis",
        &["documented", "reported", "inferred", "unsubstantiated"],
        &prefix,
        issues,
    );
    let _ = optional_enum_str(
        obj,
        "verification",
        &["unflagged", "verified", "needs-primary-source", "disputed"],
        &prefix,
        issues,
    );
    let _ = optional_str(obj, "attributed_to", &prefix, issues);
    let _ = optional_str(obj, "reasoning", &prefix, issues);
    let _ = optional_str(obj, "falsifiable_by", &prefix, issues);
    let _ = optional_str(obj, "basis_override_reason", &prefix, issues);
    let _ = optional_enum_str(
        obj,
        "source_relation",
        &[
            "direct-record",
            "direct-report",
            "corroborated-report",
            "single-report",
            "inference-from-records",
            "circulating-claim",
        ],
        &prefix,
        issues,
    );
    if let Some(value) = obj.get("independence") {
        if int_at_least_one(value).is_none() {
            issues.push(issue(
                SCHEMA_RULE,
                path_with(&prefix, "independence"),
                "independence must be an integer of at least 1".to_string(),
            ));
        }
    }
    match obj.get("disputes") {
        None => {}
        Some(serde_json::Value::Array(items)) => {
            for (dispute_index, item) in items.iter().enumerate() {
                let mut path = path_with(&prefix, "disputes");
                path.push(dispute_index.to_string());
                validate_dispute_value(item, &path, issues);
            }
        }
        Some(_) => issues.push(issue(
            SCHEMA_RULE,
            path_with(&prefix, "disputes"),
            "disputes must be an array".to_string(),
        )),
    }
    if let Some(review) = obj.get("review") {
        validate_review_value(
            review,
            &path_with(&prefix, "review"),
            &literals.reviewer_labels,
            issues,
        );
    }
    // Claim fields require at least one cited source by schema, in
    // addition to whatever the envelope would say.
    match obj.get("sources") {
        None => issues.push(issue(
            SCHEMA_RULE,
            path_with(&prefix, "sources"),
            "every claim record needs at least one source".to_string(),
        )),
        Some(serde_json::Value::Array(items)) => {
            if items.is_empty() {
                issues.push(issue(
                    SCHEMA_RULE,
                    path_with(&prefix, "sources"),
                    "every claim record needs at least one source".to_string(),
                ));
            }
            let _ = slug_array(obj, "sources", &prefix, issues);
        }
        Some(_) => {
            let _ = slug_array(obj, "sources", &prefix, issues);
        }
    }

    let mut allowed = allowed_list(&[
        "falsifier_part",
        "finding",
        "evidence",
        "falsifier_progress",
        "note",
        "references",
        "confidence",
        "basis",
        "verification",
        "attributed_to",
        "reasoning",
        "falsifiable_by",
        "basis_override_reason",
        "source_relation",
        "independence",
        "disputes",
        "review",
        "sources",
    ]);
    translatable_allowed("evidence", &literals.translated_locales, &mut allowed);
    translatable_allowed(
        "falsifier_progress",
        &literals.translated_locales,
        &mut allowed,
    );
    translatable_allowed("note", &literals.translated_locales, &mut allowed);
    check_unknown(obj, &allowed, &prefix, issues);

    // The claim envelope, once the item's own schema holds.
    if issues.len() == start {
        let string_field = |key: &str| -> Option<&str> {
            match obj.get(key) {
                Some(serde_json::Value::String(text)) => Some(text.as_str()),
                _ => None,
            }
        };
        let confidence = string_field("confidence")
            .and_then(parse_confidence)
            .unwrap_or(Confidence::B);
        let verification = string_field("verification")
            .and_then(parse_verification)
            .unwrap_or(Verification::Unflagged);
        let sources_len = match obj.get("sources") {
            Some(serde_json::Value::Array(items)) => items.len(),
            _ => 0,
        };
        let input = ClaimEnvelopeInput {
            confidence,
            verification,
            basis: string_field("basis").and_then(parse_basis),
            attributed_to: string_field("attributed_to"),
            reasoning: string_field("reasoning"),
            falsifiable_by: string_field("falsifiable_by"),
            basis_override_reason: string_field("basis_override_reason"),
            has_review: matches!(obj.get("review"), Some(value) if !value.is_null()),
            sources_len,
            source_relation: string_field("source_relation").and_then(parse_source_relation),
            independence: obj.get("independence").and_then(int_at_least_one),
        };
        for mut found in check_claim_envelope("hypothesis-evidence", None, &input, None, None) {
            let mut path = prefix.clone();
            path.extend(found.path.iter().cloned());
            found.path = path;
            issues.push(found);
        }
    }

    let mut out = obj.clone();
    if !out.contains_key("confidence") {
        out.insert(
            "confidence".to_string(),
            serde_json::Value::String("B".to_string()),
        );
    }
    if !out.contains_key("verification") {
        out.insert(
            "verification".to_string(),
            serde_json::Value::String("unflagged".to_string()),
        );
    }
    if !out.contains_key("disputes") {
        out.insert("disputes".to_string(), serde_json::Value::Array(Vec::new()));
    }
    if !out.contains_key("references") {
        out.insert(
            "references".to_string(),
            serde_json::Value::Array(Vec::new()),
        );
    }
    Some(serde_json::Value::Object(out))
}

fn record_object<'a>(
    val: &'a serde_json::Value,
    kind: &str,
) -> Result<&'a serde_json::Map<String, serde_json::Value>, Vec<EnvelopeIssue>> {
    match val.as_object() {
        Some(obj) => Ok(obj),
        None => Err(vec![issue(
            SCHEMA_RULE,
            Vec::new(),
            format!("{kind} record must be an object"),
        )]),
    }
}

/// Validate a `source` record: a citation, not a claim. Applies the
/// deployment's default language when `lang` is omitted.
pub fn validate_source_record(
    val: &serde_json::Value,
    literals: &KindLiterals,
) -> Result<serde_json::Value, Vec<EnvelopeIssue>> {
    let obj = record_object(val, "source")?;
    let prefix: Vec<String> = Vec::new();
    let mut issues: Vec<EnvelopeIssue> = Vec::new();

    if let Some(id) = required_str(obj, "id", &prefix, &mut issues) {
        check_slug_value(id, path_with(&prefix, "id"), &mut issues);
    }
    if let Some(kind) = optional_str(obj, "kind", &prefix, &mut issues) {
        if kind != "source" {
            issues.push(issue(
                SCHEMA_RULE,
                path_with(&prefix, "kind"),
                "kind must be the literal \"source\"".to_string(),
            ));
        }
    }
    if let Some(title) = required_str(obj, "title", &prefix, &mut issues) {
        check_min_len(title, "title", 3, &prefix, &mut issues);
    }
    if let Some(publisher) = required_str(obj, "publisher", &prefix, &mut issues) {
        check_min_len(publisher, "publisher", 2, &prefix, &mut issues);
    }
    let _ = optional_str(obj, "date", &prefix, &mut issues);
    match obj.get("url") {
        None => issues.push(issue(
            SCHEMA_RULE,
            path_with(&prefix, "url"),
            "url is required".to_string(),
        )),
        Some(serde_json::Value::String(url)) => {
            if !is_valid_url(url) {
                issues.push(issue(
                    SCHEMA_RULE,
                    path_with(&prefix, "url"),
                    "Invalid url".to_string(),
                ));
            }
            let lower_prefix_http =
                url.len() >= 7 && url.as_bytes()[..7].eq_ignore_ascii_case(b"http://");
            let lower_prefix_https =
                url.len() >= 8 && url.as_bytes()[..8].eq_ignore_ascii_case(b"https://");
            if !(lower_prefix_http || lower_prefix_https) {
                issues.push(issue(
                    EVIDENCE_RULE,
                    path_with(&prefix, "url"),
                    "a source URL must be http(s) (V29)".to_string(),
                ));
            }
        }
        Some(_) => issues.push(issue(
            SCHEMA_RULE,
            path_with(&prefix, "url"),
            "url must be a string".to_string(),
        )),
    }
    if let Some(archive) = optional_str(obj, "archive_url", &prefix, &mut issues) {
        if !is_valid_url(archive) {
            issues.push(issue(
                SCHEMA_RULE,
                path_with(&prefix, "archive_url"),
                "Invalid url".to_string(),
            ));
        }
        if !is_archive_snapshot(archive) {
            issues.push(issue(
                EVIDENCE_RULE,
                path_with(&prefix, "archive_url"),
                "a web.archive.org archive_url must be an actual snapshot (timestamped), not a year-only or date-only archive lookup (V29)".to_string(),
            ));
        }
    }
    match obj.get("tier") {
        None => issues.push(issue(
            SCHEMA_RULE,
            path_with(&prefix, "tier"),
            "tier is required".to_string(),
        )),
        Some(value) => {
            let tier_ok = int_at_least_one(value)
                .map(|tier| (1..=5).contains(&tier))
                .unwrap_or(false);
            if !tier_ok {
                issues.push(issue(
                    SCHEMA_RULE,
                    path_with(&prefix, "tier"),
                    "tier must be one of: 1, 2, 3, 4, 5".to_string(),
                ));
            }
        }
    }
    if let Some(lang) = optional_str(obj, "lang", &prefix, &mut issues) {
        if !literals.source_languages.iter().any(|known| known == lang) {
            issues.push(issue(
                SCHEMA_RULE,
                path_with(&prefix, "lang"),
                format!(
                    "lang must be one of: {}",
                    literals.source_languages.join(", ")
                ),
            ));
        }
    }
    let _ = optional_str(obj, "excerpt", &prefix, &mut issues);
    let _ = optional_str(obj, "note", &prefix, &mut issues);
    string_array(obj, "notes", &prefix, &mut issues);
    let _ = optional_str(obj, "tier_note", &prefix, &mut issues);
    check_translatable(
        obj,
        "excerpt",
        &literals.translated_locales,
        &prefix,
        &mut issues,
    );
    check_translatable(
        obj,
        "title_gloss",
        &literals.translated_locales,
        &prefix,
        &mut issues,
    );

    let mut allowed = allowed_list(&[
        "id",
        "kind",
        "title",
        "publisher",
        "date",
        "url",
        "archive_url",
        "tier",
        "lang",
        "excerpt",
        "note",
        "notes",
        "tier_note",
    ]);
    translatable_allowed("excerpt", &literals.translated_locales, &mut allowed);
    translatable_allowed("title_gloss", &literals.translated_locales, &mut allowed);
    check_unknown(obj, &allowed, &prefix, &mut issues);

    if !issues.is_empty() {
        return Err(issues);
    }
    let mut out = obj.clone();
    if !out.contains_key("lang") {
        out.insert(
            "lang".to_string(),
            serde_json::Value::String(literals.default_source_language.clone()),
        );
    }
    Ok(serde_json::Value::Object(out))
}

/// Validate a `question` record: an open research question whose answer,
/// when present, carries its own typed standing.
pub fn validate_question_record(
    val: &serde_json::Value,
    literals: &KindLiterals,
) -> Result<serde_json::Value, Vec<EnvelopeIssue>> {
    let obj = record_object(val, "question")?;
    let prefix: Vec<String> = Vec::new();
    let mut issues: Vec<EnvelopeIssue> = Vec::new();

    if let Some(id) = required_str(obj, "id", &prefix, &mut issues) {
        check_slug_value(id, path_with(&prefix, "id"), &mut issues);
    }
    if let Some(question) = required_str(obj, "question", &prefix, &mut issues) {
        check_min_len(question, "question", 10, &prefix, &mut issues);
    }
    if let Some(kind) = required_str(obj, "kind", &prefix, &mut issues) {
        check_enum_value(
            kind,
            "kind",
            &["verification", "analytical"],
            &prefix,
            &mut issues,
        );
    }
    let _ = optional_enum_str(
        obj,
        "status",
        &["open", "partial", "answered"],
        &prefix,
        &mut issues,
    );
    let _ = slug_array(obj, "relates_to", &prefix, &mut issues);
    validate_references_field(obj, &prefix, &mut issues);
    let _ = optional_str(obj, "notes", &prefix, &mut issues);
    let _ = optional_str(obj, "answer", &prefix, &mut issues);
    let _ = optional_enum_str(
        obj,
        "basis",
        &["documented", "reported", "inferred", "unsubstantiated"],
        &prefix,
        &mut issues,
    );
    let _ = optional_enum_str(
        obj,
        "confidence",
        &["A", "B", "C", "D"],
        &prefix,
        &mut issues,
    );
    let _ = optional_enum_str(
        obj,
        "verification",
        &["unflagged", "verified", "needs-primary-source", "disputed"],
        &prefix,
        &mut issues,
    );
    let _ = optional_str(obj, "attributed_to", &prefix, &mut issues);
    let _ = optional_str(obj, "reasoning", &prefix, &mut issues);
    let _ = optional_str(obj, "falsifiable_by", &prefix, &mut issues);
    let _ = slug_array(obj, "sources", &prefix, &mut issues);
    check_translatable(
        obj,
        "question",
        &literals.translated_locales,
        &prefix,
        &mut issues,
    );
    check_translatable(
        obj,
        "notes",
        &literals.translated_locales,
        &prefix,
        &mut issues,
    );
    check_translatable(
        obj,
        "answer",
        &literals.translated_locales,
        &prefix,
        &mut issues,
    );

    let mut allowed = allowed_list(&[
        "id",
        "question",
        "kind",
        "status",
        "relates_to",
        "references",
        "notes",
        "answer",
        "basis",
        "confidence",
        "verification",
        "attributed_to",
        "reasoning",
        "falsifiable_by",
        "sources",
    ]);
    translatable_allowed("question", &literals.translated_locales, &mut allowed);
    translatable_allowed("notes", &literals.translated_locales, &mut allowed);
    translatable_allowed("answer", &literals.translated_locales, &mut allowed);
    check_unknown(obj, &allowed, &prefix, &mut issues);

    if !issues.is_empty() {
        return Err(issues);
    }
    let mut out = obj.clone();
    if !out.contains_key("status") {
        out.insert(
            "status".to_string(),
            serde_json::Value::String("open".to_string()),
        );
    }
    if !out.contains_key("relates_to") {
        out.insert(
            "relates_to".to_string(),
            serde_json::Value::Array(Vec::new()),
        );
    }
    if !out.contains_key("references") {
        out.insert(
            "references".to_string(),
            serde_json::Value::Array(Vec::new()),
        );
    }
    if !out.contains_key("sources") {
        out.insert("sources".to_string(), serde_json::Value::Array(Vec::new()));
    }
    Ok(serde_json::Value::Object(out))
}

/// Validate a `hypothesis` record. Falsifiability is mandatory, sources
/// and references default to empty, and each evidence finding is checked
/// against the claim envelope as `"hypothesis-evidence"`.
pub fn validate_hypothesis_record(
    val: &serde_json::Value,
    literals: &KindLiterals,
) -> Result<serde_json::Value, Vec<EnvelopeIssue>> {
    let obj = record_object(val, "hypothesis")?;
    let prefix: Vec<String> = Vec::new();
    let mut issues: Vec<EnvelopeIssue> = Vec::new();

    if let Some(id) = required_str(obj, "id", &prefix, &mut issues) {
        check_slug_value(id, path_with(&prefix, "id"), &mut issues);
    }
    if let Some(label) = required_str(obj, "label", &prefix, &mut issues) {
        check_min_len(label, "label", 3, &prefix, &mut issues);
    }
    if let Some(statement) = required_str(obj, "statement", &prefix, &mut issues) {
        check_min_len(statement, "statement", 10, &prefix, &mut issues);
    }
    if let Some(support) = required_str(obj, "support", &prefix, &mut issues) {
        check_enum_value(
            support,
            "support",
            &["strong", "moderate", "insufficient", "contradicted"],
            &prefix,
            &mut issues,
        );
    }
    if let Some(reasoning) = required_str(obj, "reasoning", &prefix, &mut issues) {
        check_min_len(reasoning, "reasoning", 10, &prefix, &mut issues);
    }
    if let Some(falsifier) = required_str(obj, "falsifiable_by", &prefix, &mut issues) {
        check_min_len(falsifier, "falsifiable_by", 10, &prefix, &mut issues);
    }
    let _ = slug_array(obj, "sources", &prefix, &mut issues);
    validate_references_field(obj, &prefix, &mut issues);

    let mut evidence_out: Vec<serde_json::Value> = Vec::new();
    match obj.get("evidence") {
        None => {}
        Some(serde_json::Value::Array(items)) => {
            for (index, item) in items.iter().enumerate() {
                if let Some(transformed) =
                    validate_hypothesis_evidence_item(item, index, literals, &mut issues)
                {
                    evidence_out.push(transformed);
                }
            }
        }
        Some(_) => issues.push(issue(
            SCHEMA_RULE,
            path_with(&prefix, "evidence"),
            "evidence must be an array".to_string(),
        )),
    }
    check_translatable(
        obj,
        "label",
        &literals.translated_locales,
        &prefix,
        &mut issues,
    );
    check_translatable(
        obj,
        "statement",
        &literals.translated_locales,
        &prefix,
        &mut issues,
    );
    check_translatable(
        obj,
        "reasoning",
        &literals.translated_locales,
        &prefix,
        &mut issues,
    );
    check_translatable(
        obj,
        "falsifiable_by",
        &literals.translated_locales,
        &prefix,
        &mut issues,
    );

    let mut allowed = allowed_list(&[
        "id",
        "label",
        "statement",
        "support",
        "reasoning",
        "falsifiable_by",
        "sources",
        "references",
        "evidence",
    ]);
    translatable_allowed("label", &literals.translated_locales, &mut allowed);
    translatable_allowed("statement", &literals.translated_locales, &mut allowed);
    translatable_allowed("reasoning", &literals.translated_locales, &mut allowed);
    translatable_allowed("falsifiable_by", &literals.translated_locales, &mut allowed);
    check_unknown(obj, &allowed, &prefix, &mut issues);

    if !issues.is_empty() {
        return Err(issues);
    }
    let mut out = obj.clone();
    if !out.contains_key("sources") {
        out.insert("sources".to_string(), serde_json::Value::Array(Vec::new()));
    }
    if !out.contains_key("references") {
        out.insert(
            "references".to_string(),
            serde_json::Value::Array(Vec::new()),
        );
    }
    if out.contains_key("evidence") {
        out.insert(
            "evidence".to_string(),
            serde_json::Value::Array(evidence_out),
        );
    } else {
        out.insert("evidence".to_string(), serde_json::Value::Array(Vec::new()));
    }
    Ok(serde_json::Value::Object(out))
}

/// Validate a `verification` record: the evidence that an independent
/// check happened. It is not a claim record and takes no envelope fields.
pub fn validate_verification_record(
    val: &serde_json::Value,
) -> Result<serde_json::Value, Vec<EnvelopeIssue>> {
    let obj = record_object(val, "verification")?;
    let prefix: Vec<String> = Vec::new();
    let mut issues: Vec<EnvelopeIssue> = Vec::new();

    if let Some(id) = required_str(obj, "id", &prefix, &mut issues) {
        check_slug_value(id, path_with(&prefix, "id"), &mut issues);
    }
    if let Some(claim) = required_str(obj, "claim", &prefix, &mut issues) {
        check_min_len(claim, "claim", 3, &prefix, &mut issues);
    }
    if let Some(kind) = required_str(obj, "kind", &prefix, &mut issues) {
        check_slug_value(kind, path_with(&prefix, "kind"), &mut issues);
    }
    if let Some(basis) = required_str(obj, "basis", &prefix, &mut issues) {
        check_enum_value(
            basis,
            "basis",
            &["documented", "reported", "inferred", "unsubstantiated"],
            &prefix,
            &mut issues,
        );
    }
    match obj.get("date") {
        None => issues.push(issue(
            SCHEMA_RULE,
            path_with(&prefix, "date"),
            "date is required".to_string(),
        )),
        Some(serde_json::Value::String(text)) => {
            if !is_iso_day_shape(text) {
                issues.push(issue(
                    SCHEMA_RULE,
                    path_with(&prefix, "date"),
                    "a verification needs a YYYY-MM-DD date".to_string(),
                ));
            }
        }
        Some(_) => issues.push(issue(
            SCHEMA_RULE,
            path_with(&prefix, "date"),
            "a verification needs a YYYY-MM-DD date".to_string(),
        )),
    }
    if let Some(by) = required_str(obj, "by", &prefix, &mut issues) {
        check_min_len(by, "by", 2, &prefix, &mut issues);
    }
    if let Some(method) = required_str(obj, "method", &prefix, &mut issues) {
        check_min_len(method, "method", 2, &prefix, &mut issues);
    }
    match obj.get("blinded") {
        None => {}
        Some(serde_json::Value::Bool(_)) => {}
        Some(_) => issues.push(issue(
            SCHEMA_RULE,
            path_with(&prefix, "blinded"),
            "blinded must be a boolean".to_string(),
        )),
    }
    if let Some(outcome) = required_str(obj, "outcome", &prefix, &mut issues) {
        check_enum_value(
            outcome,
            "outcome",
            &[
                "supported",
                "refuted",
                "disputed",
                "unresolved",
                "insufficient_evidence",
            ],
            &prefix,
            &mut issues,
        );
    }
    let _ = slug_array(obj, "sources", &prefix, &mut issues);
    if let Some(note) = optional_str(obj, "note", &prefix, &mut issues) {
        check_max_len(note, "note", 2000, &prefix, &mut issues);
    }

    let allowed = allowed_list(&[
        "id", "claim", "kind", "basis", "date", "by", "method", "blinded", "outcome", "sources",
        "note",
    ]);
    check_unknown(obj, &allowed, &prefix, &mut issues);

    if !issues.is_empty() {
        return Err(issues);
    }
    let mut out = obj.clone();
    if !out.contains_key("blinded") {
        out.insert("blinded".to_string(), serde_json::Value::Bool(true));
    }
    if !out.contains_key("sources") {
        out.insert("sources".to_string(), serde_json::Value::Array(Vec::new()));
    }
    Ok(serde_json::Value::Object(out))
}

/// Validate a record of a kernel kind, or return `None` for a kind this
/// module does not own (atlas and deployment kinds are validated by
/// their own schemas).
pub fn validate_kernel_kind(
    kind: &str,
    val: &serde_json::Value,
    literals: &KindLiterals,
) -> Option<Result<serde_json::Value, Vec<EnvelopeIssue>>> {
    match kind {
        "source" => Some(validate_source_record(val, literals)),
        "question" => Some(validate_question_record(val, literals)),
        "hypothesis" => Some(validate_hypothesis_record(val, literals)),
        "verification" => Some(validate_verification_record(val)),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    /// The Ruritania deployment's literals, as in `examples/ruritania`.
    fn literals() -> KindLiterals {
        KindLiterals {
            source_languages: ["ar", "fr", "en", "it", "de"]
                .iter()
                .map(|s| s.to_string())
                .collect(),
            default_source_language: "en".to_string(),
            translated_locales: ["fr", "ar"].iter().map(|s| s.to_string()).collect(),
            reviewer_labels: vec!["Gazette verification pass".to_string()],
        }
    }

    fn ok_value(result: Result<serde_json::Value, Vec<EnvelopeIssue>>) -> serde_json::Value {
        match result {
            Ok(value) => value,
            Err(_) => serde_json::Value::Null,
        }
    }

    fn err_issues(result: Result<serde_json::Value, Vec<EnvelopeIssue>>) -> Vec<EnvelopeIssue> {
        match result {
            Ok(_) => Vec::new(),
            Err(issues) => issues,
        }
    }

    fn field<'a>(value: &'a serde_json::Value, key: &str) -> Option<&'a serde_json::Value> {
        value.as_object().and_then(|obj| obj.get(key))
    }

    fn source_base() -> serde_json::Value {
        serde_json::json!({
            "id": "s-1",
            "title": "A title",
            "publisher": "A publisher",
            "url": "https://example.invalid/a",
            "tier": 1
        })
    }

    fn question_base() -> serde_json::Value {
        serde_json::json!({
            "id": "q-1",
            "question": "Why did the ministry move the file?",
            "kind": "analytical"
        })
    }

    fn hypothesis_base() -> serde_json::Value {
        serde_json::json!({
            "id": "h-1",
            "label": "A causal claim",
            "statement": "The reshuffle followed the concession dispute.",
            "support": "moderate",
            "reasoning": "Both accounts place it in the same week.",
            "falsifiable_by": "A cabinet minute naming a different cause."
        })
    }

    fn verification_base() -> serde_json::Value {
        serde_json::json!({
            "id": "v-1",
            "claim": "position:pos-1",
            "kind": "position",
            "basis": "documented",
            "date": "2026-04-18",
            "by": "second reader",
            "method": "Study rubric",
            "outcome": "supported"
        })
    }

    fn with_field(
        mut value: serde_json::Value,
        key: &str,
        extra: serde_json::Value,
    ) -> serde_json::Value {
        if let Some(obj) = value.as_object_mut() {
            obj.insert(key.to_string(), extra);
        }
        value
    }

    // -- constants, literals, date tokens ------------------------------------

    #[test]
    fn kernel_kind_names_exact() {
        assert_eq!(
            KERNEL_KIND_NAMES,
            ["source", "question", "hypothesis", "verification"]
        );
        assert_eq!(KERNEL_KIND_NAMES.len(), 4);
    }

    #[test]
    fn kind_literals_camel_case_with_en_default() {
        let parsed: KindLiterals = serde_json::from_str(
            "{\"sourceLanguages\":[\"en\",\"fr\"],\"translatedLocales\":[\"fr\"],\"reviewerLabels\":[\"Pass\"]}",
        )
        .unwrap_or_default();
        assert_eq!(parsed.default_source_language, "en");
        assert_eq!(
            parsed.source_languages,
            vec!["en".to_string(), "fr".to_string()]
        );

        let empty: KindLiterals = serde_json::from_str("{}").unwrap_or_default();
        assert_eq!(empty, KindLiterals::default());
        assert_eq!(empty.default_source_language, "en");

        let json = serde_json::to_string(&literals()).unwrap_or_default();
        assert!(json.contains("\"sourceLanguages\""), "{json}");
        assert!(json.contains("\"defaultSourceLanguage\":\"en\""), "{json}");
        assert!(json.contains("\"translatedLocales\""), "{json}");
        assert!(json.contains("\"reviewerLabels\""), "{json}");
        assert!(!json.contains("source_languages"), "{json}");
    }

    #[test]
    fn date_token_valid_forms() {
        for token in [
            "2026",
            "2026-04",
            "2026-04-18",
            "~2026",
            "~2026-04",
            "~2026-04-18",
            "<=2026",
            "<=2026-04-18",
            ">=2026-04",
            "?",
            "ongoing",
            "verified:2026",
            "verified:2026-04",
            "verified:2026-04-18",
            // Shape only: impossible months and days still match the regex.
            "2026-13-45",
            "0000-00-00",
        ] {
            assert!(is_valid_date_token(token), "{token:?}");
        }
    }

    #[test]
    fn date_token_invalid_forms() {
        for token in [
            "",
            "202",
            "20261",
            "2026-4",
            "2026-04-8",
            "2026-04-18x",
            " 2026",
            "2026 ",
            "2026/04/18",
            "abcd",
            "~",
            "<2026",
            "=>2026",
            "verified:",
            "verified:202",
            "verified:? ",
            "Verified:2026",
            "ONGOING",
            "??",
            "~ongoing",
            ">=?",
            "2026-04-18-01",
            "verified:2026-04-18x",
        ] {
            assert!(!is_valid_date_token(token), "{token:?}");
        }
    }

    // -- source ---------------------------------------------------------------

    #[test]
    fn source_default_language_and_refusals() {
        let lit = literals();
        // Without a language the source takes the default ('en' here).
        let parsed = ok_value(validate_source_record(&source_base(), &lit));
        assert_eq!(
            field(&parsed, "lang").and_then(serde_json::Value::as_str),
            Some("en")
        );
        // A language outside the deployment list is refused.
        let bad = with_field(source_base(), "lang", serde_json::json!("zz"));
        assert!(!err_issues(validate_source_record(&bad, &lit)).is_empty());
        // A non-http(s) source URL is refused (V29).
        let ftp = with_field(
            source_base(),
            "url",
            serde_json::json!("ftp://example.invalid/a"),
        );
        let issues = err_issues(validate_source_record(&ftp, &lit));
        assert!(issues.iter().any(|i| i.rule == "V29"), "{issues:?}");
        // A year-only archive lookup is refused; a timestamped capture passes.
        let lookup = with_field(
            source_base(),
            "archive_url",
            serde_json::json!("https://web.archive.org/web/2026/https://example.invalid/a"),
        );
        let issues = err_issues(validate_source_record(&lookup, &lit));
        assert!(issues.iter().any(|i| i.rule == "V29"), "{issues:?}");
        let capture = with_field(
            source_base(),
            "archive_url",
            serde_json::json!(
                "https://web.archive.org/web/20260101000000/https://example.invalid/a"
            ),
        );
        assert!(validate_source_record(&capture, &lit).is_ok());
        // A tier outside one to five is refused, as are non-integer tiers.
        for tier in [0, 6, -1] {
            let bad = with_field(source_base(), "tier", serde_json::json!(tier));
            assert!(
                !err_issues(validate_source_record(&bad, &lit)).is_empty(),
                "tier {tier}"
            );
        }
        let bad = with_field(source_base(), "tier", serde_json::json!("1"));
        assert!(!err_issues(validate_source_record(&bad, &lit)).is_empty());
        let five = with_field(source_base(), "tier", serde_json::json!(5));
        assert!(validate_source_record(&five, &lit).is_ok());
    }

    #[test]
    fn source_field_checks() {
        let lit = literals();
        // An undeclared key gives exactly one V19 finding naming the field.
        let bad = with_field(source_base(), "unknown_key", serde_json::json!(true));
        let issues = err_issues(validate_source_record(&bad, &lit));
        assert_eq!(issues.len(), 1, "{issues:?}");
        assert_eq!(issues.first().map(|i| i.rule.as_str()), Some("V19"));
        assert_eq!(
            issues.first().map(|i| i.path.as_slice()),
            Some(["unknown_key".to_string()].as_slice())
        );
        assert!(issues
            .first()
            .map(|i| i.message.contains("unknown_key"))
            .unwrap_or(false));

        // Title/publisher minima (UTF-16 lengths) and the slug grammar.
        let short_title = with_field(source_base(), "title", serde_json::json!("Ab"));
        assert!(!err_issues(validate_source_record(&short_title, &lit)).is_empty());
        let short_pub = with_field(source_base(), "publisher", serde_json::json!("A"));
        assert!(!err_issues(validate_source_record(&short_pub, &lit)).is_empty());
        for bad_id in ["S-1", "s_1", "-s-1", "s 1", ""] {
            let bad = with_field(source_base(), "id", serde_json::json!(bad_id));
            let issues = err_issues(validate_source_record(&bad, &lit));
            assert!(
                issues
                    .iter()
                    .any(|i| i.message == "ids must be lowercase kebab-case"),
                "id {bad_id:?}: {issues:?}"
            );
        }
        // kind, when present, is the literal 'source' or absent.
        let with_kind = with_field(source_base(), "kind", serde_json::json!("source"));
        assert!(validate_source_record(&with_kind, &lit).is_ok());
        let wrong_kind = with_field(source_base(), "kind", serde_json::json!("question"));
        assert!(!err_issues(validate_source_record(&wrong_kind, &lit)).is_empty());
        // notes is a string list when present.
        let notes = with_field(source_base(), "notes", serde_json::json!(["one", "two"]));
        assert!(validate_source_record(&notes, &lit).is_ok());
        let bad_notes = with_field(source_base(), "notes", serde_json::json!([1]));
        assert!(!err_issues(validate_source_record(&bad_notes, &lit)).is_empty());
        // A non-object record is one V19 finding.
        let issues = err_issues(validate_source_record(&serde_json::json!([1, 2]), &lit));
        assert_eq!(issues.len(), 1);
        assert_eq!(issues.first().map(|i| i.rule.as_str()), Some("V19"));
    }

    #[test]
    fn source_translatable_siblings_and_deployment_languages() {
        let lit = literals();
        // Ruritania translates into fr and ar.
        let fr = with_field(source_base(), "excerpt_fr", serde_json::json!("Un extrait"));
        assert!(validate_source_record(&fr, &lit).is_ok());
        let fr_by = with_field(fr.clone(), "excerpt_fr_by", serde_json::json!("machine"));
        assert!(validate_source_record(&fr_by, &lit).is_ok());
        let fr_bad_by = with_field(fr.clone(), "excerpt_fr_by", serde_json::json!("automatic"));
        assert!(!err_issues(validate_source_record(&fr_bad_by, &lit)).is_empty());
        // de is a source language but not a translated locale: refused.
        let de = with_field(source_base(), "excerpt_de", serde_json::json!("Ein Auszug"));
        let issues = err_issues(validate_source_record(&de, &lit));
        assert!(issues.iter().any(|i| i.rule == "V19"), "{issues:?}");
        // title_gloss exists only in translation.
        let gloss = with_field(
            source_base(),
            "title_gloss_fr",
            serde_json::json!("Un titre"),
        );
        assert!(validate_source_record(&gloss, &lit).is_ok());
        let bare_gloss = with_field(source_base(), "title_gloss", serde_json::json!("A title"));
        assert!(!err_issues(validate_source_record(&bare_gloss, &lit)).is_empty());

        // A deployment that adds a source language accepts it; one without
        // it refuses the same record (test/kinds.ts, literals reach schemas).
        let ru = with_field(source_base(), "lang", serde_json::json!("ru"));
        assert!(!err_issues(validate_source_record(&ru, &lit)).is_empty());
        let mut with_ru = literals();
        with_ru.source_languages.push("ru".to_string());
        assert!(validate_source_record(&ru, &with_ru).is_ok());
    }

    // -- question -------------------------------------------------------------

    #[test]
    fn question_defaults_and_refusals() {
        let lit = literals();
        let parsed = ok_value(validate_question_record(&question_base(), &lit));
        assert_eq!(
            field(&parsed, "status").and_then(serde_json::Value::as_str),
            Some("open")
        );
        for key in ["relates_to", "references", "sources"] {
            assert_eq!(
                field(&parsed, key)
                    .and_then(serde_json::Value::as_array)
                    .map(Vec::len),
                Some(0),
                "{key}"
            );
        }
        let short = with_field(question_base(), "question", serde_json::json!("Why?"));
        assert!(!err_issues(validate_question_record(&short, &lit)).is_empty());
        let bad_kind = with_field(question_base(), "kind", serde_json::json!("editorial"));
        assert!(!err_issues(validate_question_record(&bad_kind, &lit)).is_empty());
        for status in ["open", "partial", "answered"] {
            let ok = with_field(question_base(), "status", serde_json::json!(status));
            assert!(validate_question_record(&ok, &lit).is_ok(), "{status}");
        }
        let bad_status = with_field(question_base(), "status", serde_json::json!("closed"));
        assert!(!err_issues(validate_question_record(&bad_status, &lit)).is_empty());
        let bad_conf = with_field(question_base(), "confidence", serde_json::json!("Z"));
        assert!(!err_issues(validate_question_record(&bad_conf, &lit)).is_empty());
        let bad_basis = with_field(question_base(), "basis", serde_json::json!("rumoured"));
        assert!(!err_issues(validate_question_record(&bad_basis, &lit)).is_empty());
        let bad_sources = with_field(
            question_base(),
            "sources",
            serde_json::json!(["Bad_Source"]),
        );
        assert!(!err_issues(validate_question_record(&bad_sources, &lit)).is_empty());
        let bad_relates = with_field(question_base(), "relates_to", serde_json::json!([42]));
        assert!(!err_issues(validate_question_record(&bad_relates, &lit)).is_empty());
    }

    #[test]
    fn question_translated_locales_follow_the_deployment() {
        let lit = literals();
        let fr = with_field(
            question_base(),
            "question_fr",
            serde_json::json!("Pourquoi ?"),
        );
        let fr = with_field(fr, "question_fr_by", serde_json::json!("machine"));
        assert!(validate_question_record(&fr, &lit).is_ok());
        let de = with_field(question_base(), "question_de", serde_json::json!("Warum?"));
        assert!(!err_issues(validate_question_record(&de, &lit)).is_empty());

        // A deployment listing only de flips both answers.
        let mut german = literals();
        german.translated_locales = vec!["de".to_string()];
        assert!(validate_question_record(&de, &german).is_ok());
        let fr_only = with_field(
            question_base(),
            "question_fr",
            serde_json::json!("Pourquoi ?"),
        );
        assert!(!err_issues(validate_question_record(&fr_only, &german)).is_empty());
    }

    #[test]
    fn narrative_reference_exact_date() {
        let lit = literals();
        let good = with_field(
            question_base(),
            "references",
            serde_json::json!([{
                "person": "marco-tell",
                "role": "role-deputy-minister-infrastructure",
                "on": "2024-03-10",
                "note": "The reshuffle promoted the deputy into the same post."
            }]),
        );
        assert!(validate_question_record(&good, &lit).is_ok());

        // A range, a ?, or a short form is not an exact date.
        for bad_on in ["2024-03", "?", "2024", "2024-3-10"] {
            let bad = with_field(
                question_base(),
                "references",
                serde_json::json!([{"person": "marco-tell", "on": bad_on}]),
            );
            let issues = err_issues(validate_question_record(&bad, &lit));
            assert!(
                issues.iter().any(|i| {
                    i.message
                        == "a typed reference needs an exact date (YYYY-MM-DD), not a range or a ?"
                }),
                "on={bad_on:?}: {issues:?}"
            );
            assert!(issues.iter().any(
                |i| i.path == vec!["references".to_string(), "0".to_string(), "on".to_string()]
            ));
        }
        // person is a required slug; note is capped at 400 UTF-16 units.
        let no_person = with_field(
            question_base(),
            "references",
            serde_json::json!([{"on": "2024-03-10"}]),
        );
        assert!(!err_issues(validate_question_record(&no_person, &lit)).is_empty());
        let bad_person = with_field(
            question_base(),
            "references",
            serde_json::json!([{"person": "Marco Tell", "on": "2024-03-10"}]),
        );
        assert!(!err_issues(validate_question_record(&bad_person, &lit)).is_empty());
        let long_note = "x".repeat(401);
        let long = with_field(
            question_base(),
            "references",
            serde_json::json!([{"person": "marco-tell", "on": "2024-03-10", "note": long_note}]),
        );
        assert!(!err_issues(validate_question_record(&long, &lit)).is_empty());
        let extra = with_field(
            question_base(),
            "references",
            serde_json::json!([{"person": "marco-tell", "on": "2024-03-10", "desk": "x"}]),
        );
        assert!(!err_issues(validate_question_record(&extra, &lit)).is_empty());
    }

    // -- hypothesis -------------------------------------------------------------

    #[test]
    fn hypothesis_defaults_and_refusals() {
        let lit = literals();
        let parsed = ok_value(validate_hypothesis_record(&hypothesis_base(), &lit));
        for key in ["evidence", "sources", "references"] {
            assert_eq!(
                field(&parsed, key)
                    .and_then(serde_json::Value::as_array)
                    .map(Vec::len),
                Some(0),
                "{key}"
            );
        }
        let short_falsifier = with_field(
            hypothesis_base(),
            "falsifiable_by",
            serde_json::json!("A minute."),
        );
        assert!(!err_issues(validate_hypothesis_record(&short_falsifier, &lit)).is_empty());
        let bad_support = with_field(hypothesis_base(), "support", serde_json::json!("likely"));
        assert!(!err_issues(validate_hypothesis_record(&bad_support, &lit)).is_empty());
        for support in ["strong", "moderate", "insufficient", "contradicted"] {
            let ok = with_field(hypothesis_base(), "support", serde_json::json!(support));
            assert!(validate_hypothesis_record(&ok, &lit).is_ok(), "{support}");
        }
        let short_label = with_field(hypothesis_base(), "label", serde_json::json!("Ab"));
        assert!(!err_issues(validate_hypothesis_record(&short_label, &lit)).is_empty());
        let short_statement =
            with_field(hypothesis_base(), "statement", serde_json::json!("Short."));
        assert!(!err_issues(validate_hypothesis_record(&short_statement, &lit)).is_empty());
        let short_reasoning =
            with_field(hypothesis_base(), "reasoning", serde_json::json!("Brief."));
        assert!(!err_issues(validate_hypothesis_record(&short_reasoning, &lit)).is_empty());
        // Translatable siblings follow the deployment locales.
        let fr = with_field(
            hypothesis_base(),
            "statement_fr",
            serde_json::json!("Une affirmation assez longue."),
        );
        assert!(validate_hypothesis_record(&fr, &lit).is_ok());
        let de = with_field(
            hypothesis_base(),
            "statement_de",
            serde_json::json!("Eine lange Aussage."),
        );
        assert!(!err_issues(validate_hypothesis_record(&de, &lit)).is_empty());
    }

    fn evidence_item(extra: serde_json::Value) -> serde_json::Value {
        let mut item = serde_json::json!({
            "finding": "neutral",
            "evidence": "The account names the file but not the cause."
        });
        if let Some(extra_obj) = extra.as_object() {
            if let Some(obj) = item.as_object_mut() {
                for (key, value) in extra_obj {
                    obj.insert(key.clone(), value.clone());
                }
            }
        }
        item
    }

    #[test]
    fn hypothesis_evidence_needs_a_source_then_parses() {
        let lit = literals();
        // An evidence finding with no source is refused.
        let no_source = with_field(
            hypothesis_base(),
            "evidence",
            serde_json::json!([evidence_item(serde_json::json!({}))]),
        );
        assert!(!err_issues(validate_hypothesis_record(&no_source, &lit)).is_empty());
        // An empty source list is refused the same way.
        let empty_sources = with_field(
            hypothesis_base(),
            "evidence",
            serde_json::json!([evidence_item(serde_json::json!({"sources": []}))]),
        );
        assert!(!err_issues(validate_hypothesis_record(&empty_sources, &lit)).is_empty());

        // With a source and a full envelope it parses, and the claim-field
        // defaults land on the finding.
        let full = with_field(
            hypothesis_base(),
            "evidence",
            serde_json::json!([evidence_item(serde_json::json!({
                "sources": ["s-1"],
                "confidence": "C",
                "attributed_to": "A newspaper"
            }))]),
        );
        let parsed = ok_value(validate_hypothesis_record(&full, &lit));
        let items = field(&parsed, "evidence")
            .and_then(serde_json::Value::as_array)
            .cloned()
            .unwrap_or_default();
        assert_eq!(items.len(), 1);
        let item = items.first().cloned().unwrap_or_default();
        assert_eq!(
            field(&item, "verification").and_then(serde_json::Value::as_str),
            Some("unflagged")
        );
        assert_eq!(
            field(&item, "disputes")
                .and_then(serde_json::Value::as_array)
                .map(Vec::len),
            Some(0)
        );
        assert_eq!(
            field(&item, "references")
                .and_then(serde_json::Value::as_array)
                .map(Vec::len),
            Some(0)
        );

        // Finding verdicts and the evidence text minimum.
        for finding in ["supports", "contradicts"] {
            let ok = with_field(
                hypothesis_base(),
                "evidence",
                serde_json::json!([evidence_item(serde_json::json!({
                    "finding": finding,
                    "sources": ["s-1"]
                }))]),
            );
            assert!(validate_hypothesis_record(&ok, &lit).is_ok(), "{finding}");
        }
        let bad_finding = with_field(
            hypothesis_base(),
            "evidence",
            serde_json::json!([evidence_item(serde_json::json!({
                "finding": "maybe",
                "sources": ["s-1"]
            }))]),
        );
        assert!(!err_issues(validate_hypothesis_record(&bad_finding, &lit)).is_empty());
        let short_evidence = with_field(
            hypothesis_base(),
            "evidence",
            serde_json::json!([evidence_item(serde_json::json!({
                "evidence": "Too short",
                "sources": ["s-1"]
            }))]),
        );
        assert!(!err_issues(validate_hypothesis_record(&short_evidence, &lit)).is_empty());
    }

    #[test]
    fn hypothesis_evidence_runs_the_claim_envelope() {
        let lit = literals();
        let wrap = |extra: serde_json::Value| {
            with_field(
                hypothesis_base(),
                "evidence",
                serde_json::json!([evidence_item(extra)]),
            )
        };

        // Grade C without attribution: V20, through the envelope.
        let unattributed = wrap(serde_json::json!({
            "sources": ["s-1"],
            "confidence": "C"
        }));
        let issues = err_issues(validate_hypothesis_record(&unattributed, &lit));
        assert!(issues.iter().any(|i| i.rule == "V20"), "{issues:?}");
        assert!(issues
            .iter()
            .any(|i| i.path == vec!["evidence".to_string(), "0".to_string()]));

        // Inferred (C + needs-primary-source) without reasoning/falsifier: V18.
        let inferred = wrap(serde_json::json!({
            "sources": ["s-1"],
            "confidence": "C",
            "verification": "needs-primary-source",
            "attributed_to": "A newspaper"
        }));
        let issues = err_issues(validate_hypothesis_record(&inferred, &lit));
        assert!(issues.iter().any(|i| i.rule == "V18"), "{issues:?}");

        // The Ruritania evidence item, with reasoning and a falsifier, passes.
        let ruritania = wrap(serde_json::json!({
            "falsifier_part": "a published account naming a different cause",
            "falsifier_progress": "Partial. One account is read; the cabinet minute is still missing.",
            "confidence": "C",
            "verification": "needs-primary-source",
            "attributed_to": "Ruritanian Herald",
            "reasoning": "The account is a single secondary report and names no source inside the cabinet.",
            "falsifiable_by": "A second account that quotes a cabinet participant.",
            "sources": ["herald-ruritania-2024-03-10"]
        }));
        assert!(validate_hypothesis_record(&ruritania, &lit).is_ok());

        // An authored basis upgrade without provenance: V27.
        let override_item = wrap(serde_json::json!({
            "sources": ["s-1"],
            "basis": "documented"
        }));
        let issues = err_issues(validate_hypothesis_record(&override_item, &lit));
        assert!(issues.iter().any(|i| i.rule == "V27"), "{issues:?}");
        assert!(issues
            .iter()
            .any(|i| i.path == vec!["evidence".to_string(), "0".to_string(), "basis".to_string()]));

        // An incompatible source relation: V26 beside the envelope.
        let relation = wrap(serde_json::json!({
            "sources": ["s-1"],
            "confidence": "A",
            "source_relation": "single-report",
            "independence": 1
        }));
        let issues = err_issues(validate_hypothesis_record(&relation, &lit));
        assert!(issues.iter().any(|i| i.rule == "V26"), "{issues:?}");

        // independence must be an integer of at least 1 by schema.
        let bad_independence = wrap(serde_json::json!({
            "sources": ["s-1"],
            "independence": 0
        }));
        assert!(!err_issues(validate_hypothesis_record(&bad_independence, &lit)).is_empty());
        let fractional = wrap(serde_json::json!({
            "sources": ["s-1"],
            "independence": 1.5
        }));
        assert!(!err_issues(validate_hypothesis_record(&fractional, &lit)).is_empty());
    }

    #[test]
    fn hypothesis_evidence_review_and_disputes() {
        let lit = literals();
        let wrap = |extra: serde_json::Value| {
            with_field(
                hypothesis_base(),
                "evidence",
                serde_json::json!([evidence_item(extra)]),
            )
        };
        // A review signed by a deployment pass parses; a stranger does not.
        let reviewed = wrap(serde_json::json!({
            "sources": ["s-1"],
            "review": {
                "by": "Gazette verification pass",
                "date": "2026-09-10",
                "method": "source-check"
            }
        }));
        assert!(validate_hypothesis_record(&reviewed, &lit).is_ok());
        let stranger = wrap(serde_json::json!({
            "sources": ["s-1"],
            "review": {
                "by": "Jane Doe",
                "date": "2026-09-10",
                "method": "source-check"
            }
        }));
        let issues = err_issues(validate_hypothesis_record(&stranger, &lit));
        assert!(issues.iter().any(|i| i.rule == "V23"), "{issues:?}");
        // An impossible review date is a calendar finding.
        let impossible = wrap(serde_json::json!({
            "sources": ["s-1"],
            "review": {
                "by": "maintainer",
                "date": "2026-02-31",
                "method": "source-check"
            }
        }));
        let issues = err_issues(validate_hypothesis_record(&impossible, &lit));
        assert!(
            issues.iter().any(|i| i.rule == "V23"
                && i.message == "review date must be a calendar-valid date (V23)"),
            "{issues:?}"
        );

        // Disputes are strict objects with the dispute minima.
        let disputed = wrap(serde_json::json!({
            "sources": ["s-1"],
            "disputes": [{"claim": "the office stood empty", "held_by": "a newspaper"}]
        }));
        assert!(validate_hypothesis_record(&disputed, &lit).is_ok());
        let thin = wrap(serde_json::json!({
            "sources": ["s-1"],
            "disputes": [{"claim": "ab", "held_by": "x"}]
        }));
        assert!(!err_issues(validate_hypothesis_record(&thin, &lit)).is_empty());
        let unknown_dispute_key = wrap(serde_json::json!({
            "sources": ["s-1"],
            "disputes": [{"claim": "the office stood empty", "held_by": "a newspaper", "extra": 1}]
        }));
        assert!(!err_issues(validate_hypothesis_record(&unknown_dispute_key, &lit)).is_empty());
    }

    // -- verification -----------------------------------------------------------

    #[test]
    fn verification_defaults_and_refusals() {
        let parsed = ok_value(validate_verification_record(&verification_base()));
        assert_eq!(
            field(&parsed, "blinded").and_then(serde_json::Value::as_bool),
            Some(true)
        );
        assert_eq!(
            field(&parsed, "sources")
                .and_then(serde_json::Value::as_array)
                .map(Vec::len),
            Some(0)
        );
        // The date must be exactly YYYY-MM-DD.
        let bad_date = with_field(verification_base(), "date", serde_json::json!("2026-4-18"));
        let issues = err_issues(validate_verification_record(&bad_date));
        assert_eq!(issues.len(), 1);
        assert_eq!(
            issues.first().map(|i| i.message.as_str()),
            Some("a verification needs a YYYY-MM-DD date")
        );
        assert_eq!(issues.first().map(|i| i.rule.as_str()), Some("V19"));
        // An outcome outside the five is refused; all five parse.
        for outcome in [
            "supported",
            "refuted",
            "disputed",
            "unresolved",
            "insufficient_evidence",
        ] {
            let ok = with_field(verification_base(), "outcome", serde_json::json!(outcome));
            assert!(validate_verification_record(&ok).is_ok(), "{outcome}");
        }
        let bad_outcome = with_field(verification_base(), "outcome", serde_json::json!("maybe"));
        assert!(!err_issues(validate_verification_record(&bad_outcome)).is_empty());
        // A verification is not a claim record and takes no envelope fields.
        let enveloped = with_field(verification_base(), "confidence", serde_json::json!("A"));
        let issues = err_issues(validate_verification_record(&enveloped));
        assert_eq!(issues.len(), 1, "{issues:?}");
        assert_eq!(issues.first().map(|i| i.rule.as_str()), Some("V19"));
    }

    #[test]
    fn verification_field_checks() {
        let bad_claim = with_field(verification_base(), "claim", serde_json::json!("ab"));
        assert!(!err_issues(validate_verification_record(&bad_claim)).is_empty());
        let bad_kind = with_field(verification_base(), "kind", serde_json::json!("Bad Kind"));
        let issues = err_issues(validate_verification_record(&bad_kind));
        assert!(issues
            .iter()
            .any(|i| i.message == "ids must be lowercase kebab-case"));
        let bad_basis = with_field(verification_base(), "basis", serde_json::json!("rumoured"));
        assert!(!err_issues(validate_verification_record(&bad_basis)).is_empty());
        let short_by = with_field(verification_base(), "by", serde_json::json!("x"));
        assert!(!err_issues(validate_verification_record(&short_by)).is_empty());
        let short_method = with_field(verification_base(), "method", serde_json::json!("x"));
        assert!(!err_issues(validate_verification_record(&short_method)).is_empty());
        let not_bool = with_field(verification_base(), "blinded", serde_json::json!("yes"));
        assert!(!err_issues(validate_verification_record(&not_bool)).is_empty());
        let unblinded = with_field(verification_base(), "blinded", serde_json::json!(false));
        let parsed = ok_value(validate_verification_record(&unblinded));
        assert_eq!(
            field(&parsed, "blinded").and_then(serde_json::Value::as_bool),
            Some(false)
        );
        let long_note = "x".repeat(2001);
        let long = with_field(verification_base(), "note", serde_json::json!(long_note));
        assert!(!err_issues(validate_verification_record(&long)).is_empty());
        let bad_source = with_field(verification_base(), "sources", serde_json::json!(["Bad"]));
        assert!(!err_issues(validate_verification_record(&bad_source)).is_empty());
    }

    // -- dispatcher and the clean example records -------------------------------

    #[test]
    fn kernel_kind_dispatcher() {
        let lit = literals();
        assert!(validate_kernel_kind("source", &source_base(), &lit)
            .map(|r| r.is_ok())
            .unwrap_or(false));
        assert!(validate_kernel_kind("question", &question_base(), &lit)
            .map(|r| r.is_ok())
            .unwrap_or(false));
        assert!(validate_kernel_kind("hypothesis", &hypothesis_base(), &lit)
            .map(|r| r.is_ok())
            .unwrap_or(false));
        assert!(
            validate_kernel_kind("verification", &verification_base(), &lit)
                .map(|r| r.is_ok())
                .unwrap_or(false)
        );
        // Non-kernel kinds are not claimed.
        for kind in ["institution", "region", "position", "", "Source"] {
            assert!(
                validate_kernel_kind(kind, &source_base(), &lit).is_none(),
                "{kind:?}"
            );
        }
        // A kernel kind with a malformed record is Some(Err(..)), not None.
        let bad = validate_kernel_kind("source", &serde_json::json!({"id": "s-1"}), &lit)
            .unwrap_or_else(|| Ok(serde_json::Value::Null));
        assert!(bad.is_err());
    }

    #[test]
    fn ruritania_example_records_are_clean() {
        let lit = literals();
        // examples/ruritania/data/sources.yaml (with the lang default).
        let source = serde_json::json!({
            "id": "gazette-2022-decree-44",
            "title": "Ruritanian Gazette — Decree 44/2022 on ministerial appointments",
            "publisher": "Ruritanian Gazette",
            "date": "2022-03-15",
            "url": "https://example.invalid/gazette/2022/decree-44",
            "tier": 1,
            "lang": "en"
        });
        assert!(validate_source_record(&source, &lit).is_ok());
        // questions.yaml, first record (with its narrative reference).
        let question = serde_json::json!({
            "id": "q-varn-reshuffle-reason",
            "question": "Why did the 2024 cabinet reshuffle move the infrastructure minister?",
            "kind": "analytical",
            "status": "partial",
            "relates_to": ["elena-varn", "marco-tell"],
            "references": [{
                "person": "marco-tell",
                "role": "role-deputy-minister-infrastructure",
                "on": "2024-03-10",
                "note": "The reshuffle promoted the deputy into the same post."
            }],
            "notes": "Two published accounts give different reasons. Neither is a primary record.",
            "answer": "The reshuffle followed a transport concession dispute, not a personal break.",
            "basis": "reported",
            "confidence": "C",
            "verification": "needs-primary-source",
            "attributed_to": "Ruritanian Herald",
            "reasoning": "Two accounts describe the same concession dispute in the same week.",
            "falsifiable_by": "A published cabinet minute that names a different reason.",
            "sources": ["herald-ruritania-2024-03-10"]
        });
        assert!(validate_question_record(&question, &lit).is_ok());
        // hypotheses.yaml, first record (with its evidence finding).
        let hypothesis = serde_json::json!({
            "id": "h-concession-shuffle",
            "label": "The 2024 reshuffle followed a concession dispute",
            "statement": "The infrastructure reshuffle followed a dispute over transport concession terms, not a personal break.",
            "support": "moderate",
            "reasoning": "Both published accounts place the reshuffle in the week the concession decision was deferred, and neither quotes the minister.",
            "falsifiable_by": "A cabinet minute or a resignation letter that names a different cause.",
            "sources": ["herald-ruritania-2024-03-10", "gazette-2024-decree-11"],
            "evidence": [{
                "falsifier_part": "a published account naming a different cause",
                "finding": "neutral",
                "evidence": "The Herald account names the concession file but does not state the cause of the move.",
                "falsifier_progress": "Partial. One account is read; the cabinet minute is still missing.",
                "confidence": "C",
                "verification": "needs-primary-source",
                "attributed_to": "Ruritanian Herald",
                "reasoning": "The account is a single secondary report and names no source inside the cabinet.",
                "falsifiable_by": "A second account that quotes a cabinet participant.",
                "sources": ["herald-ruritania-2024-03-10"]
            }]
        });
        assert!(validate_hypothesis_record(&hypothesis, &lit).is_ok());
        // verifications.yaml, first record.
        let verification = serde_json::json!({
            "id": "v-minister-appointment-2022",
            "claim": "position:pos-varn-minister-2022",
            "kind": "position",
            "basis": "documented",
            "date": "2026-04-18",
            "by": "second reader",
            "method": "Study rubric, blinded to the editorial grade",
            "blinded": true,
            "outcome": "supported",
            "sources": ["gazette-2022-decree-44"],
            "note": "The decree names the post and the date. The end date was not checked."
        });
        assert!(validate_verification_record(&verification).is_ok());
    }

    #[test]
    fn is_archive_snapshot_reexported_from_kinds() {
        // TS exports the predicate from kinds.ts as well as using it there.
        assert!(is_archive_snapshot(
            "https://web.archive.org/web/20260101000000/https://example.invalid/a"
        ));
        assert!(!is_archive_snapshot(
            "https://web.archive.org/web/2026/https://example.invalid/a"
        ));
        assert!(is_archive_snapshot("https://example.invalid/a"));
    }

    // -- proptest ---------------------------------------------------------------

    proptest! {
        /// Every token the regex builds is accepted: optional prefix, a
        /// four-digit year, optional month and day; plus ?, ongoing and
        /// verified: forms.
        #[test]
        fn prop_built_date_tokens_pass(
            year in 0..10000i32,
            month in 0..100i32,
            day in 0..100i32,
            prefix_code in 0..4u8,
            shape_code in 0..3u8,
        ) {
            let prefix = match prefix_code {
                1 => "~",
                2 => "<=",
                3 => ">=",
                _ => "",
            };
            let core = match shape_code {
                1 => format!("{year:04}-{month:02}"),
                2 => format!("{year:04}-{month:02}-{day:02}"),
                _ => format!("{year:04}"),
            };
            let token = format!("{prefix}{core}");
            prop_assert!(is_valid_date_token(&token), "{}", token);
            let verified = format!("verified:{core}");
            prop_assert!(is_valid_date_token(&verified), "{}", verified);
        }

        /// Near-miss shapes are refused: short or long years, one-digit
        /// months or days, stray prefixes, and trailing junk.
        #[test]
        fn prop_near_miss_tokens_fail(
            digits in "[0-9]{1,3}",
            junk in "[A-Za-z]{1,3}",
        ) {
            prop_assert!(!is_valid_date_token(&digits));
            let five = format!("20261{junk}");
            prop_assert!(!is_valid_date_token(&five));
            let short_month = format!("2026-{digits}");
            prop_assert!(!is_valid_date_token(&short_month) || digits.len() == 2);
            let trailing = format!("2026{junk}");
            prop_assert!(!is_valid_date_token(&trailing));
            let bad_prefix = format!("<{digits:0>4}");
            prop_assert!(!is_valid_date_token(&bad_prefix), "{}", bad_prefix);
        }

        /// Arbitrary strings: the predicate is deterministic and never
        /// panics; a token it accepts has a year-core of 4, 7 or 10 bytes
        /// once any grammar prefix is stripped.
        #[test]
        fn prop_arbitrary_tokens_consistent(s in "(.|\n){0,24}") {
            prop_assert_eq!(is_valid_date_token(&s), is_valid_date_token(&s));
            if is_valid_date_token(&s) {
                let core = s
                    .strip_prefix("verified:")
                    .or_else(|| s.strip_prefix("<="))
                    .or_else(|| s.strip_prefix(">="))
                    .or_else(|| s.strip_prefix('~'))
                    .unwrap_or(s.as_str());
                prop_assert!(
                    core == "?"
                        || core == "ongoing"
                        || matches!(core.len(), 4 | 7 | 10),
                    "token {s:?} core {core:?}"
                );
            }
        }

        /// Archive snapshot: built captures pass, built lookups fail, and
        /// non-archive URLs always pass (see evidence.rs for the mirrored
        /// properties; here through the kinds re-export).
        #[test]
        fn prop_snapshot_via_kinds(
            stamp in "[0-9]{14}",
            year_only in "[0-9]{4}",
            tail in "[A-Za-z0-9/_.-]{0,10}",
        ) {
            let good = format!("https://web.archive.org/web/{stamp}/{tail}");
            prop_assert!(is_archive_snapshot(&good), "{}", good);
            let bad = format!("https://web.archive.org/web/{year_only}/{tail}");
            prop_assert!(!is_archive_snapshot(&bad), "{}", bad);
            let other = format!("https://example.invalid/web/{year_only}/{tail}");
            prop_assert!(is_archive_snapshot(&other), "{}", other);
        }
    }
}
