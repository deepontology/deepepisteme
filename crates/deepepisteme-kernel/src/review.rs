//! kernel/review: how a claims record is reviewed, and how it is disputed.
//!
//! A review is signed work: a person or a named pass, a date, a method. A
//! dispute is the other direction: a claim that circulates, held by someone,
//! with an optional source and an assessment. A review note may not claim a
//! primary-source / gazette verification without citing a matching source.
//!
//! Mirrors `src/kernel/review.ts`. The reviewer-label pattern is matched
//! directly on strings (the labels are escaped literals, and a dated pass is
//! a fixed prefix plus an ISO-shaped day), which is exactly the regex the
//! TS builds, without building one.

use serde::{Deserialize, Serialize};

use crate::core::envelope::{is_slug, non_blank, EnvelopeIssue, SCHEMA_RULE};
use crate::exceptions::parse_iso_day;

/// The rule id the review schema's own findings cite.
pub const REVIEW_RULE: &str = "V23";

/// The suffix that marks a label as a dated pass rather than a fixed one.
pub const DATED_PASS: &str = " YYYY-MM-DD";

/// How a review was made: source-check, dedup, attribute, accept-reject or
/// judge. Serialises kebab-case.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ReviewMethod {
    /// Checked against the source itself.
    #[default]
    SourceCheck,
    Dedup,
    Attribute,
    AcceptReject,
    Judge,
}

impl ReviewMethod {
    /// The serde / TS spelling of the method.
    pub const fn as_str(self) -> &'static str {
        match self {
            ReviewMethod::SourceCheck => "source-check",
            ReviewMethod::Dedup => "dedup",
            ReviewMethod::Attribute => "attribute",
            ReviewMethod::AcceptReject => "accept-reject",
            ReviewMethod::Judge => "judge",
        }
    }
}

/// Who performed the review: a person at the source, or a pass run by an
/// agent. Serialises lowercase: `"human"`, `"agent"`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ReviewActor {
    /// A person performed the review.
    #[default]
    Human,
    /// An agent pass performed the review.
    Agent,
}

impl ReviewActor {
    /// The serde / TS spelling of the actor.
    pub const fn as_str(self) -> &'static str {
        match self {
            ReviewActor::Human => "human",
            ReviewActor::Agent => "agent",
        }
    }
}

/// The lifecycle state of a dispute. Serialises lowercase: `"open"`,
/// `"adopted"`, `"rejected"`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DisputeStatus {
    /// The dispute stands unresolved.
    #[default]
    Open,
    Adopted,
    Rejected,
}

impl DisputeStatus {
    /// The serde / TS spelling of the status.
    pub const fn as_str(self) -> &'static str {
        match self {
            DisputeStatus::Open => "open",
            DisputeStatus::Adopted => "adopted",
            DisputeStatus::Rejected => "rejected",
        }
    }
}

/// A signed review. `by` is a role label, never a person's name; `actor` is
/// optional so a review written before the field existed stays valid.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Review {
    pub by: String,
    pub date: String,
    pub method: ReviewMethod,
    #[serde(default)]
    pub note: Option<String>,
    #[serde(default)]
    pub actor: Option<ReviewActor>,
}

/// A disputed claim: what circulates, who holds it, and optionally where it
/// was found, an assessment, and how it was resolved.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Dispute {
    pub claim: String,
    pub held_by: String,
    #[serde(default)]
    pub source: Option<String>,
    #[serde(default)]
    pub assessment: Option<String>,
    #[serde(default)]
    pub status: Option<DisputeStatus>,
    #[serde(default)]
    pub resolved_by: Option<String>,
    #[serde(default)]
    pub resolved_at: Option<String>,
}

/// What a deployment says counts as a primary source / gazette source.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct GazetteVocabulary {
    #[serde(default)]
    pub vocabulary: Vec<String>,
    /// Source-id prefixes that count as primary/gazette sources, spelled
    /// `sourcePrefixes` on the wire.
    #[serde(default, rename = "sourcePrefixes")]
    pub source_prefixes: Vec<String>,
}

/// The `ISO_DAY` shape test: `^\d{4}-\d{2}-\d{2}$` with ASCII digits.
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

/// True when `date_part` is exactly `\d{4}-\d{2}-\d{2}` (ASCII digits).
fn is_dated_pass_day(date_part: &str) -> bool {
    is_iso_day_shape(date_part)
}

