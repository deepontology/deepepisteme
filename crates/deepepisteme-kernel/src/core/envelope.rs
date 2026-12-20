//! kernel/envelope: the evidence envelope every claim-bearing kind carries.
//!
//!   * Mandatory prose is checked with [`non_blank`]: whitespace is a missing
//!     field, and the length is the JS string length (UTF-16 code units).
//!   * A derived `inferred` claim needs reasoning and a falsifier; a derived
//!     `unsubstantiated` claim needs attribution; grade C/D claims need
//!     attribution.
//!   * Required kinds must cite at least one source.
//!   * An authored basis stronger than the grade implies is an override. It
//!     requires a review, reasoning, a falsifier where an inference is
//!     involved, a source and `basis_override_reason`; registered overrides
//!     are enumerated as live exceptions instead of being silently reverted.
//!   * A source relation is a second axis beside the basis (V26).
//!
//! Mirrors `src/kernel/envelope.ts`. The refine checks carried no zod path,
//! so their issues carry an empty path exactly as zod reports them; the
//! superRefine checks carry the explicit paths from the TS source.

use serde::{Deserialize, Serialize};

use crate::core::basis::{derive_basis, is_basis_upgrade, Basis, Confidence, Verification};
use crate::exceptions::ConvertedExceptions;

/// Rule id for any schema issue (untagged issues cite the schema audit).
pub const SCHEMA_RULE: &str = "V19";
/// The neutral default exception-file words: a register, never one
/// deployment's file.
pub const DEFAULT_EXCEPTION_FILE: &str = "the exception register";
/// V12: every claim record must cite at least one source.
pub const RULE_SOURCES: &str = "V12";
/// V18: an inferred claim must state reasoning and a falsifier.
pub const RULE_INFERRED: &str = "V18";
/// V20: attribution.
pub const RULE_ATTRIBUTION: &str = "V20";
/// V26: the source relation is a second axis beside the basis.
pub const RULE_SOURCE_RELATION: &str = "V26";
/// V27: a basis override carries its provenance.
pub const RULE_BASIS_OVERRIDE: &str = "V27";

/// Claim records that must cite at least one source, in TS order.
pub const REQUIRED_SOURCE_KINDS: [&str; 14] = [
    "institution",
    "person",
    "position",
    "relationship",
    "event",
    "agreement",
    "world-claim",
    "company",
    "contract",
    "licence",
    "vacancy",
    "declaration",
    "education",
    "place",
];

/// How the cited sources relate to the claim itself (V26). Serialises
/// kebab-case: `"direct-record"`, `"direct-report"`, `"corroborated-report"`,
/// `"single-report"`, `"inference-from-records"`, `"circulating-claim"`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SourceRelation {
    DirectRecord,
    DirectReport,
    CorroboratedReport,
    SingleReport,
    InferenceFromRecords,
    CirculatingClaim,
}

impl SourceRelation {
    /// The serde / TS spelling of the relation.
    pub const fn as_str(self) -> &'static str {
        match self {
            SourceRelation::DirectRecord => "direct-record",
            SourceRelation::DirectReport => "direct-report",
            SourceRelation::CorroboratedReport => "corroborated-report",
            SourceRelation::SingleReport => "single-report",
            SourceRelation::InferenceFromRecords => "inference-from-records",
            SourceRelation::CirculatingClaim => "circulating-claim",
        }
    }
}

/// V26: which source relationships can honestly carry which kinds of claim.
/// `documented` means the record itself is held, so a report relation
/// contradicts it; `inferred` means nobody states it; a circulating claim is
/// the whole of `unsubstantiated`. The four allowed sets partition the six
/// relations disjointly.
pub const fn relation_allowed(basis: Basis, relation: SourceRelation) -> bool {
    match basis {
        Basis::Documented => matches!(relation, SourceRelation::DirectRecord),
        Basis::Reported => matches!(
            relation,
            SourceRelation::DirectReport
                | SourceRelation::CorroboratedReport
                | SourceRelation::SingleReport
        ),
        Basis::Inferred => matches!(relation, SourceRelation::InferenceFromRecords),
        Basis::Unsubstantiated => matches!(relation, SourceRelation::CirculatingClaim),
    }
}

/// The allowed relations for a basis, in TS `RELATION_ALLOWED` order.
pub const fn allowed_relations(basis: Basis) -> &'static [SourceRelation] {
    match basis {
        Basis::Documented => &[SourceRelation::DirectRecord],
        Basis::Reported => &[
            SourceRelation::DirectReport,
            SourceRelation::CorroboratedReport,
            SourceRelation::SingleReport,
        ],
        Basis::Inferred => &[SourceRelation::InferenceFromRecords],
        Basis::Unsubstantiated => &[SourceRelation::CirculatingClaim],
    }
}

/// True when `kind` is in the default required-source set.
pub fn is_required_source_kind(kind: &str) -> bool {
    REQUIRED_SOURCE_KINDS.contains(&kind)
}

/// Ids are lowercase kebab-case: `^[a-z0-9][a-z0-9-]*$` (ASCII, non-empty).
/// A trailing hyphen is allowed, as the regex allows it.
pub fn is_slug(v: &str) -> bool {
    let bytes = v.as_bytes();
    match bytes.first() {
        Some(first) if first.is_ascii_lowercase() || first.is_ascii_digit() => {}
        _ => return false,
    }
    bytes
        .iter()
        .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
}

/// A mandatory text field is satisfied only by a string with real content.
/// `z.string().min(1)` accepts a single space; that is not required. The
/// trimmed length is counted in UTF-16 code units, exactly like JS
/// `String.prototype.length`, so a surrogate pair counts as two. The trim
/// removes whitespace and the BOM, matching the JS trim set (and the
/// `exceptions.rs` precedent).
pub fn non_blank(v: Option<&str>, min: usize) -> bool {
    match v {
        Some(text) => {
            let trimmed = text.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
            trimmed.encode_utf16().count() >= min
        }
        None => false,
    }
}

/// The words an envelope finding carries that a deployment owns. Both texts
/// are optional; the defaults name no file and no rule. `requires_sources`,
/// when set, wins over the default required-kind membership for the kind.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EnvelopeTexts {
    /// Where an escape is recorded, as a file name or a register name.
    #[serde(default)]
    pub exception_file: Option<String>,
    /// Rule id a basis-override issue names after the pair, e.g. `'V99'`.
    #[serde(default)]
    pub basis_override_rule: Option<String>,
    /// Whether this kind must cite at least one source (V12).
    #[serde(default)]
    pub requires_sources: Option<bool>,
}