/// The labels a review may be signed with: the built-in maintainer, the
/// deployment's passes, and the built-in numbered outsider `reviewer-N`.
/// A label ending in ` YYYY-MM-DD` is a dated pass: the escaped prefix is
/// fixed and the day is any calendar-shaped ISO day, exactly the TS regex
/// `^(maintainer|<labels>|reviewer-\d+)$` with each label escaped.
pub fn reviewer_label_matches(labels: &[String], candidate: &str) -> bool {
    if candidate == "maintainer" {
        return true;
    }
    if let Some(digits) = candidate.strip_prefix("reviewer-") {
        if !digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_digit()) {
            return true;
        }
    }
    for label in labels {
        match label.strip_suffix(DATED_PASS) {
            Some(prefix) => {
                if let Some(rest) = candidate.strip_prefix(prefix) {
                    if let Some(day) = rest.strip_prefix(' ') {
                        if is_dated_pass_day(day) {
                            return true;
                        }
                    }
                }
            }
            None => {
                if candidate == label.as_str() {
                    return true;
                }
            }
        }
    }
    false
}

/// The sentence a rejected reviewer label produces, labels verbatim.
pub fn reviewer_label_message(labels: &[String]) -> String {
    let mut listed = String::new();
    for (index, label) in labels.iter().enumerate() {
        if index > 0 {
            listed.push_str(", ");
        }
        listed.push_str(label);
    }
    if listed.is_empty() {
        "reviewer must be a role label: maintainer or reviewer-N (V23)".to_string()
    } else {
        format!("reviewer must be a role label: maintainer, {listed}, or reviewer-N (V23)")
    }
}

fn review_issue(path: &str, message: String) -> EnvelopeIssue {
    EnvelopeIssue {
        rule: REVIEW_RULE.to_string(),
        path: vec![path.to_string()],
        message,
    }
}

/// Validate a review against a deployment's reviewer labels: `by` is a role
/// label (V23) and `date` is a calendar-valid ISO day (V23). As with the TS
/// chained refines, a malformed date reports both the shape and the
/// calendar-valid findings, while a well-shaped impossible date reports
/// only the latter.
pub fn validate_review(review: &Review, labels: &[String]) -> Vec<EnvelopeIssue> {
    let mut issues: Vec<EnvelopeIssue> = Vec::new();
    if !reviewer_label_matches(labels, &review.by) {
        issues.push(review_issue("by", reviewer_label_message(labels)));
    }
    if !is_iso_day_shape(&review.date) {
        issues.push(review_issue(
            "date",
            "review date must be an ISO date (YYYY-MM-DD)".to_string(),
        ));
    }
    if parse_iso_day(&review.date).is_none() {
        issues.push(review_issue(
            "date",
            "review date must be a calendar-valid date (V23)".to_string(),
        ));
    }
    issues
}

/// Validate a dispute: `claim` is at least 3 non-blank characters,
/// `held_by` at least 2, and `source`, when present, is a slug. These
/// findings carry no rule tag in TS, so they cite the schema rule (V19),
/// as `issueRule` does for untagged issues.
pub fn validate_dispute(dispute: &Dispute) -> Vec<EnvelopeIssue> {
    let mut issues: Vec<EnvelopeIssue> = Vec::new();
    let mut push = |path: &str, message: &str| {
        issues.push(EnvelopeIssue {
            rule: SCHEMA_RULE.to_string(),
            path: vec![path.to_string()],
            message: message.to_string(),
        });
    };
    if !non_blank(Some(dispute.claim.as_str()), 3) {
        push(
            "claim",
            "a dispute claim must be at least 3 non-blank characters",
        );
    }
    if !non_blank(Some(dispute.held_by.as_str()), 2) {
        push(
            "held_by",
            "a dispute holder must be at least 2 non-blank characters",
        );
    }
    if let Some(source) = dispute.source.as_deref() {
        if !is_slug(source) {
            push("source", "ids must be lowercase kebab-case");
        }
    }
    issues
}

/// Build `\b(<escaped alternatives>)\b` (or `^(...)` when `anchors` is
/// false) from vocabulary words, each escaped, joined with `|`.
fn escaped_alternation(words: &[String], word_boundaries: bool) -> String {
    let mut pattern = String::new();
    if word_boundaries {
        pattern.push_str(r"\b(");
    } else {
        pattern.push('^');
        pattern.push('(');
    }
    for (index, word) in words.iter().enumerate() {
        if index > 0 {
            pattern.push('|');
        }
        pattern.push_str(&regex::escape(word));
    }
    pattern.push(')');
    if word_boundaries {
        pattern.push_str(r"\b");
    }
    pattern
}

/// A review note may not claim a primary-source / gazette verification
/// without citing a matching source. The vocabulary and source prefixes are
/// the deployment's; an empty vocabulary disables the check. Mirrors
/// `reviewOverclaims` in TS: the vocabulary match is case-insensitive with
/// word boundaries, a `not ... verified|checked` disclaimer within 40
/// non-period characters answers the claim, and the source-prefix match is
/// anchored and case-sensitive.
pub fn review_overclaims(
    gazette: &GazetteVocabulary,
    method: Option<&str>,
    sources: &[String],
) -> bool {
    let method = match method {
        Some(method) => method,
        None => return false,
    };
    if gazette.vocabulary.is_empty() {
        return false;
    }
    let claims_pattern = escaped_alternation(&gazette.vocabulary, true);
    let claims_gazette = match regex::RegexBuilder::new(&claims_pattern)
        .case_insensitive(true)
        .build()
    {
        Ok(regex) => regex,
        Err(_) => return false,
    };
    if !claims_gazette.is_match(method) {
        return false;
    }
    let negation = match regex::RegexBuilder::new(r"\bnot\b[^.]{0,40}\b(verified|checked)\b")
        .case_insensitive(true)
        .build()
    {
        Ok(regex) => regex,
        Err(_) => return false,
    };
    if negation.is_match(method) {
        return false;
    }
    if gazette.source_prefixes.is_empty() {
        return true;
    }
    let prefix_pattern = escaped_alternation(&gazette.source_prefixes, false);
    let gazette_source = match regex::RegexBuilder::new(&prefix_pattern).build() {
        Ok(regex) => regex,
        Err(_) => return false,
    };
    !sources.iter().any(|source| gazette_source.is_match(source))
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    fn labels(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| value.to_string()).collect()
    }

    fn strings(values: &[&str]) -> Vec<String> {
        labels(values)
    }

    fn review(by: &str, date: &str) -> Review {
        Review {
            by: by.to_string(),
            date: date.to_string(),
            method: ReviewMethod::SourceCheck,
            note: None,
            actor: None,
        }
    }

    fn dispute(claim: &str, held_by: &str, source: Option<&str>) -> Dispute {
        Dispute {
            claim: claim.to_string(),
            held_by: held_by.to_string(),
            source: source.map(str::to_string),
            assessment: None,
            status: None,
            resolved_by: None,
            resolved_at: None,
        }
    }

    fn gazette() -> GazetteVocabulary {
        GazetteVocabulary {
            vocabulary: strings(&["JORT", "gazette"]),
            source_prefixes: strings(&["jort-"]),
        }
    }

    // -- enums and structs -----------------------------------------------------

    #[test]
    fn enum_serde_spellings() {
        let methods = [
            (ReviewMethod::SourceCheck, "source-check"),
            (ReviewMethod::Dedup, "dedup"),
            (ReviewMethod::Attribute, "attribute"),
            (ReviewMethod::AcceptReject, "accept-reject"),
            (ReviewMethod::Judge, "judge"),
        ];
        for (method, spelling) in methods {
            assert_eq!(method.as_str(), spelling);
            assert_eq!(
                serde_json::to_string(&method).unwrap_or_default(),
                format!("\"{spelling}\"")
            );
            assert_eq!(
                serde_json::from_str::<ReviewMethod>(&format!("\"{spelling}\"")).ok(),
                Some(method)
            );
        }
        assert!(serde_json::from_str::<ReviewMethod>("\"source_check\"").is_err());
        assert!(serde_json::from_str::<ReviewMethod>("\"SourceCheck\"").is_err());

        for (actor, spelling) in [(ReviewActor::Human, "human"), (ReviewActor::Agent, "agent")] {
            assert_eq!(actor.as_str(), spelling);
            assert_eq!(
                serde_json::to_string(&actor).unwrap_or_default(),
                format!("\"{spelling}\"")
            );
            assert_eq!(
                serde_json::from_str::<ReviewActor>(&format!("\"{spelling}\"")).ok(),
                Some(actor)
            );
        }
        assert!(serde_json::from_str::<ReviewActor>("\"robot\"").is_err());
        assert!(serde_json::from_str::<ReviewActor>("\"Human\"").is_err());

        let statuses = [
            (DisputeStatus::Open, "open"),
            (DisputeStatus::Adopted, "adopted"),
            (DisputeStatus::Rejected, "rejected"),
        ];
        for (status, spelling) in statuses {
            assert_eq!(status.as_str(), spelling);
            assert_eq!(
                serde_json::to_string(&status).unwrap_or_default(),
                format!("\"{spelling}\"")
            );
            assert_eq!(
                serde_json::from_str::<DisputeStatus>(&format!("\"{spelling}\"")).ok(),
                Some(status)
            );
        }
        assert!(serde_json::from_str::<DisputeStatus>("\"pending\"").is_err());
    }

    #[test]
    fn review_and_dispute_serde() {
        let parsed: Review = serde_json::from_str(
            "{\"by\":\"maintainer\",\"date\":\"2026-09-10\",\"method\":\"source-check\"}",
        )
        .unwrap_or_default();
        assert_eq!(parsed.by, "maintainer");
        assert_eq!(parsed.date, "2026-09-10");
        assert_eq!(parsed.method, ReviewMethod::SourceCheck);
        assert_eq!(parsed.note, None);
        assert_eq!(parsed.actor, None);

        let full: Review = serde_json::from_str(
            "{\"by\":\"reviewer-3\",\"date\":\"2026-09-10\",\"method\":\"judge\",\"note\":\"cross-checked\",\"actor\":\"agent\"}",
        )
        .unwrap_or_default();
        assert_eq!(full.method, ReviewMethod::Judge);
        assert_eq!(full.note.as_deref(), Some("cross-checked"));
        assert_eq!(full.actor, Some(ReviewActor::Agent));

        let parsed: Dispute = serde_json::from_str(
            "{\"claim\":\"the office stood empty\",\"held_by\":\"a newspaper\",\"source\":\"s-1\",\"status\":\"open\"}",
        )
        .unwrap_or_default();
        assert_eq!(parsed.claim, "the office stood empty");
        assert_eq!(parsed.held_by, "a newspaper");
        assert_eq!(parsed.source.as_deref(), Some("s-1"));
        assert_eq!(parsed.status, Some(DisputeStatus::Open));
        assert_eq!(parsed.assessment, None);
        assert_eq!(parsed.resolved_by, None);
        assert_eq!(parsed.resolved_at, None);

        let gaz: GazetteVocabulary =
            serde_json::from_str("{\"vocabulary\":[\"JORT\"],\"sourcePrefixes\":[\"jort-\"]}")
                .unwrap_or_default();
        assert_eq!(gaz.vocabulary, strings(&["JORT"]));
        assert_eq!(gaz.source_prefixes, strings(&["jort-"]));
        let json = serde_json::to_string(&gaz).unwrap_or_default();
        assert!(json.contains("\"sourcePrefixes\":[\"jort-\"]"), "{json}");
        assert!(!json.contains("source_prefixes"), "{json}");
    }

    // -- reviewer labels ---------------------------------------------------------

    #[test]
    fn reviewer_label_builtins() {
        let none: Vec<String> = Vec::new();
        assert!(reviewer_label_matches(&none, "maintainer"));
        assert!(reviewer_label_matches(&none, "reviewer-0"));
        assert!(reviewer_label_matches(&none, "reviewer-12"));
        assert!(reviewer_label_matches(&none, "reviewer-007"));
        assert!(!reviewer_label_matches(&none, "maintainer "));
        assert!(!reviewer_label_matches(&none, " maintainer"));
        assert!(!reviewer_label_matches(&none, "Maintainer"));
        assert!(!reviewer_label_matches(&none, "maintainers belongs"));
        assert!(!reviewer_label_matches(&none, "reviewer-"));
        assert!(!reviewer_label_matches(&none, "reviewer-one"));
        assert!(!reviewer_label_matches(&none, "reviewer-1a"));
        assert!(!reviewer_label_matches(&none, "reviewer-1 "));
        assert!(!reviewer_label_matches(&none, "Jane Doe"));
        assert!(!reviewer_label_matches(&none, ""));
    }

    #[test]
    fn reviewer_label_fixed_passes_are_literal() {
        let deployment = labels(&[
            "Initial compilation",
            "JORT verification pass",
            "A.B (v2) [x]*",
        ]);
        assert!(reviewer_label_matches(&deployment, "Initial compilation"));
        assert!(reviewer_label_matches(
            &deployment,
            "JORT verification pass"
        ));
        assert!(!reviewer_label_matches(&deployment, "initial compilation"));
        assert!(!reviewer_label_matches(
            &deployment,
            "JORT verification pass "
        ));
        assert!(!reviewer_label_matches(&deployment, "JORT verification"));
        // Regex metacharacters in a label are literal, never pattern syntax.
        assert!(reviewer_label_matches(&deployment, "A.B (v2) [x]*"));
        assert!(!reviewer_label_matches(&deployment, "AXB (v2) [x]*"));
        assert!(!reviewer_label_matches(&deployment, "A.B (v2) [x]"));
        assert!(!reviewer_label_matches(&deployment, "A.B v2 x"));
        // An empty label matches only the empty candidate, as the TS
        // pattern's empty alternative does.
        let with_empty = labels(&[""]);
        assert!(reviewer_label_matches(&with_empty, ""));
        assert!(!reviewer_label_matches(&with_empty, "x"));
    }

    #[test]
    fn reviewer_label_dated_passes() {
        let deployment = labels(&["Research pass YYYY-MM-DD", "C++ pass YYYY-MM-DD"]);
        assert!(reviewer_label_matches(
            &deployment,
            "Research pass 2026-10-09"
        ));
        assert!(reviewer_label_matches(&deployment, "C++ pass 2026-01-01"));
        assert!(!reviewer_label_matches(&deployment, "C pass 2026-01-01"));
        assert!(!reviewer_label_matches(
            &deployment,
            "Research pass 2026-10-9"
        ));
        assert!(!reviewer_label_matches(
            &deployment,
            "Research pass 2026-1-09"
        ));
        assert!(!reviewer_label_matches(
            &deployment,
            "Research pass 26-10-09"
        ));
        assert!(!reviewer_label_matches(
            &deployment,
            "Research pass 2026-10-09x"
        ));
        assert!(!reviewer_label_matches(
            &deployment,
            "Research pass  2026-10-09"
        ));
        assert!(!reviewer_label_matches(
            &deployment,
            "Research pass abcd-ef-gh"
        ));
        assert!(!reviewer_label_matches(
            &deployment,
            "Research pass YYYY-MM-DD"
        ));
        // The day is calendar-shaped only: ninety-nine is a fine month here.
        assert!(reviewer_label_matches(
            &deployment,
            "Research pass 9999-99-99"
        ));
        assert!(reviewer_label_matches(
            &deployment,
            "Research pass 0000-00-00"
        ));
        // A label that merely resembles the suffix is a fixed label.
        let fixed = labels(&["Pass YYYY-MM-D"]);
        assert!(reviewer_label_matches(&fixed, "Pass YYYY-MM-D"));
        assert!(!reviewer_label_matches(&fixed, "Pass 2026-01-01"));
        // An empty prefix is a dated pass over a bare leading space.
        let bare = labels(&[" YYYY-MM-DD"]);
        assert!(reviewer_label_matches(&bare, " 2026-01-01"));
        assert!(!reviewer_label_matches(&bare, "2026-01-01"));
    }

    #[test]
    fn reviewer_label_message_verbatim() {
        assert_eq!(
            reviewer_label_message(&[]),
            "reviewer must be a role label: maintainer or reviewer-N (V23)"
        );
        assert_eq!(
            reviewer_label_message(&labels(&["Initial compilation"])),
            "reviewer must be a role label: maintainer, Initial compilation, or reviewer-N (V23)"
        );
        assert_eq!(
            reviewer_label_message(&labels(&[
                "Initial compilation",
                "JORT verification pass",
                "Research pass YYYY-MM-DD",
            ])),
            "reviewer must be a role label: maintainer, Initial compilation, JORT verification pass, Research pass YYYY-MM-DD, or reviewer-N (V23)"
        );
        // JS string truthiness: one empty label joins to the empty string.
        assert_eq!(
            reviewer_label_message(&labels(&[""])),
            "reviewer must be a role label: maintainer or reviewer-N (V23)"
        );
    }

    // -- validate_review --------------------------------------------------------

    #[test]
    fn validate_review_valid() {
        let deployment = labels(&["Gazette verification pass", "Research pass YYYY-MM-DD"]);
        assert!(validate_review(&review("maintainer", "2026-09-10"), &deployment).is_empty());
        assert!(validate_review(
            &review("Gazette verification pass", "2024-02-29"),
            &deployment
        )
        .is_empty());
        assert!(validate_review(&review("reviewer-12", "2026-09-10"), &deployment).is_empty());
        assert!(validate_review(
            &review("Research pass 2026-10-09", "2026-10-09"),
            &deployment
        )
        .is_empty());
    }

    #[test]
    fn validate_review_bad_label() {
        let deployment = labels(&["Gazette verification pass"]);
        let issues = validate_review(&review("Jane Doe", "2026-09-10"), &deployment);
        assert_eq!(issues.len(), 1);
        let first = issues.first().cloned().unwrap_or_default();
        assert_eq!(first.rule, REVIEW_RULE);
        assert_eq!(first.rule, "V23");
        assert_eq!(first.path, vec!["by".to_string()]);
        assert_eq!(
            first.message,
            "reviewer must be a role label: maintainer, Gazette verification pass, or reviewer-N (V23)"
        );
    }

    #[test]
    fn validate_review_dates() {
        let deployment: Vec<String> = Vec::new();
        // Well-shaped but impossible: calendar finding only.
        for impossible in [
            "2026-02-31",
            "2026-02-29",
            "2026-13-01",
            "2026-04-31",
            "0000-01-01",
        ] {
            let issues = validate_review(&review("maintainer", impossible), &deployment);
            assert_eq!(issues.len(), 1, "{impossible}");
            let first = issues.first().cloned().unwrap_or_default();
            assert_eq!(first.rule, "V23");
            assert_eq!(first.path, vec!["date".to_string()]);
            assert_eq!(
                first.message,
                "review date must be a calendar-valid date (V23)"
            );
        }
        // Leap years: 2024 and 2000 are leap, 2100 is not.
        assert!(validate_review(&review("maintainer", "2000-02-29"), &deployment).is_empty());
        assert_eq!(
            validate_review(&review("maintainer", "2100-02-29"), &deployment).len(),
            1
        );
        // Malformed: the chained refines report shape and calendar together.
        for malformed in ["26/07/2026", "2026-9-10", "not-a-date", "", "2026-09-10 "] {
            let issues = validate_review(&review("maintainer", malformed), &deployment);
            assert_eq!(issues.len(), 2, "{malformed:?}");
            assert_eq!(
                issues.first().map(|i| i.message.as_str()),
                Some("review date must be an ISO date (YYYY-MM-DD)")
            );
            assert_eq!(
                issues.get(1).map(|i| i.message.as_str()),
                Some("review date must be a calendar-valid date (V23)")
            );
        }
        // Bad label and bad date: schema order, label first.
        let issues = validate_review(&review("Jane Doe", "2026-02-31"), &deployment);
        assert_eq!(issues.len(), 2);
        assert_eq!(
            issues.first().map(|i| i.path.as_slice()),
            Some(["by".to_string()].as_slice())
        );
        assert_eq!(
            issues.get(1).map(|i| i.path.as_slice()),
            Some(["date".to_string()].as_slice())
        );
    }

    // -- validate_dispute --------------------------------------------------------

    #[test]
    fn validate_dispute_valid() {
        assert!(validate_dispute(&dispute("the claim", "an observer", None)).is_empty());
        assert!(validate_dispute(&dispute("abc", "ab", Some("s-1"))).is_empty());
        // UTF-16 length: two astral characters are four JS characters.
        assert!(validate_dispute(&dispute("\u{1f600}\u{1f600}", "ab", None)).is_empty());
        let mut full = dispute("the claim", "an observer", Some("gazette-2022-decree-44"));
        full.assessment = Some(String::new());
        full.status = Some(DisputeStatus::Rejected);
        full.resolved_by = Some(String::new());
        full.resolved_at = Some("whenever".to_string());
        assert!(validate_dispute(&full).is_empty());
    }

    #[test]
    fn validate_dispute_findings() {
        let issues = validate_dispute(&dispute("ab", "x", Some("Bad_Source")));
        assert_eq!(issues.len(), 3);
        let fields: Vec<&str> = issues
            .iter()
            .map(|i| i.path.first().map(String::as_str).unwrap_or(""))
            .collect();
        assert_eq!(fields, vec!["claim", "held_by", "source"]);
        assert!(issues.iter().all(|i| i.rule == SCHEMA_RULE));
        assert_eq!(issues.first().map(|i| i.rule.as_str()), Some("V19"));
        assert_eq!(
            issues.first().map(|i| i.message.as_str()),
            Some("a dispute claim must be at least 3 non-blank characters")
        );
        assert_eq!(
            issues.get(1).map(|i| i.message.as_str()),
            Some("a dispute holder must be at least 2 non-blank characters")
        );
        assert_eq!(
            issues.get(2).map(|i| i.message.as_str()),
            Some("ids must be lowercase kebab-case")
        );

        // Whitespace-only and trimmed-too-short values fail the same way.
        assert_eq!(validate_dispute(&dispute("   ", "ab", None)).len(), 1);
        assert_eq!(validate_dispute(&dispute("  ab ", "ab", None)).len(), 1);
        assert_eq!(validate_dispute(&dispute("abc", " a ", None)).len(), 1);
        assert!(validate_dispute(&dispute(" abc ", " ab ", None)).is_empty());
        // One astral character is two JS characters: too short for a claim,
        // long enough for a holder.
        assert_eq!(validate_dispute(&dispute("\u{1f600}", "ab", None)).len(), 1);
        assert!(validate_dispute(&dispute("abc", "\u{1f600}", None)).is_empty());
        // A present-but-empty source is not a slug; an absent one is fine.
        assert_eq!(validate_dispute(&dispute("abc", "ab", Some(""))).len(), 1);
    }

    // -- review_overclaims --------------------------------------------------------

    #[test]
    fn overclaims_engine_cases() {
        let gaz = gazette();
        assert!(review_overclaims(
            &gaz,
            Some("checked directly against the JORT decree text"),
            &strings(&["tier3-article"])
        ));
        assert!(!review_overclaims(
            &gaz,
            Some("checked directly against the JORT decree text"),
            &strings(&["jort-2020-123"])
        ));
        assert!(review_overclaims(
            &gaz,
            Some("CHECKED against the GAZETTE bulletin"),
            &strings(&["tier3-article"])
        ));
        assert!(!review_overclaims(
            &gaz,
            Some("NOT verified against a JORT decree \u{2014} corroborated in the press only"),
            &strings(&[])
        ));
        assert!(!review_overclaims(
            &gaz,
            Some("reviewed the press coverage of the handover"),
            &strings(&["tier3-article"])
        ));
        assert!(!review_overclaims(&gaz, None, &strings(&[])));
    }

    #[test]
    fn overclaims_guards() {
        let gaz = gazette();
        // An empty vocabulary disables the check entirely.
        let empty_vocab = GazetteVocabulary {
            vocabulary: Vec::new(),
            source_prefixes: strings(&["jort-"]),
        };
        assert!(!review_overclaims(
            &empty_vocab,
            Some("checked against the JORT decree"),
            &strings(&[])
        ));
        // Empty prefixes: a gazette claim overclaims whatever is cited.
        let no_prefixes = GazetteVocabulary {
            vocabulary: strings(&["JORT"]),
            source_prefixes: Vec::new(),
        };
        assert!(review_overclaims(
            &no_prefixes,
            Some("checked against the JORT decree"),
            &strings(&["jort-1"])
        ));
        assert!(!review_overclaims(
            &no_prefixes,
            Some("checked against the decree"),
            &strings(&[])
        ));
        // The prefix match is anchored and case-sensitive.
        assert!(review_overclaims(
            &gaz,
            Some("checked against the JORT decree"),
            &strings(&["JORT-1"])
        ));
        assert!(review_overclaims(
            &gaz,
            Some("checked against the JORT decree"),
            &strings(&["xjort-1"])
        ));
        assert!(!review_overclaims(
            &gaz,
            Some("checked against the JORT decree"),
            &strings(&["tier3-article", "jort-2020-123"])
        ));
        // Word boundaries on the vocabulary: "gazettes" does not claim, a
        // hyphenated "the-gazette" does.
        assert!(!review_overclaims(
            &gaz,
            Some("checked the gazettes carefully"),
            &strings(&[])
        ));
        assert!(review_overclaims(
            &gaz,
            Some("checked the-gazette text"),
            &strings(&[])
        ));
        // "not" inside another word is no disclaimer.
        assert!(review_overclaims(
            &gaz,
            Some("JORT notebook verified by the desk"),
            &strings(&[])
        ));
        // The disclaimer works for "checked" too, and anywhere in the note.
        assert!(!review_overclaims(
            &gaz,
            Some("gazette not checked at all"),
            &strings(&[])
        ));
        assert!(!review_overclaims(
            &gaz,
            Some("JORT verified, not checked"),
            &strings(&[])
        ));
        // A full stop between "not" and "verified" breaks the disclaimer.
        assert!(review_overclaims(
            &gaz,
            Some("JORT not. verified by the desk"),
            &strings(&[])
        ));
    }

    #[test]
    fn overclaims_negation_window() {
        let gaz = gazette();
        let filler = |count: usize| "x".repeat(count);
        // Between "not" and "verified" sit: a space, the filler, a space.
        // The TS guard admits at most 40 characters there.
        for (count, expected) in [
            (0_usize, false),
            (37, false),
            (38, false),
            (39, true),
            (60, true),
        ] {
            let method = format!("JORT not {} verified", filler(count));
            assert_eq!(
                review_overclaims(&gaz, Some(&method), &strings(&[])),
                expected,
                "filler {count}"
            );
        }
    }

    #[test]
    fn overclaims_vocabulary_is_literal() {
        let dotted = GazetteVocabulary {
            vocabulary: strings(&["J.O.R.T"]),
            source_prefixes: strings(&["jort-"]),
        };
        assert!(review_overclaims(
            &dotted,
            Some("verified against the J.O.R.T. text"),
            &strings(&[])
        ));
        assert!(!review_overclaims(
            &dotted,
            Some("verified against the JXOXKXT text"),
            &strings(&[])
        ));
        let phrase = GazetteVocabulary {
            vocabulary: strings(&["gazette bulletin"]),
            source_prefixes: strings(&["jort-"]),
        };
        assert!(review_overclaims(
            &phrase,
            Some("checked the gazette bulletin today"),
            &strings(&[])
        ));
        assert!(!review_overclaims(
            &phrase,
            Some("checked the gazette  bulletin today"),
            &strings(&[])
        ));
        // Non-ASCII text around the match does not disturb the boundaries.
        assert!(review_overclaims(
            &gazette(),
            Some("caf\u{e9} checked against the JORT decree"),
            &strings(&[])
        ));
    }

    // -- proptest -----------------------------------------------------------------

    proptest! {
        /// The built-ins match under every deployment label set.
        #[test]
        fn prop_builtins_always_match(
            labels in proptest::collection::vec("[A-Za-z ]{0,10}", 0..4),
            digits in "[0-9]{1,6}",
        ) {
            prop_assert!(reviewer_label_matches(&labels, "maintainer"));
            let numbered = format!("reviewer-{digits}");
            prop_assert!(reviewer_label_matches(&labels, &numbered));
        }

        /// A fixed (non-dated) label always matches itself, and never with
        /// padding added.
        #[test]
        fn prop_fixed_labels_match_themselves(
            label in "[A-Za-z][A-Za-z0-9 .+*\\[\\]()]{0,12}",
        ) {
            prop_assume!(!label.ends_with(DATED_PASS));
            let set = vec![label.clone()];
            prop_assert!(reviewer_label_matches(&set, &label));
            let padded_right = format!("{label} ");
            let padded_left = format!(" {label}");
            prop_assert!(!reviewer_label_matches(&set, &padded_right));
            prop_assert!(!reviewer_label_matches(&set, &padded_left));
        }

        /// A dated pass matches its prefix plus any ISO-shaped day, and a
        /// short day never matches.
        #[test]
        fn prop_dated_pass_shape(
            prefix in "[A-Za-z][A-Za-z ]{0,8}",
            year in 0..10000i32,
            month in 0..100i32,
            day in 0..100i32,
        ) {
            prop_assume!(!prefix.ends_with(' '));
            let label = format!("{prefix} YYYY-MM-DD");
            let set = vec![label];
            let candidate = format!("{prefix} {year:04}-{month:02}-{day:02}");
            prop_assert!(reviewer_label_matches(&set, &candidate));
            let short = format!("{prefix} {year:04}-{month:02}-{day:01}");
            // {day:01} is just the number, so a one-digit rendering is short
            // exactly when the rendered day within width two is one char.
            if day < 10 {
                prop_assert!(!reviewer_label_matches(&set, &short));
            }
        }

        /// The refusal message lists the deployment labels verbatim.
        #[test]
        fn prop_label_message_lists_labels(
            items in proptest::collection::vec("[A-Za-z ]{1,8}", 1..4),
        ) {
            let message = reviewer_label_message(&items);
            for item in &items {
                prop_assert!(message.contains(item.as_str()));
            }
            prop_assert!(message.starts_with("reviewer must be a role label: maintainer, "));
            prop_assert!(message.ends_with(", or reviewer-N (V23)"));
        }

        /// No method, no claim; no vocabulary, no claim.
        #[test]
        fn prop_overclaims_needs_method_and_vocabulary(
            method in "[A-Za-z ]{0,20}",
            prefixes in proptest::collection::vec("[a-z-]{1,4}", 0..3),
            sources in proptest::collection::vec("[a-z0-9-]{1,6}", 0..3),
        ) {
            let gaz = GazetteVocabulary {
                vocabulary: Vec::new(),
                source_prefixes: prefixes.clone(),
            };
            prop_assert!(!review_overclaims(&gaz, Some(&method), &sources));
            let full = gazette();
            prop_assert!(!review_overclaims(&full, None, &sources));
        }

        /// A cited matching prefix always answers the claim.
        #[test]
        fn prop_cited_prefix_answers(
            tail in "[a-z0-9-]{0,8}",
        ) {
            let gaz = gazette();
            let source = format!("jort-{tail}");
            prop_assert!(!review_overclaims(
                &gaz,
                Some("checked directly against the JORT decree text"),
                &[source],
            ));
        }

        /// The negation window is exactly 40 non-period characters between
        /// "not" and "verified": a space, the filler, and a space.
        #[test]
        fn prop_negation_window_boundary(filler_len in 0_usize..60) {
            let gaz = gazette();
            let method = format!("JORT not {} verified", "x".repeat(filler_len));
            let over = review_overclaims(&gaz, Some(&method), &strings(&[]));
            prop_assert_eq!(over, filler_len + 2 > 40);
        }
    }
}