/// One envelope finding: the rule it cites, the record path, and the message.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct EnvelopeIssue {
    pub rule: String,
    pub path: Vec<String>,
    pub message: String,
}

fn issue(rule: &str, path: Vec<String>, message: String) -> EnvelopeIssue {
    EnvelopeIssue {
        rule: rule.to_string(),
        path,
        message,
    }
}

fn exception_file_of(texts: Option<&EnvelopeTexts>) -> &str {
    match texts {
        Some(texts) => match texts.exception_file.as_deref() {
            Some(file) => file,
            None => DEFAULT_EXCEPTION_FILE,
        },
        None => DEFAULT_EXCEPTION_FILE,
    }
}

/// True when a claim-bearing record cites no source and no live `no-source`
/// entry excuses it. `requires_sources`, when set, wins over the default
/// required-kind membership. A missing id uses the JS template spelling
/// (`"undefined"`) for the exception key, as `${kind}:${record.id}` does.
pub fn missing_source_citation(
    kind: &str,
    id: Option<&str>,
    sources_len: usize,
    exceptions: Option<&ConvertedExceptions>,
    requires_sources: Option<bool>,
) -> bool {
    let required = match requires_sources {
        Some(wanted) => wanted,
        None => is_required_source_kind(kind),
    };
    if !required {
        return false;
    }
    if sources_len > 0 {
        return false;
    }
    match exceptions {
        Some(exceptions) => {
            let key = format!("{}:{}", kind, id.unwrap_or("undefined"));
            !exceptions.empty_sources.contains(&key)
        }
        None => true,
    }
}

/// The decomposed record fields a basis-override check reads.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct BasisOverrideInput<'a> {
    /// The authored basis, when the record states one.
    pub basis: Option<Basis>,
    /// Whether the record carries a review object.
    pub has_review: bool,
    pub reasoning: Option<&'a str>,
    pub falsifiable_by: Option<&'a str>,
    pub sources_len: usize,
    pub basis_override_reason: Option<&'a str>,
}

/// What an authored-basis override still owes, one sentence per missing
/// part, in TS order. Mirrors `basisOverrideGaps` byte-for-byte.
pub fn basis_override_gaps(
    input: &BasisOverrideInput<'_>,
    derived: Basis,
    texts: Option<&EnvelopeTexts>,
) -> Vec<String> {
    let exception_file = exception_file_of(texts);
    let mut gaps: Vec<String> = Vec::new();
    if !input.has_review {
        gaps.push("a basis override requires a review object with a date and method".to_string());
    }
    if !non_blank(input.reasoning, 1) {
        gaps.push("a basis override requires non-blank reasoning".to_string());
    }
    if (input.basis == Some(Basis::Inferred) || derived == Basis::Inferred)
        && !non_blank(input.falsifiable_by, 1)
    {
        gaps.push(
            "a basis override on an inference requires a non-blank falsifiable_by".to_string(),
        );
    }
    if input.sources_len < 1 {
        gaps.push("a basis override requires at least one source".to_string());
    }
    if !non_blank(input.basis_override_reason, 10) {
        gaps.push(format!(
            "a basis override requires basis_override_reason of at least 10 non-blank characters, or a live entry in {exception_file}"
        ));
    }
    gaps
}

/// The prefix every V27 finding carries: what was authored over what was
/// implied.
pub fn basis_override_pair(authored_basis: &str, derived: Basis) -> String {
    format!(
        "authored basis \"{authored_basis}\" over grade-implied \"{}\"",
        derived.as_str()
    )
}

/// The decomposed record fields [`check_claim_envelope`] reads. Decomposed
/// the way [`BasisOverrideInput`] is: a review is its presence, sources are
/// their count.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ClaimEnvelopeInput<'a> {
    pub confidence: Confidence,
    pub verification: Verification,
    /// The authored basis, when the record states one.
    pub basis: Option<Basis>,
    pub attributed_to: Option<&'a str>,
    pub reasoning: Option<&'a str>,
    pub falsifiable_by: Option<&'a str>,
    pub basis_override_reason: Option<&'a str>,
    /// Whether the record carries a review object.
    pub has_review: bool,
    pub sources_len: usize,
    pub source_relation: Option<SourceRelation>,
    pub independence: Option<usize>,
}

impl Default for ClaimEnvelopeInput<'_> {
    /// The schema defaults: grade B, unflagged, no authored basis, no
    /// sources, no relation.
    fn default() -> Self {
        ClaimEnvelopeInput {
            confidence: Confidence::B,
            verification: Verification::Unflagged,
            basis: None,
            attributed_to: None,
            reasoning: None,
            falsifiable_by: None,
            basis_override_reason: None,
            has_review: false,
            sources_len: 0,
            source_relation: None,
            independence: None,
        }
    }
}

/// The shared claim envelope, applied without a zod schema. Implements all
/// six checks of `withClaimEnvelope` in their TS order, with the TS rule,
/// path and message strings. Checks 1-4 are zod refines and carry an empty
/// path; check 5 (basis override) carries path `["basis"]`; check 6 (V26)
/// carries `["source_relation"]` / `["independence"]`.
pub fn check_claim_envelope(
    kind: &str,
    id: Option<&str>,
    input: &ClaimEnvelopeInput<'_>,
    exceptions: Option<&ConvertedExceptions>,
    texts: Option<&EnvelopeTexts>,
) -> Vec<EnvelopeIssue> {
    let mut issues: Vec<EnvelopeIssue> = Vec::new();
    let effective = derive_basis(input.confidence, input.verification, input.basis);

    // 1. Grade C/D claims must name who is making the claim.
    if matches!(input.confidence, Confidence::C | Confidence::D)
        && !non_blank(input.attributed_to, 1)
    {
        issues.push(issue(
            RULE_ATTRIBUTION,
            Vec::new(),
            "grade C/D claims must name who is making the claim (attributed_to, non-blank)"
                .to_string(),
        ));
    }

    // 2. An inferred claim must state its reasoning and its falsifier.
    if effective == Basis::Inferred
        && (!non_blank(input.reasoning, 1) || !non_blank(input.falsifiable_by, 1))
    {
        issues.push(issue(
            RULE_INFERRED,
            Vec::new(),
            "an inferred claim must state its reasoning and what would falsify it (non-blank)"
                .to_string(),
        ));
    }

    // 3. An unsubstantiated claim must name where the claim circulates.
    if effective == Basis::Unsubstantiated && !non_blank(input.attributed_to, 1) {
        issues.push(issue(
            RULE_ATTRIBUTION,
            Vec::new(),
            "an unsubstantiated claim must name where the claim circulates (non-blank)".to_string(),
        ));
    }

    // 4. Required kinds must cite at least one source, or be excepted.
    let requires_sources = match texts {
        Some(texts) => texts.requires_sources,
        None => None,
    };
    if missing_source_citation(kind, id, input.sources_len, exceptions, requires_sources) {
        issues.push(issue(
            RULE_SOURCES,
            Vec::new(),
            format!(
                "rule 2: every claim record must cite at least one source, or be listed in {} with an owner and a deadline",
                exception_file_of(texts)
            ),
        ));
    }

    // 5. A basis override owes its provenance, unless it is registered.
    if let Some(authored) = input.basis {
        let derived = derive_basis(input.confidence, input.verification, None);
        if is_basis_upgrade(authored, derived) {
            let registered = match exceptions {
                Some(exceptions) => {
                    let key = format!(
                        "{}:{}:{}>{}",
                        kind,
                        id.unwrap_or("undefined"),
                        derived.as_str(),
                        authored.as_str()
                    );
                    exceptions.basis_overrides.contains(&key)
                }
                None => false,
            };
            if !registered {
                let pair = basis_override_pair(authored.as_str(), derived);
                let override_tag = match texts {
                    Some(texts) => match texts.basis_override_rule.as_deref() {
                        Some(rule) if !rule.is_empty() => format!(" ({rule})"),
                        _ => String::new(),
                    },
                    None => String::new(),
                };
                let gaps_input = BasisOverrideInput {
                    basis: input.basis,
                    has_review: input.has_review,
                    reasoning: input.reasoning,
                    falsifiable_by: input.falsifiable_by,
                    sources_len: input.sources_len,
                    basis_override_reason: input.basis_override_reason,
                };
                for missing in basis_override_gaps(&gaps_input, derived, texts) {
                    issues.push(issue(
                        RULE_BASIS_OVERRIDE,
                        vec!["basis".to_string()],
                        format!("{pair}{override_tag}: {missing}"),
                    ));
                }
            }
        }
    }

    // 6. V26: the source relation is checked against the effective basis,
    // and the relation and the independence count stand or fall together.
    if let Some(relation) = input.source_relation {
        if !relation_allowed(effective, relation) {
            issues.push(issue(
                RULE_SOURCE_RELATION,
                vec!["source_relation".to_string()],
                format!(
                    "source_relation \"{}\" is incompatible with basis \"{}\" (V26)",
                    relation.as_str(),
                    effective.as_str()
                ),
            ));
        }
        if input.independence.is_none() {
            issues.push(issue(
                RULE_SOURCE_RELATION,
                vec!["independence".to_string()],
                "source_relation requires independence: how many independent origins carry this claim? (V26)"
                    .to_string(),
            ));
        }
    }
    if let Some(independence) = input.independence {
        if independence > input.sources_len {
            issues.push(issue(
                RULE_SOURCE_RELATION,
                vec!["independence".to_string()],
                format!(
                    "independence {independence} exceeds the {} cited source(s) (V26)",
                    input.sources_len
                ),
            ));
        }
    }

    issues
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::exceptions::ConvertedExceptions;
    use proptest::prelude::*;

    const ALL_RELATIONS: [SourceRelation; 6] = [
        SourceRelation::DirectRecord,
        SourceRelation::DirectReport,
        SourceRelation::CorroboratedReport,
        SourceRelation::SingleReport,
        SourceRelation::InferenceFromRecords,
        SourceRelation::CirculatingClaim,
    ];

    const ALL_BASES: [Basis; 4] = [
        Basis::Documented,
        Basis::Reported,
        Basis::Inferred,
        Basis::Unsubstantiated,
    ];

    fn relation_strategy() -> impl Strategy<Value = SourceRelation> {
        prop_oneof![
            Just(SourceRelation::DirectRecord),
            Just(SourceRelation::DirectReport),
            Just(SourceRelation::CorroboratedReport),
            Just(SourceRelation::SingleReport),
            Just(SourceRelation::InferenceFromRecords),
            Just(SourceRelation::CirculatingClaim),
        ]
    }

    fn basis_strategy() -> impl Strategy<Value = Basis> {
        prop_oneof![
            Just(Basis::Documented),
            Just(Basis::Reported),
            Just(Basis::Inferred),
            Just(Basis::Unsubstantiated),
        ]
    }

    /// A clean grade-B record with one source and no authored basis.
    fn base_input() -> ClaimEnvelopeInput<'static> {
        ClaimEnvelopeInput {
            confidence: Confidence::B,
            verification: Verification::Unflagged,
            basis: None,
            attributed_to: None,
            reasoning: None,
            falsifiable_by: None,
            basis_override_reason: None,
            has_review: false,
            sources_len: 1,
            source_relation: None,
            independence: None,
        }
    }

    fn texts_with(exception_file: &str) -> EnvelopeTexts {
        EnvelopeTexts {
            exception_file: Some(exception_file.to_string()),
            basis_override_rule: None,
            requires_sources: None,
        }
    }

    fn empty_exceptions_with_empty_source(key: &str) -> ConvertedExceptions {
        let mut converted = ConvertedExceptions::default();
        converted.empty_sources.insert(key.to_string());
        converted
    }

    fn exceptions_with_override(key: &str) -> ConvertedExceptions {
        let mut converted = ConvertedExceptions::default();
        converted.basis_overrides.insert(key.to_string());
        converted
    }

    // -- constants and kinds -------------------------------------------------

    #[test]
    fn rule_constants_match_ts() {
        assert_eq!(SCHEMA_RULE, "V19");
        assert_eq!(DEFAULT_EXCEPTION_FILE, "the exception register");
        assert_eq!(RULE_SOURCES, "V12");
        assert_eq!(RULE_INFERRED, "V18");
        assert_eq!(RULE_ATTRIBUTION, "V20");
        assert_eq!(RULE_SOURCE_RELATION, "V26");
        assert_eq!(RULE_BASIS_OVERRIDE, "V27");
    }

    #[test]
    fn required_source_kinds_exact_list() {
        assert_eq!(
            REQUIRED_SOURCE_KINDS,
            [
                "institution",
                "person",
                "position",
                "relationship",
                "event",
                "agreement",
                "world-claim",
                "company",
                "contract",
                "licence",
                "vacancy",
                "declaration",
                "education",
                "place",
            ]
        );
        assert_eq!(REQUIRED_SOURCE_KINDS.len(), 14);
        for kind in REQUIRED_SOURCE_KINDS {
            assert!(is_required_source_kind(kind), "{kind}");
        }
        for kind in [
            "source",
            "question",
            "hypothesis",
            "verification",
            "role",
            "era",
            "region",
            "group-layer",
            "",
            "Person",
        ] {
            assert!(!is_required_source_kind(kind), "{kind:?}");
        }
    }

    // -- SourceRelation ------------------------------------------------------

    #[test]
    fn source_relation_table_and_serde() {
        let table = [
            (SourceRelation::DirectRecord, "direct-record"),
            (SourceRelation::DirectReport, "direct-report"),
            (SourceRelation::CorroboratedReport, "corroborated-report"),
            (SourceRelation::SingleReport, "single-report"),
            (
                SourceRelation::InferenceFromRecords,
                "inference-from-records",
            ),
            (SourceRelation::CirculatingClaim, "circulating-claim"),
        ];
        for (relation, spelling) in table {
            assert_eq!(relation.as_str(), spelling);
            assert_eq!(
                serde_json::to_string(&relation).unwrap_or_default(),
                format!("\"{spelling}\"")
            );
            assert_eq!(
                serde_json::from_str::<SourceRelation>(&format!("\"{spelling}\"")).ok(),
                Some(relation)
            );
        }
        assert!(serde_json::from_str::<SourceRelation>("\"direct_record\"").is_err());
        assert!(serde_json::from_str::<SourceRelation>("\"DirectRecord\"").is_err());
        assert!(serde_json::from_str::<SourceRelation>("\"documented\"").is_err());
    }

    #[test]
    fn relation_allowed_table() {
        assert_eq!(
            allowed_relations(Basis::Documented),
            &[SourceRelation::DirectRecord]
        );
        assert_eq!(
            allowed_relations(Basis::Reported),
            &[
                SourceRelation::DirectReport,
                SourceRelation::CorroboratedReport,
                SourceRelation::SingleReport,
            ]
        );
        assert_eq!(
            allowed_relations(Basis::Inferred),
            &[SourceRelation::InferenceFromRecords]
        );
        assert_eq!(
            allowed_relations(Basis::Unsubstantiated),
            &[SourceRelation::CirculatingClaim]
        );
        for basis in ALL_BASES {
            for relation in ALL_RELATIONS {
                let expected = allowed_relations(basis).contains(&relation);
                assert_eq!(
                    relation_allowed(basis, relation),
                    expected,
                    "{basis:?} / {relation:?}"
                );
            }
        }
    }

    #[test]
    fn relation_allowed_partitions_disjointly() {
        for relation in ALL_RELATIONS {
            let allowing: Vec<Basis> = ALL_BASES
                .iter()
                .copied()
                .filter(|basis| relation_allowed(*basis, relation))
                .collect();
            assert_eq!(allowing.len(), 1, "{relation:?} allowed by {allowing:?}");
        }
        let total: usize = ALL_BASES
            .iter()
            .map(|basis| allowed_relations(*basis).len())
            .sum();
        assert_eq!(total, 6);
    }

    // -- text predicates -----------------------------------------------------

    #[test]
    fn is_slug_cases() {
        for good in [
            "a",
            "1",
            "a1",
            "a-1",
            "some-person",
            "world-claim",
            "trailing-",
            "a--b",
            "0-x",
        ] {
            assert!(is_slug(good), "{good:?}");
        }
        for bad in [
            "",
            "-leading",
            "A",
            "Upper-case",
            "has space",
            "under_score",
            "dot.name",
            "plus+name",
            "tab\tname",
            "newline\nname",
            "é-name",
            "a/b",
        ] {
            assert!(!is_slug(bad), "{bad:?}");
        }
    }

    #[test]
    fn non_blank_cases() {
        assert!(!non_blank(None, 1));
        assert!(!non_blank(None, 0));
        assert!(non_blank(Some(""), 0));
        assert!(!non_blank(Some(""), 1));
        assert!(!non_blank(Some("   "), 1));
        assert!(non_blank(Some("  x  "), 1));
        assert!(!non_blank(Some("  x  "), 2));
        assert!(non_blank(Some("\t\n\r x \u{feff}"), 1));
        assert!(non_blank(Some("\u{a0}x\u{a0}"), 1));
        assert!(!non_blank(Some("\u{a0}\u{a0}"), 1));
        assert!(!non_blank(Some("\u{feff}\u{feff}"), 1));
        // JS length counts UTF-16 code units: one astral character is 2.
        assert!(non_blank(Some("\u{1f600}"), 2));
        assert!(!non_blank(Some("\u{1f600}"), 3));
        assert!(non_blank(Some("  \u{1f600}\u{1f600}  "), 4));
        assert!(!non_blank(Some("  \u{1f600}\u{1f600}  "), 5));
        // Combining marks are separate code units too.
        assert!(non_blank(Some("e\u{301}"), 2));
        assert!(!non_blank(Some(" \u{1f600} "), 3));
    }

    // -- missing_source_citation ---------------------------------------------

    #[test]
    fn missing_source_citation_cases() {
        // Required kind, no sources, no exception: missing.
        assert!(missing_source_citation(
            "person",
            Some("p-1"),
            0,
            None,
            None
        ));
        // A cited source answers it.
        assert!(!missing_source_citation(
            "person",
            Some("p-1"),
            1,
            None,
            None
        ));
        // A non-required kind is never missing by default.
        assert!(!missing_source_citation(
            "question",
            Some("q-1"),
            0,
            None,
            None
        ));
        assert!(!missing_source_citation("role", Some("r-1"), 0, None, None));
        // The override wins both ways.
        assert!(missing_source_citation(
            "widget",
            Some("w-1"),
            0,
            None,
            Some(true)
        ));
        assert!(!missing_source_citation(
            "person",
            Some("p-1"),
            0,
            None,
            Some(false)
        ));
        // A live exception for this record silences it; a neighbour's does not.
        let converted = empty_exceptions_with_empty_source("person:p-1");
        assert!(!missing_source_citation(
            "person",
            Some("p-1"),
            0,
            Some(&converted),
            None
        ));
        assert!(missing_source_citation(
            "person",
            Some("p-2"),
            0,
            Some(&converted),
            None
        ));
        // The vacancy is a required kind.
        assert!(missing_source_citation(
            "vacancy",
            Some("v-1"),
            0,
            None,
            None
        ));
        // No id: the JS template key is "kind:undefined".
        let undef = empty_exceptions_with_empty_source("person:undefined");
        assert!(!missing_source_citation(
            "person",
            None,
            0,
            Some(&undef),
            None
        ));
        assert!(missing_source_citation("person", None, 0, None, None));
    }

    // -- basis_override_gaps / pair ------------------------------------------

    #[test]
    fn basis_override_pair_exact() {
        assert_eq!(
            basis_override_pair("documented", Basis::Reported),
            "authored basis \"documented\" over grade-implied \"reported\""
        );
        assert_eq!(
            basis_override_pair("inferred", Basis::Unsubstantiated),
            "authored basis \"inferred\" over grade-implied \"unsubstantiated\""
        );
    }

    #[test]
    fn basis_override_gaps_bare_and_full() {
        let bare = BasisOverrideInput {
            basis: Some(Basis::Documented),
            has_review: false,
            reasoning: None,
            falsifiable_by: None,
            sources_len: 0,
            basis_override_reason: None,
        };
        assert_eq!(
            basis_override_gaps(&bare, Basis::Reported, None),
            vec![
                "a basis override requires a review object with a date and method".to_string(),
                "a basis override requires non-blank reasoning".to_string(),
                "a basis override requires at least one source".to_string(),
                "a basis override requires basis_override_reason of at least 10 non-blank characters, or a live entry in the exception register".to_string(),
            ]
        );

        let full = BasisOverrideInput {
            basis: Some(Basis::Documented),
            has_review: true,
            reasoning: Some("Reasoned from the decree structure."),
            falsifiable_by: None,
            sources_len: 1,
            basis_override_reason: Some(
                "The primary decree is the claim; the grade reflects the missing literature.",
            ),
        };
        assert!(basis_override_gaps(&full, Basis::Reported, None).is_empty());
    }

    #[test]
    fn basis_override_gaps_falsifier_only_on_inference() {
        let mut input = BasisOverrideInput {
            basis: Some(Basis::Documented),
            has_review: true,
            reasoning: Some("reasoning here"),
            falsifiable_by: None,
            sources_len: 1,
            basis_override_reason: Some("a long enough reason"),
        };
        // Neither authored nor derived is inferred: no falsifier owed.
        assert!(basis_override_gaps(&input, Basis::Reported, None).is_empty());
        // Derived inferred (grade C + needs-primary-source): falsifier owed.
        assert_eq!(
            basis_override_gaps(&input, Basis::Inferred, None),
            vec![
                "a basis override on an inference requires a non-blank falsifiable_by".to_string()
            ]
        );
        // Authored inferred: falsifier owed even when derived is not.
        input.basis = Some(Basis::Inferred);
        assert_eq!(
            basis_override_gaps(&input, Basis::Unsubstantiated, None),
            vec![
                "a basis override on an inference requires a non-blank falsifiable_by".to_string()
            ]
        );
        input.falsifiable_by = Some("A later decree reversing the structure.");
        assert!(basis_override_gaps(&input, Basis::Inferred, None).is_empty());
        input.falsifiable_by = Some("   ");
        assert_eq!(basis_override_gaps(&input, Basis::Inferred, None).len(), 1);
    }

    #[test]
    fn basis_override_gaps_reason_length_and_file_text() {
        let mut input = BasisOverrideInput {
            basis: Some(Basis::Documented),
            has_review: true,
            reasoning: Some("reasoning here"),
            falsifiable_by: None,
            sources_len: 1,
            basis_override_reason: Some("123456789"),
        };
        assert_eq!(basis_override_gaps(&input, Basis::Reported, None).len(), 1);
        input.basis_override_reason = Some("  1234567890  ");
        assert!(basis_override_gaps(&input, Basis::Reported, None).is_empty());
        // Five astral characters are ten UTF-16 code units: long enough.
        input.basis_override_reason = Some("\u{1f600}\u{1f600}\u{1f600}\u{1f600}\u{1f600}");
        assert!(basis_override_gaps(&input, Basis::Reported, None).is_empty());

        input.basis_override_reason = Some("short");
        let texts = texts_with("data/source-exceptions.yaml");
        assert_eq!(
            basis_override_gaps(&input, Basis::Reported, Some(&texts)),
            vec!["a basis override requires basis_override_reason of at least 10 non-blank characters, or a live entry in data/source-exceptions.yaml".to_string()]
        );
    }

    // -- EnvelopeTexts serde ---------------------------------------------------

    #[test]
    fn envelope_texts_serde_camel_case() {
        let texts: EnvelopeTexts = serde_json::from_str(
            "{\"exceptionFile\":\"the-register.yaml\",\"basisOverrideRule\":\"V99\",\"requiresSources\":false}",
        )
        .unwrap_or_default();
        assert_eq!(texts.exception_file.as_deref(), Some("the-register.yaml"));
        assert_eq!(texts.basis_override_rule.as_deref(), Some("V99"));
        assert_eq!(texts.requires_sources, Some(false));

        let empty: EnvelopeTexts = serde_json::from_str("{}").unwrap_or_default();
        assert_eq!(empty, EnvelopeTexts::default());
        assert_eq!(empty.exception_file, None);
        assert_eq!(empty.basis_override_rule, None);
        assert_eq!(empty.requires_sources, None);

        let json = serde_json::to_string(&texts).unwrap_or_default();
        assert!(
            json.contains("\"exceptionFile\":\"the-register.yaml\""),
            "{json}"
        );
        assert!(json.contains("\"basisOverrideRule\":\"V99\""), "{json}");
        assert!(json.contains("\"requiresSources\":false"), "{json}");
    }

    // -- check_claim_envelope: the six checks --------------------------------

    #[test]
    fn envelope_clean_record() {
        let issues = check_claim_envelope("person", Some("p-1"), &base_input(), None, None);
        assert!(issues.is_empty(), "{issues:?}");
        assert_eq!(ClaimEnvelopeInput::default().confidence, Confidence::B);
        assert_eq!(
            ClaimEnvelopeInput::default().verification,
            Verification::Unflagged
        );
    }

    #[test]
    fn envelope_grade_cd_attribution() {
        let mut input = base_input();
        input.confidence = Confidence::C;
        let issues = check_claim_envelope("person", Some("p-1"), &input, None, None);
        assert_eq!(issues.len(), 1);
        let first = issues.first().cloned().unwrap_or_default();
        assert_eq!(first.rule, RULE_ATTRIBUTION);
        assert_eq!(first.path, Vec::<String>::new());
        assert_eq!(
            first.message,
            "grade C/D claims must name who is making the claim (attributed_to, non-blank)"
        );

        input.attributed_to = Some("   ");
        assert_eq!(
            check_claim_envelope("person", Some("p-1"), &input, None, None).len(),
            1
        );
        input.attributed_to = Some("An observer");
        assert!(check_claim_envelope("person", Some("p-1"), &input, None, None).is_empty());
    }

    #[test]
    fn envelope_inferred_needs_reasoning_and_falsifier() {
        let mut input = base_input();
        input.confidence = Confidence::C;
        input.verification = Verification::NeedsPrimarySource;
        input.attributed_to = Some("An observer");

        let issues = check_claim_envelope("person", Some("p-1"), &input, None, None);
        assert_eq!(issues.len(), 1);
        let first = issues.first().cloned().unwrap_or_default();
        assert_eq!(first.rule, RULE_INFERRED);
        assert_eq!(first.path, Vec::<String>::new());
        assert_eq!(
            first.message,
            "an inferred claim must state its reasoning and what would falsify it (non-blank)"
        );

        input.reasoning = Some("Reasoned from the structure.");
        assert_eq!(
            check_claim_envelope("person", Some("p-1"), &input, None, None).len(),
            1
        );
        input.falsifiable_by = Some("A later record reversing it.");
        assert!(check_claim_envelope("person", Some("p-1"), &input, None, None).is_empty());

        // An authored basis wins for this check: authored documented is not
        // inferred, so no V18 (the override check is a separate matter).
        let mut authored = base_input();
        authored.confidence = Confidence::C;
        authored.verification = Verification::NeedsPrimarySource;
        authored.attributed_to = Some("An observer");
        authored.basis = Some(Basis::Documented);
        authored.has_review = true;
        authored.reasoning = Some("Reasoned from the structure.");
        authored.falsifiable_by = Some("A later record reversing it.");
        authored.basis_override_reason = Some("The primary decree is the claim itself.");
        assert!(check_claim_envelope("person", Some("p-1"), &authored, None, None).is_empty());
    }

    #[test]
    fn envelope_unsubstantiated_attribution() {
        // Grade D: check 1 (C/D attribution) and check 3 (unsubstantiated)
        // both fire, in that order.
        let mut input = base_input();
        input.confidence = Confidence::D;
        let issues = check_claim_envelope("person", Some("p-1"), &input, None, None);
        assert_eq!(issues.len(), 2);
        let rules: Vec<&str> = issues.iter().map(|i| i.rule.as_str()).collect();
        assert_eq!(rules, vec![RULE_ATTRIBUTION, RULE_ATTRIBUTION]);
        assert_eq!(
            issues.get(1).map(|i| i.message.as_str()),
            Some("an unsubstantiated claim must name where the claim circulates (non-blank)")
        );
        input.attributed_to = Some("A widely circulated claim");
        assert!(check_claim_envelope("person", Some("p-1"), &input, None, None).is_empty());

        // An authored unsubstantiated basis on grade B fires only check 3.
        let mut authored = base_input();
        authored.basis = Some(Basis::Unsubstantiated);
        let issues = check_claim_envelope("person", Some("p-1"), &authored, None, None);
        assert_eq!(issues.len(), 1);
        assert_eq!(
            issues.first().map(|i| i.message.as_str()),
            Some("an unsubstantiated claim must name where the claim circulates (non-blank)")
        );
    }

    #[test]
    fn envelope_missing_source() {
        let mut input = base_input();
        input.sources_len = 0;
        let issues = check_claim_envelope("person", Some("p-1"), &input, None, None);
        assert_eq!(issues.len(), 1);
        let first = issues.first().cloned().unwrap_or_default();
        assert_eq!(first.rule, RULE_SOURCES);
        assert_eq!(first.path, Vec::<String>::new());
        assert_eq!(
            first.message,
            "rule 2: every claim record must cite at least one source, or be listed in the exception register with an owner and a deadline"
        );

        // The deployment file name reaches the message.
        let texts = texts_with("data/source-exceptions.yaml");
        let issues = check_claim_envelope("person", Some("p-1"), &input, None, Some(&texts));
        assert_eq!(
            issues.first().map(|i| i.message.as_str()),
            Some("rule 2: every claim record must cite at least one source, or be listed in data/source-exceptions.yaml with an owner and a deadline")
        );

        // A live exception silences it; the texts override wins both ways.
        let converted = empty_exceptions_with_empty_source("person:p-1");
        assert!(
            check_claim_envelope("person", Some("p-1"), &input, Some(&converted), None).is_empty()
        );
        let skip = EnvelopeTexts {
            exception_file: None,
            basis_override_rule: None,
            requires_sources: Some(false),
        };
        assert!(check_claim_envelope("person", Some("p-1"), &input, None, Some(&skip)).is_empty());
        let force = EnvelopeTexts {
            exception_file: None,
            basis_override_rule: None,
            requires_sources: Some(true),
        };
        let issues = check_claim_envelope("widget", Some("w-1"), &input, None, Some(&force));
        assert_eq!(issues.len(), 1);
        assert_eq!(issues.first().map(|i| i.rule.as_str()), Some(RULE_SOURCES));
    }

    #[test]
    fn envelope_basis_override() {
        let mut input = base_input();
        input.basis = Some(Basis::Documented);
        let issues = check_claim_envelope("position", Some("pos-1"), &input, None, None);
        // Grade B implies reported; the gaps are review, reasoning, reason.
        assert_eq!(issues.len(), 3);
        for found in &issues {
            assert_eq!(found.rule, RULE_BASIS_OVERRIDE);
            assert_eq!(found.path, vec!["basis".to_string()]);
            assert!(
                found
                    .message
                    .starts_with("authored basis \"documented\" over grade-implied \"reported\": "),
                "{}",
                found.message
            );
        }
        assert_eq!(
            issues.first().map(|i| i.message.as_str()),
            Some("authored basis \"documented\" over grade-implied \"reported\": a basis override requires a review object with a date and method")
        );

        // The deployment rule tag joins the message but the rule stays V27.
        let texts = EnvelopeTexts {
            exception_file: None,
            basis_override_rule: Some("V99".to_string()),
            requires_sources: None,
        };
        let issues = check_claim_envelope("position", Some("pos-1"), &input, None, Some(&texts));
        assert!(issues.iter().all(|i| i
            .message
            .contains("over grade-implied \"reported\" (V99): ")));

        // A registered override silences every gap; a wrong pair does not.
        let registered = exceptions_with_override("position:pos-1:reported>documented");
        assert!(
            check_claim_envelope("position", Some("pos-1"), &input, Some(&registered), None)
                .is_empty()
        );
        let wrong_pair = exceptions_with_override("position:pos-1:inferred>documented");
        assert_eq!(
            check_claim_envelope("position", Some("pos-1"), &input, Some(&wrong_pair), None).len(),
            3
        );

        // Equal or weaker authored bases are not overrides.
        input.basis = Some(Basis::Reported);
        assert!(check_claim_envelope("position", Some("pos-1"), &input, None, None).is_empty());
        input.basis = Some(Basis::Unsubstantiated);
        input.attributed_to = Some("A rumour");
        assert!(check_claim_envelope("position", Some("pos-1"), &input, None, None).is_empty());
        input.confidence = Confidence::A;
        input.basis = Some(Basis::Reported);
        assert!(check_claim_envelope("position", Some("pos-1"), &input, None, None).is_empty());
    }

    #[test]
    fn envelope_basis_override_inferred_target() {
        // The kinds.ts case: grade C + needs-primary-source implies inferred;
        // an authored documented basis with everything but the falsifier
        // owed gives exactly one V27 finding.
        let mut input = base_input();
        input.confidence = Confidence::C;
        input.verification = Verification::NeedsPrimarySource;
        input.attributed_to = Some("An observer");
        input.basis = Some(Basis::Documented);
        input.reasoning = Some("Reasoned from the decree structure.");
        input.basis_override_reason =
            Some("The primary decree is the claim; the grade reflects the missing literature.");
        input.has_review = true;

        let issues = check_claim_envelope("position", Some("pos-5"), &input, None, None);
        assert_eq!(issues.len(), 1);
        let first = issues.first().cloned().unwrap_or_default();
        assert_eq!(first.rule, RULE_BASIS_OVERRIDE);
        assert!(
            first.message.contains("falsifiable_by"),
            "{}",
            first.message
        );
        assert_eq!(
            first.message,
            "authored basis \"documented\" over grade-implied \"inferred\": a basis override on an inference requires a non-blank falsifiable_by"
        );

        input.falsifiable_by = Some("A later decree reversing the structure.");
        assert!(check_claim_envelope("position", Some("pos-5"), &input, None, None).is_empty());
    }

    #[test]
    fn envelope_source_relation() {
        // Compatible: grade A (documented) with a direct record.
        let mut input = base_input();
        input.confidence = Confidence::A;
        input.source_relation = Some(SourceRelation::DirectRecord);
        input.independence = Some(1);
        assert!(check_claim_envelope("position", Some("pos-20"), &input, None, None).is_empty());

        // Incompatible relation names the effective basis.
        input.source_relation = Some(SourceRelation::SingleReport);
        let issues = check_claim_envelope("position", Some("pos-21"), &input, None, None);
        assert_eq!(issues.len(), 1);
        let first = issues.first().cloned().unwrap_or_default();
        assert_eq!(first.rule, RULE_SOURCE_RELATION);
        assert_eq!(first.path, vec!["source_relation".to_string()]);
        assert_eq!(
            first.message,
            "source_relation \"single-report\" is incompatible with basis \"documented\" (V26)"
        );

        // A relation without an independence count.
        input.source_relation = Some(SourceRelation::DirectRecord);
        input.independence = None;
        let issues = check_claim_envelope("position", Some("pos-22"), &input, None, None);
        assert_eq!(issues.len(), 1);
        let first = issues.first().cloned().unwrap_or_default();
        assert_eq!(first.path, vec!["independence".to_string()]);
        assert_eq!(
            first.message,
            "source_relation requires independence: how many independent origins carry this claim? (V26)"
        );

        // Both faults: incompatible first, then the missing count.
        input.source_relation = Some(SourceRelation::CirculatingClaim);
        let issues = check_claim_envelope("position", Some("pos-22"), &input, None, None);
        assert_eq!(issues.len(), 2);
        assert_eq!(
            issues.first().map(|i| i.path.as_slice()),
            Some(["source_relation".to_string()].as_slice())
        );

        // More origins than cited sources.
        let mut over = base_input();
        over.source_relation = Some(SourceRelation::CorroboratedReport);
        over.independence = Some(3);
        over.sources_len = 2;
        let issues = check_claim_envelope("position", Some("pos-23"), &over, None, None);
        assert_eq!(issues.len(), 1);
        assert_eq!(
            issues.first().map(|i| i.message.as_str()),
            Some("independence 3 exceeds the 2 cited source(s) (V26)")
        );
        over.independence = Some(2);
        assert!(check_claim_envelope("position", Some("pos-23"), &over, None, None).is_empty());
    }

    #[test]
    fn envelope_source_relation_beside_registered_override() {
        // The kinds.ts case: V26 fires beside a registered override; the
        // override itself is silenced.
        let mut input = base_input();
        input.basis = Some(Basis::Documented);
        input.source_relation = Some(SourceRelation::DirectReport);
        input.independence = Some(1);
        let registered = exceptions_with_override("position:pos-24:reported>documented");
        let issues =
            check_claim_envelope("position", Some("pos-24"), &input, Some(&registered), None);
        assert_eq!(issues.len(), 1);
        assert_eq!(
            issues.first().map(|i| i.rule.as_str()),
            Some(RULE_SOURCE_RELATION)
        );
        assert_eq!(
            issues.first().map(|i| i.message.as_str()),
            Some(
                "source_relation \"direct-report\" is incompatible with basis \"documented\" (V26)"
            )
        );
    }

    #[test]
    fn envelope_check_order() {
        // Checks fire in TS order: attribution, inferred, sources, V26 leftovers.
        let mut input = base_input();
        input.confidence = Confidence::C;
        input.verification = Verification::NeedsPrimarySource;
        input.sources_len = 0;
        input.source_relation = Some(SourceRelation::DirectRecord);
        let issues = check_claim_envelope("person", Some("p-9"), &input, None, None);
        let rules: Vec<&str> = issues.iter().map(|i| i.rule.as_str()).collect();
        assert_eq!(
            rules,
            vec![
                RULE_ATTRIBUTION,
                RULE_INFERRED,
                RULE_SOURCES,
                RULE_SOURCE_RELATION,
                RULE_SOURCE_RELATION,
            ]
        );

        // And the override gaps precede the V26 findings.
        let mut input = base_input();
        input.basis = Some(Basis::Documented);
        input.source_relation = Some(SourceRelation::SingleReport);
        let issues = check_claim_envelope("position", Some("pos-9"), &input, None, None);
        let rules: Vec<&str> = issues.iter().map(|i| i.rule.as_str()).collect();
        assert_eq!(
            rules,
            vec![
                RULE_BASIS_OVERRIDE,
                RULE_BASIS_OVERRIDE,
                RULE_BASIS_OVERRIDE,
                RULE_SOURCE_RELATION,
                RULE_SOURCE_RELATION,
            ]
        );
    }

    // -- proptest --------------------------------------------------------------

    proptest! {
        /// The allowed sets partition the six relations: each relation is
        /// allowed by exactly one basis, and `relation_allowed` agrees with
        /// `allowed_relations`.
        #[test]
        fn prop_relation_partitions(
            basis in basis_strategy(),
            relation in relation_strategy(),
        ) {
            prop_assert_eq!(
                relation_allowed(basis, relation),
                allowed_relations(basis).contains(&relation)
            );
            let mut allowing = 0_usize;
            for candidate in ALL_BASES {
                if relation_allowed(candidate, relation) {
                    allowing += 1;
                }
            }
            prop_assert_eq!(allowing, 1);
        }

        #[test]
        fn prop_allowed_relations_are_prefix_of_partition(
            a in basis_strategy(),
            b in basis_strategy(),
        ) {
            if a != b {
                // Disjointness: no relation is allowed by two bases.
                for relation in ALL_RELATIONS {
                    prop_assert!(!(relation_allowed(a, relation) && relation_allowed(b, relation)));
                }
            }
            for relation in allowed_relations(a) {
                prop_assert!(relation_allowed(a, *relation));
            }
        }

        /// `non_blank` is the UTF-16 length of the JS-trimmed text.
        #[test]
        fn prop_non_blank_utf16(
            text in "[ a\\t\\n\\u{feff}\\u{a0}xX0\\u{1f600}]{0,12}",
            min in 0_usize..6,
        ) {
            let trimmed = text.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
            let expected = trimmed.encode_utf16().count() >= min;
            prop_assert_eq!(non_blank(Some(&text), min), expected);
            prop_assert!(!non_blank(None, min));
        }

        /// A slug built from the allowed alphabet is a slug; an uppercase
        /// first letter or a leading hyphen never is.
        #[test]
        fn prop_slug_alphabet(
            first in "[a-z0-9]",
            rest in "[a-z0-9-]{0,8}",
            bad_first in "[A-Z_-]",
        ) {
            let good = format!("{first}{rest}");
            prop_assert!(is_slug(&good));
            let bad = format!("{bad_first}{rest}");
            prop_assert!(!is_slug(&bad));
        }

        /// is_required_source_kind agrees with the constant list for any text.
        #[test]
        fn prop_required_kind_membership(text in "[a-z-]{0,12}") {
            prop_assert_eq!(
                is_required_source_kind(&text),
                REQUIRED_SOURCE_KINDS.contains(&text.as_str())
            );
        }

        /// Cited sources, or an explicit false, always answer V12.
        #[test]
        fn prop_missing_source_short_circuits(
            kind_idx in 0_usize..16,
            id in "[a-z0-9-]{1,8}",
            sources_len in 1_usize..5,
        ) {
            let kinds = [
                "person", "position", "vacancy", "widget", "question", "source",
            ];
            let kind = kinds.get(kind_idx % kinds.len()).copied().unwrap_or("person");
            prop_assert!(!missing_source_citation(kind, Some(&id), sources_len, None, None));
            prop_assert!(!missing_source_citation(kind, Some(&id), 0, None, Some(false)));
        }

        /// A clean grade-B record with a source and no authored basis never
        /// fails the envelope, whatever its free-text fields hold.
        #[test]
        fn prop_clean_grade_b(
            attributed in proptest::option::of("[a-z ]{0,6}"),
            reasoning in proptest::option::of("[a-z ]{0,6}"),
            sources_len in 1_usize..6,
        ) {
            let input = ClaimEnvelopeInput {
                confidence: Confidence::B,
                verification: Verification::Unflagged,
                basis: None,
                attributed_to: attributed.as_deref(),
                reasoning: reasoning.as_deref(),
                falsifiable_by: None,
                basis_override_reason: None,
                has_review: false,
                sources_len,
                source_relation: None,
                independence: None,
            };
            prop_assert!(check_claim_envelope("person", Some("p-1"), &input, None, None).is_empty());
        }

        /// Grade C with blank attribution always leads with the V20 finding.
        #[test]
        fn prop_grade_c_leads_with_attribution(
            attributed in proptest::option::of("[ \\t]{0,4}"),
        ) {
            let mut input = base_input();
            input.confidence = Confidence::C;
            input.attributed_to = attributed.as_deref();
            let issues = check_claim_envelope("person", Some("p-1"), &input, None, None);
            prop_assert_eq!(issues.len(), 1);
            prop_assert_eq!(issues.first().map(|i| i.rule.as_str()), Some(RULE_ATTRIBUTION));
        }
    }
}
