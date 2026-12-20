//! kernel/rules: findings and the kernel validators that produce them.
//!
//! A data problem is a finding, never a thrown error: a rule id, a severity,
//! the record and one sentence. The build fails on any finding of severity
//! error.
//!
//! Pure single-record predicates ([`verified_grounded`], [`check_v12_record`],
//! [`check_v25_record`], [`check_v27_record`], [`check_v33_record`]) live
//! alongside the batch JSON runners ([`run_v12`], [`run_v25`], [`run_v27`],
//! [`run_v33`], [`run_kernel_rules`]) so Kani harnesses can verify the core
//! rules directly while batch callers match `src/kernel/rules.ts`
//! byte-for-byte in message, severity, record ref, and emission order.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::core::basis::{derive_basis, is_basis_upgrade, Basis, Confidence, Verification};
use crate::core::envelope::{
    basis_override_gaps, basis_override_pair, missing_source_citation, BasisOverrideInput,
};
use crate::exceptions::{ConvertedExceptions, RecordRef};

/// Finding severity. Serialises lowercase: `"error"`, `"warning"`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Severity {
    Error,
    Warning,
}

impl Severity {
    /// The serde / TS spelling of the severity.
    pub const fn as_str(self) -> &'static str {
        match self {
            Severity::Error => "error",
            Severity::Warning => "warning",
        }
    }
}

/// One finding from one rule about one record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Finding {
    pub rule: String,
    pub severity: Severity,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub record: Option<RecordRef>,
    pub message: String,
}

/// Metadata for a registered kernel rule, matching `Rule` in `src/kernel/rules.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct KernelRuleMeta {
    pub id: &'static str,
    pub title: &'static str,
    pub layer: &'static str,
    pub severity: Severity,
    pub needs: &'static str,
}

/// Register order of the four kernel rules (`V12`, `V25`, `V27`, `V33`).
pub const KERNEL_RULE_IDS: [&str; 4] = ["V12", "V25", "V27", "V33"];

/// The kernel rules in register order, with exact TS metadata.
pub const KERNEL_RULES: [KernelRuleMeta; 4] = [
    KernelRuleMeta {
        id: "V12",
        title: "Every claim record cites at least one source, or is a live exception",
        layer: "kernel",
        severity: Severity::Error,
        needs: "parsed",
    },
    KernelRuleMeta {
        id: "V25",
        title: "A grade-A claim record cites a tier-1 or tier-2 source, or is a live exception",
        layer: "kernel",
        severity: Severity::Error,
        needs: "parsed",
    },
    KernelRuleMeta {
        id: "V27",
        title: "A basis override carries a review, reasoning, a falsifier where owed, a source and a reason",
        layer: "kernel",
        severity: Severity::Error,
        needs: "parsed",
    },
    KernelRuleMeta {
        id: "V33",
        title: "A record marked verified carries a desk-stamped source-check review record (role label, not authenticated identity)",
        layer: "kernel",
        severity: Severity::Error,
        needs: "parsed",
    },
];

const V12_MESSAGE: &str = "every claim record must cite at least one source, or be listed in the exception register with an owner and a deadline";
const V26_WARNING_MESSAGE: &str = "grade A with a reported kind and no tier-1/2 source (V26): the exception is live, but the claim reads stronger than its evidence";
const V33_MESSAGE: &str = "verification \"verified\" needs a review with actor human and method source-check (V33); an agent pass or an unrecorded check cannot make a record verified";
const V33_SKIPPED_KINDS: [&str; 3] = ["source", "verification", "group-layer"];

// ---------------------------------------------------------------------------
// Pure core predicates & single-record checks (Aeneas / Kani friendly)
// ---------------------------------------------------------------------------

/// True when a record does not claim to be verified, or when its verification
/// is grounded in a review made by a human as a source check. An agent pass
/// and an unrecorded check both leave a verified record ungrounded.
///
/// Mirrors `verifiedGrounded` in `src/kernel/rules.ts` lines 287-293 exactly.
pub fn verified_grounded(
    verification: Option<&str>,
    review_actor: Option<&str>,
    review_method: Option<&str>,
) -> bool {
    match verification {
        Some("verified") => {
            matches!(
                (review_actor, review_method),
                (Some("human"), Some("source-check"))
            )
        }
        _ => true,
    }
}

/// Pure V12 predicate: true when a record must cite at least one source, has
/// zero sources, and is not excused by a live `no-source` exception.
pub fn v12_missing_source(
    kind: &str,
    id: &str,
    sources_len: usize,
    exceptions: &ConvertedExceptions,
    source_required_kinds: Option<&BTreeSet<String>>,
) -> bool {
    let requires_sources = source_required_kinds.map(|set| set.contains(kind));
    missing_source_citation(
        kind,
        Some(id),
        sources_len,
        Some(exceptions),
        requires_sources,
    )
}

/// Pure single-record V12 check.
pub fn check_v12_record(
    kind: &str,
    id: &str,
    sources_len: usize,
    exceptions: &ConvertedExceptions,
    source_required_kinds: Option<&BTreeSet<String>>,
) -> Option<Finding> {
    if v12_missing_source(kind, id, sources_len, exceptions, source_required_kinds) {
        Some(Finding {
            rule: "V12".to_string(),
            severity: Severity::Error,
            record: Some(RecordRef {
                kind: kind.to_string(),
                id: id.to_string(),
            }),
            message: V12_MESSAGE.to_string(),
        })
    } else {
        None
    }
}

/// Pure V25 tier predicate: true when at least one cited source has tier 1 or 2.
pub fn v25_has_primary_source(cited_tiers: &[i64]) -> bool {
    cited_tiers.iter().any(|&tier| tier <= 2)
}

fn v25_format_tiers_from_strings(unique_sorted_tiers: &BTreeSet<String>) -> String {
    if unique_sorted_tiers.is_empty() {
        "no resolvable source tier".to_string()
    } else {
        let mut out = String::from("tier ");
        for (idx, tier) in unique_sorted_tiers.iter().enumerate() {
            if idx > 0 {
                out.push('/');
            }
            out.push_str(tier);
        }
        out
    }
}

/// Pure single-record V25 check over resolved integer source tiers.
pub fn check_v25_record(
    kind: &str,
    id: &str,
    confidence: Option<Confidence>,
    verification: Option<Verification>,
    authored_basis: Option<Basis>,
    cited_tiers: &[i64],
    exceptions: &ConvertedExceptions,
) -> Option<Finding> {
    if kind == "source" || confidence != Some(Confidence::A) {
        return None;
    }
    if v25_has_primary_source(cited_tiers) {
        return None;
    }
    let key = format!("{kind}:{id}");
    if exceptions.grade_a_primary.contains(&key) {
        let effective = derive_basis(
            Confidence::A,
            verification.unwrap_or(Verification::Unflagged),
            authored_basis,
        );
        if effective == Basis::Reported {
            return Some(Finding {
                rule: "V25".to_string(),
                severity: Severity::Warning,
                record: Some(RecordRef {
                    kind: kind.to_string(),
                    id: id.to_string(),
                }),
                message: V26_WARNING_MESSAGE.to_string(),
            });
        }
        return None;
    }

    let mut unique_tiers = BTreeSet::new();
    for &tier in cited_tiers {
        unique_tiers.insert(tier.to_string());
    }
    let shown = v25_format_tiers_from_strings(&unique_tiers);
    Some(Finding {
        rule: "V25".to_string(),
        severity: Severity::Error,
        record: Some(RecordRef {
            kind: kind.to_string(),
            id: id.to_string(),
        }),
        message: format!(
            "grade A must cite at least one tier-1 or tier-2 source (V25); it cites {shown} and is not listed in the exception register"
        ),
    })
}

/// Pure single-record V27 check.
pub fn check_v27_record(
    kind: &str,
    id: &str,
    confidence: Option<Confidence>,
    verification: Option<Verification>,
    input: &BasisOverrideInput<'_>,
    claim_kinds: &BTreeSet<String>,
    exceptions: &ConvertedExceptions,
) -> Vec<Finding> {
    if !claim_kinds.contains(kind) {
        return Vec::new();
    }
    let (Some(conf), Some(authored)) = (confidence, input.basis) else {
        return Vec::new();
    };
    let derived = derive_basis(conf, verification.unwrap_or(Verification::Unflagged), None);
    if !is_basis_upgrade(authored, derived) {
        return Vec::new();
    }
    let key = format!("{kind}:{id}:{}>{}", derived.as_str(), authored.as_str());
    if exceptions.basis_overrides.contains(&key) {
        return Vec::new();
    }

    let pair = basis_override_pair(authored.as_str(), derived);
    basis_override_gaps(input, derived, None)
        .into_iter()
        .map(|missing| Finding {
            rule: "V27".to_string(),
            severity: Severity::Error,
            record: Some(RecordRef {
                kind: kind.to_string(),
                id: id.to_string(),
            }),
            message: format!("{pair}: {missing}"),
        })
        .collect()
}

/// True when V33 applies to `kind` (`"source"`, `"verification"`, and
/// `"group-layer"` are skipped).
pub fn v33_checks_kind(kind: &str) -> bool {
    !V33_SKIPPED_KINDS.contains(&kind)
}

/// Pure single-record V33 check.
pub fn check_v33_record(
    kind: &str,
    id: &str,
    verification: Option<&str>,
    review_actor: Option<&str>,
    review_method: Option<&str>,
    verified_exceptions: Option<&BTreeSet<String>>,
) -> Option<Finding> {
    if !v33_checks_kind(kind) {
        return None;
    }
    if let Some(exceptions) = verified_exceptions {
        let key = format!("{kind}:{id}");
        if exceptions.contains(id) || exceptions.contains(&key) {
            return None;
        }
    }
    if verified_grounded(verification, review_actor, review_method) {
        return None;
    }
    Some(Finding {
        rule: "V33".to_string(),
        severity: Severity::Error,
        record: Some(RecordRef {
            kind: kind.to_string(),
            id: id.to_string(),
        }),
        message: V33_MESSAGE.to_string(),
    })
}

// ---------------------------------------------------------------------------
// Batch JSON runners (matching src/kernel/rules.ts)
// ---------------------------------------------------------------------------

/// Input context for running kernel validation rules over parsed JSON records.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RuleContextInput {
    pub records: Map<String, Value>,
    pub exceptions: ConvertedExceptions,
    #[serde(alias = "claim_kinds")]
    pub claim_kinds: BTreeSet<String>,
    #[serde(alias = "source_required_kinds")]
    pub source_required_kinds: Option<BTreeSet<String>>,
    #[serde(alias = "verified_exceptions")]
    pub verified_exceptions: Option<BTreeSet<String>>,
}

fn id_of(record: &Value) -> &str {
    record
        .as_object()
        .and_then(|obj| obj.get("id"))
        .and_then(Value::as_str)
        .unwrap_or("")
}

fn rows_of<'a>(records: &'a Map<String, Value>, kind: &str) -> &'a [Value] {
    records
        .get(kind)
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

fn sources_len_of(record: &Value) -> usize {
    record
        .as_object()
        .and_then(|obj| obj.get("sources"))
        .and_then(Value::as_array)
        .map_or(0, Vec::len)
}

fn has_review_truthy(record: &Value) -> bool {
    match record.as_object().and_then(|obj| obj.get("review")) {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|x| x != 0.0 && !x.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(_)) | Some(Value::Object(_)) => true,
    }
}

fn str_field<'a>(record: &'a Value, field: &str) -> Option<&'a str> {
    record
        .as_object()
        .and_then(|obj| obj.get(field))
        .and_then(Value::as_str)
}

fn parse_confidence(s: &str) -> Option<Confidence> {
    match s {
        "A" => Some(Confidence::A),
        "B" => Some(Confidence::B),
        "C" => Some(Confidence::C),
        "D" => Some(Confidence::D),
        _ => None,
    }
}

fn parse_basis(s: &str) -> Option<Basis> {
    match s {
        "unsubstantiated" => Some(Basis::Unsubstantiated),
        "inferred" => Some(Basis::Inferred),
        "reported" => Some(Basis::Reported),
        "documented" => Some(Basis::Documented),
        _ => None,
    }
}

fn parse_verification(s: &str) -> Option<Verification> {
    match s {
        "unflagged" => Some(Verification::Unflagged),
        "verified" => Some(Verification::Verified),
        "needs-primary-source" => Some(Verification::NeedsPrimarySource),
        "disputed" => Some(Verification::Disputed),
        _ => None,
    }
}

#[derive(Debug, Clone, Copy)]
enum JsonTier {
    Int(i64),
    Float(f64),
}

impl JsonTier {
    fn from_number(n: &serde_json::Number) -> Option<Self> {
        if let Some(i) = n.as_i64() {
            return Some(Self::Int(i));
        }
        if let Some(f) = n.as_f64().filter(|f| f.is_finite()) {
            if f.fract() == 0.0 && f >= (i64::MIN as f64) && f < 9_223_372_036_854_775_808.0 {
                return Some(Self::Int(f as i64));
            }
            return Some(Self::Float(f));
        }
        None
    }

    fn is_primary(self) -> bool {
        match self {
            Self::Int(i) => i <= 2,
            Self::Float(f) => f <= 2.0,
        }
    }

    fn format_js(self) -> String {
        match self {
            Self::Int(i) => i.to_string(),
            Self::Float(f) => {
                let mut buf = ryu_js::Buffer::new();
                buf.format(f).to_string()
            }
        }
    }
}

fn tier_by_id(ctx: &RuleContextInput) -> BTreeMap<&str, JsonTier> {
    let mut tiers = BTreeMap::new();
    for source in rows_of(&ctx.records, "source") {
        let Some(obj) = source.as_object() else {
            continue;
        };
        let Some(id) = obj.get("id").and_then(Value::as_str) else {
            continue;
        };
        let Some(tier_num) = obj.get("tier").and_then(Value::as_number) else {
            continue;
        };
        if let Some(tier) = JsonTier::from_number(tier_num) {
            tiers.insert(id, tier);
        }
    }
    tiers
}

/// V12: every claim record cites at least one source, or is listed in the
/// exception register.
pub fn run_v12(ctx: &RuleContextInput) -> Vec<Finding> {
    let mut findings = Vec::new();
    for (kind, value) in &ctx.records {
        let Some(rows) = value.as_array() else {
            continue;
        };
        for record in rows {
            let id = id_of(record);
            let sources_len = sources_len_of(record);
            if let Some(finding) = check_v12_record(
                kind,
                id,
                sources_len,
                &ctx.exceptions,
                ctx.source_required_kinds.as_ref(),
            ) {
                findings.push(finding);
            }
        }
    }
    findings
}

/// V25: a grade-A claim record cites a tier-1 or tier-2 source, or is a live
/// exception (emitting a V26 warning if an excepted grade-A record carries
/// `"reported"` basis).
pub fn run_v25(ctx: &RuleContextInput) -> Vec<Finding> {
    let mut findings = Vec::new();
    let tiers = tier_by_id(ctx);

    for (kind, value) in &ctx.records {
        if kind == "source" {
            continue;
        }
        let Some(rows) = value.as_array() else {
            continue;
        };
        for record in rows {
            if str_field(record, "confidence") != Some("A") {
                continue;
            }
            let id = id_of(record);
            let cited = record
                .as_object()
                .and_then(|obj| obj.get("sources"))
                .and_then(Value::as_array)
                .map(Vec::as_slice)
                .unwrap_or(&[]);

            let mut cited_tiers: Vec<JsonTier> = Vec::new();
            for source_id in cited {
                if let Some(sid) = source_id.as_str() {
                    if let Some(&tier) = tiers.get(sid) {
                        cited_tiers.push(tier);
                    }
                }
            }

            if cited_tiers.iter().all(|t| matches!(t, JsonTier::Int(_))) {
                let int_tiers: Vec<i64> = cited_tiers
                    .iter()
                    .filter_map(|t| match t {
                        JsonTier::Int(i) => Some(*i),
                        JsonTier::Float(_) => None,
                    })
                    .collect();
                let verification = str_field(record, "verification").and_then(parse_verification);
                let authored = str_field(record, "basis").and_then(parse_basis);
                if let Some(finding) = check_v25_record(
                    kind,
                    id,
                    Some(Confidence::A),
                    verification,
                    authored,
                    &int_tiers,
                    &ctx.exceptions,
                ) {
                    findings.push(finding);
                }
                continue;
            }

            if cited_tiers.iter().any(|t| t.is_primary()) {
                continue;
            }
            let key = format!("{kind}:{id}");
            if ctx.exceptions.grade_a_primary.contains(&key) {
                let verification = str_field(record, "verification")
                    .and_then(parse_verification)
                    .unwrap_or(Verification::Unflagged);
                let authored = str_field(record, "basis").and_then(parse_basis);
                if derive_basis(Confidence::A, verification, authored) == Basis::Reported {
                    findings.push(Finding {
                        rule: "V25".to_string(),
                        severity: Severity::Warning,
                        record: Some(RecordRef {
                            kind: kind.clone(),
                            id: id.to_string(),
                        }),
                        message: V26_WARNING_MESSAGE.to_string(),
                    });
                }
                continue;
            }

            let mut unique_tiers = BTreeSet::new();
            for tier in cited_tiers {
                unique_tiers.insert(tier.format_js());
            }
            let shown = v25_format_tiers_from_strings(&unique_tiers);
            findings.push(Finding {
                rule: "V25".to_string(),
                severity: Severity::Error,
                record: Some(RecordRef {
                    kind: kind.clone(),
                    id: id.to_string(),
                }),
                message: format!(
                    "grade A must cite at least one tier-1 or tier-2 source (V25); it cites {shown} and is not listed in the exception register"
                ),
            });
        }
    }
    findings
}

/// V27: an authored basis stronger than the grade implies carries a review,
/// reasoning, a falsifier where owed, a source, and a reason.
pub fn run_v27(ctx: &RuleContextInput) -> Vec<Finding> {
    let mut findings = Vec::new();
    for (kind, value) in &ctx.records {
        if !ctx.claim_kinds.contains(kind) {
            continue;
        }
        let Some(rows) = value.as_array() else {
            continue;
        };
        for record in rows {
            let id = id_of(record);
            let confidence = str_field(record, "confidence").and_then(parse_confidence);
            let verification = str_field(record, "verification").and_then(parse_verification);
            let basis = str_field(record, "basis").and_then(parse_basis);
            let input = BasisOverrideInput {
                basis,
                has_review: has_review_truthy(record),
                reasoning: str_field(record, "reasoning"),
                falsifiable_by: str_field(record, "falsifiable_by"),
                sources_len: sources_len_of(record),
                basis_override_reason: str_field(record, "basis_override_reason"),
            };
            findings.extend(check_v27_record(
                kind,
                id,
                confidence,
                verification,
                &input,
                &ctx.claim_kinds,
                &ctx.exceptions,
            ));
        }
    }
    findings
}

/// V33: a record marked `"verified"` carries a human source-check review.
pub fn run_v33(ctx: &RuleContextInput) -> Vec<Finding> {
    let mut findings = Vec::new();
    for (kind, value) in &ctx.records {
        if !v33_checks_kind(kind) {
            continue;
        }
        let Some(rows) = value.as_array() else {
            continue;
        };
        for record in rows {
            let id = id_of(record);
            let verification = str_field(record, "verification");
            let review_obj = record
                .as_object()
                .and_then(|obj| obj.get("review"))
                .and_then(Value::as_object);
            let review_actor = review_obj
                .and_then(|rev| rev.get("actor"))
                .and_then(Value::as_str);
            let review_method = review_obj
                .and_then(|rev| rev.get("method"))
                .and_then(Value::as_str);
            if let Some(finding) = check_v33_record(
                kind,
                id,
                verification,
                review_actor,
                review_method,
                ctx.verified_exceptions.as_ref(),
            ) {
                findings.push(finding);
            }
        }
    }
    findings
}

/// Run kernel rules `[V12, V25, V27, V33]` in register order, optionally
/// filtered to rule IDs present in `only`.
pub fn run_kernel_rules(ctx: &RuleContextInput, only: Option<&[String]>) -> Vec<Finding> {
    let should_run = |rule_id: &str| -> bool {
        match only {
            Some(filter) => filter.iter().any(|id| id == rule_id),
            None => true,
        }
    };

    let mut findings = Vec::new();
    if should_run("V12") {
        findings.extend(run_v12(ctx));
    }
    if should_run("V25") {
        findings.extend(run_v25(ctx));
    }
    if should_run("V27") {
        findings.extend(run_v27(ctx));
    }
    if should_run("V33") {
        findings.extend(run_v33(ctx));
    }
    findings
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::envelope::REQUIRED_SOURCE_KINDS;
    use crate::exceptions::{
        convert_register, end_of_day_ms, BasisOverrideEntry, ExceptionRegister,
        SourceExceptionEntry,
    };
    use proptest::prelude::*;
    use serde_json::json;

    const RURITANIA_CUTOFF: i64 = 1_780_272_000_000; // 2026-06-01T00:00:00Z

    fn ruritania_sources() -> Value {
        json!([
            { "id": "s-primary", "tier": 1 },
            { "id": "s-institutional", "tier": 2 },
            { "id": "s-journalism", "tier": 3 },
            { "id": "s-regional", "tier": 4 }
        ])
    }

    fn make_context(
        pairs: Vec<(&str, Value)>,
        register: Option<&ExceptionRegister>,
    ) -> RuleContextInput {
        let mut records = Map::new();
        for (kind, value) in pairs {
            records.insert(kind.to_string(), value);
        }
        let mut claim_kinds = BTreeSet::new();
        claim_kinds.insert("position".to_string());
        RuleContextInput {
            records,
            exceptions: convert_register(register, RURITANIA_CUTOFF),
            claim_kinds,
            source_required_kinds: None,
            verified_exceptions: None,
        }
    }

    fn source_reg(key: &str, rule: &str, expires: &str, reason: &str) -> ExceptionRegister {
        ExceptionRegister {
            source_exceptions: vec![(
                key.to_string(),
                SourceExceptionEntry {
                    rule: rule.to_string(),
                    expires: expires.to_string(),
                    reason: reason.to_string(),
                },
            )],
            basis_overrides: Vec::new(),
        }
    }

    // -- Register metadata & serde -----------------------------------------

    #[test]
    fn kernel_rules_register_metadata() {
        let ids: Vec<&str> = KERNEL_RULES.iter().map(|r| r.id).collect();
        assert_eq!(ids, vec!["V12", "V25", "V27", "V33"]);
        assert_eq!(KERNEL_RULE_IDS, ["V12", "V25", "V27", "V33"]);
        assert!(KERNEL_RULES
            .iter()
            .all(|r| r.layer == "kernel" && r.severity == Severity::Error && r.needs == "parsed"));
        assert_eq!(
            KERNEL_RULES[3].title,
            "A record marked verified carries a desk-stamped source-check review record (role label, not authenticated identity)"
        );
    }

    #[test]
    fn severity_and_finding_serde_parity() {
        assert_eq!(Severity::Error.as_str(), "error");
        assert_eq!(Severity::Warning.as_str(), "warning");
        assert_eq!(
            serde_json::to_string(&Severity::Error).unwrap(),
            "\"error\""
        );
        assert_eq!(
            serde_json::to_string(&Severity::Warning).unwrap(),
            "\"warning\""
        );

        let with_rec = Finding {
            rule: "V12".to_string(),
            severity: Severity::Error,
            record: Some(RecordRef {
                kind: "position".to_string(),
                id: "pos-1".to_string(),
            }),
            message: "msg".to_string(),
        };
        assert_eq!(
            serde_json::to_string(&with_rec).unwrap(),
            r#"{"rule":"V12","severity":"error","record":{"kind":"position","id":"pos-1"},"message":"msg"}"#
        );

        let without_rec = Finding {
            rule: "V15".to_string(),
            severity: Severity::Warning,
            record: None,
            message: "msg".to_string(),
        };
        let without_json = serde_json::to_string(&without_rec).unwrap();
        assert!(!without_json.contains("record"));
    }

    #[test]
    fn rule_context_input_deserializes_camel_and_snake_case() {
        let camel = json!({
            "records": { "position": [{ "id": "p-1", "sources": [] }] },
            "exceptions": {
                "emptySources": [],
                "basisOverrides": [],
                "gradeAPrimary": [],
                "expired": []
            },
            "claimKinds": ["position"],
            "sourceRequiredKinds": ["position"],
            "verifiedExceptions": ["p-1"]
        });
        let parsed_camel: RuleContextInput = serde_json::from_value(camel).unwrap();
        assert!(parsed_camel.claim_kinds.contains("position"));
        assert_eq!(
            parsed_camel
                .source_required_kinds
                .as_ref()
                .map(|s| s.contains("position")),
            Some(true)
        );
        assert_eq!(
            parsed_camel
                .verified_exceptions
                .as_ref()
                .map(|s| s.contains("p-1")),
            Some(true)
        );

        let snake = json!({
            "records": {},
            "claim_kinds": ["event"],
            "source_required_kinds": ["event"],
            "verified_exceptions": ["ev-1"]
        });
        let parsed_snake: RuleContextInput = serde_json::from_value(snake).unwrap();
        assert!(parsed_snake.claim_kinds.contains("event"));
        assert!(parsed_snake
            .source_required_kinds
            .unwrap()
            .contains("event"));
        assert!(parsed_snake.verified_exceptions.unwrap().contains("ev-1"));
    }

    // -- V12 (test/rules.ts + test/kernel-utils.ts) ------------------------

    #[test]
    fn v12_missing_citations_and_exceptions() {
        let clean = json!([{ "id": "pos-cited", "sources": ["s-primary"] }]);
        assert!(run_v12(&make_context(vec![("position", clean)], None)).is_empty());

        let missing = run_v12(&make_context(
            vec![("position", json!([{ "id": "pos-uncited", "sources": [] }]))],
            None,
        ));
        assert_eq!(missing.len(), 1);
        assert_eq!(missing[0].rule, "V12");
        assert_eq!(missing[0].severity, Severity::Error);
        assert_eq!(
            missing[0].record,
            Some(RecordRef {
                kind: "position".to_string(),
                id: "pos-uncited".to_string(),
            })
        );
        assert_eq!(
            missing[0].message,
            "every claim record must cite at least one source, or be listed in the exception register with an owner and a deadline"
        );

        // Kind outside default required list is not checked.
        assert!(run_v12(&make_context(
            vec![("question", json!([{ "id": "q-1" }]))],
            None,
        ))
        .is_empty());

        // Absent sources field counts as no source.
        assert_eq!(
            run_v12(&make_context(
                vec![("position", json!([{ "id": "pos-null" }]))],
                None,
            ))
            .len(),
            1
        );

        // Required kinds number 14 and include vacancy.
        assert_eq!(REQUIRED_SOURCE_KINDS.len(), 14);
        assert!(REQUIRED_SOURCE_KINDS.contains(&"vacancy"));
        let vacant = run_v12(&make_context(
            vec![("vacancy", json!([{ "id": "vac-1", "sources": [] }]))],
            None,
        ));
        assert_eq!(vacant.len(), 1);
        assert_eq!(
            vacant[0].record,
            Some(RecordRef {
                kind: "vacancy".to_string(),
                id: "vac-1".to_string(),
            })
        );

        let vac_reg = source_reg(
            "vacancy:vac-1",
            "no-source",
            "2026-12-01",
            "the gazette issue is on order",
        );
        assert!(run_v12(&make_context(
            vec![("vacancy", json!([{ "id": "vac-1", "sources": [] }]))],
            Some(&vac_reg),
        ))
        .is_empty());

        // Live exception silences its record; expired silences nothing.
        let live_reg = source_reg(
            "position:pos-excepted",
            "no-source",
            "2026-12-01",
            "source in progress",
        );
        assert!(run_v12(&make_context(
            vec![("position", json!([{ "id": "pos-excepted", "sources": [] }]))],
            Some(&live_reg),
        ))
        .is_empty());

        let expired_reg = source_reg(
            "position:pos-excepted",
            "no-source",
            "2026-01-01",
            "source in progress",
        );
        assert_eq!(
            run_v12(&make_context(
                vec![("position", json!([{ "id": "pos-excepted", "sources": [] }]))],
                Some(&expired_reg),
            ))
            .len(),
            1
        );
    }

    #[test]
    fn v12_custom_source_required_kinds() {
        let mut ctx_event = make_context(
            vec![("position", json!([{ "id": "pos-uncited", "sources": [] }]))],
            None,
        );
        ctx_event.source_required_kinds = Some(["event".to_string()].into_iter().collect());
        assert!(run_v12(&ctx_event).is_empty());

        let mut ctx_widget = make_context(
            vec![("widget", json!([{ "id": "wid-1", "sources": [] }]))],
            None,
        );
        ctx_widget.source_required_kinds = Some(["widget".to_string()].into_iter().collect());
        assert_eq!(run_v12(&ctx_widget).len(), 1);

        let mut ctx_widget_cited = make_context(
            vec![("widget", json!([{ "id": "wid-1", "sources": ["s-1"] }]))],
            None,
        );
        ctx_widget_cited.source_required_kinds = Some(["widget".to_string()].into_iter().collect());
        assert!(run_v12(&ctx_widget_cited).is_empty());

        let mut ctx_excepted = make_context(
            vec![("widget", json!([{ "id": "wid-1", "sources": [] }]))],
            None,
        );
        ctx_excepted.source_required_kinds = Some(["widget".to_string()].into_iter().collect());
        ctx_excepted
            .exceptions
            .empty_sources
            .insert("widget:wid-1".to_string());
        assert!(run_v12(&ctx_excepted).is_empty());

        // Empty custom required set checks nothing, even for default required kinds.
        let mut ctx_none_required = make_context(
            vec![("position", json!([{ "id": "pos-uncited", "sources": [] }]))],
            None,
        );
        ctx_none_required.source_required_kinds = Some(BTreeSet::new());
        assert!(run_v12(&ctx_none_required).is_empty());
    }

    // -- V25 (test/rules.ts) -----------------------------------------------

    #[test]
    fn v25_grade_a_primary_source_and_exceptions() {
        let only_tier3 = run_v25(&make_context(
            vec![
                ("source", ruritania_sources()),
                (
                    "position",
                    json!([{ "id": "pos-grade-a", "confidence": "A", "sources": ["s-journalism"] }]),
                ),
            ],
            None,
        ));
        assert_eq!(only_tier3.len(), 1);
        assert_eq!(only_tier3[0].rule, "V25");
        assert_eq!(only_tier3[0].severity, Severity::Error);
        assert_eq!(
            only_tier3[0].record,
            Some(RecordRef {
                kind: "position".to_string(),
                id: "pos-grade-a".to_string(),
            })
        );
        assert_eq!(
            only_tier3[0].message,
            "grade A must cite at least one tier-1 or tier-2 source (V25); it cites tier 3 and is not listed in the exception register"
        );

        // Tier 1 passes.
        assert!(run_v25(&make_context(
            vec![
                ("source", ruritania_sources()),
                (
                    "position",
                    json!([{ "id": "pos-grade-a", "confidence": "A", "sources": ["s-primary"] }]),
                ),
            ],
            None,
        ))
        .is_empty());

        // Tier 2 passes.
        assert!(run_v25(&make_context(
            vec![
                ("source", ruritania_sources()),
                (
                    "position",
                    json!([{ "id": "pos-grade-a", "confidence": "A", "sources": ["s-institutional"] }]),
                ),
            ],
            None,
        ))
        .is_empty());

        // One good source among bad ones passes.
        assert!(run_v25(&make_context(
            vec![
                ("source", ruritania_sources()),
                (
                    "position",
                    json!([{ "id": "pos-grade-a", "confidence": "A", "sources": ["s-regional", "s-primary"] }]),
                ),
            ],
            None,
        ))
        .is_empty());

        // Multiple non-primary tiers deduplicated & sorted.
        let multi_bad = run_v25(&make_context(
            vec![
                ("source", ruritania_sources()),
                (
                    "position",
                    json!([{ "id": "pos-grade-a", "confidence": "A", "sources": ["s-regional", "s-journalism", "s-regional"] }]),
                ),
            ],
            None,
        ));
        assert_eq!(multi_bad.len(), 1);
        assert!(
            multi_bad[0].message.contains("tier 3/4"),
            "{}",
            multi_bad[0].message
        );

        // Unresolvable source id fails.
        let unresolvable = run_v25(&make_context(
            vec![
                ("source", ruritania_sources()),
                (
                    "position",
                    json!([{ "id": "pos-grade-a", "confidence": "A", "sources": ["s-unknown"] }]),
                ),
            ],
            None,
        ));
        assert_eq!(unresolvable.len(), 1);
        assert!(
            unresolvable[0]
                .message
                .contains("no resolvable source tier"),
            "{}",
            unresolvable[0].message
        );

        // Grade-B is not checked; source register itself is not checked.
        assert!(run_v25(&make_context(
            vec![
                ("source", ruritania_sources()),
                (
                    "position",
                    json!([{ "id": "pos-grade-b", "confidence": "B", "sources": ["s-journalism"] }]),
                ),
            ],
            None,
        ))
        .is_empty());
        assert!(run_v25(&make_context(
            vec![("source", json!([{ "id": "s-odd", "confidence": "A" }]))],
            None,
        ))
        .is_empty());

        // Float JSON tier `3.0` and `2.5` handling.
        let float_tier = run_v25(&make_context(
            vec![
                (
                    "source",
                    json!([{ "id": "s-f", "tier": 3.0 }, { "id": "s-f2", "tier": 2.5 }]),
                ),
                (
                    "position",
                    json!([{ "id": "pos-f", "confidence": "A", "sources": ["s-f", "s-f2"] }]),
                ),
            ],
            None,
        ));
        assert_eq!(float_tier.len(), 1);
        assert!(
            float_tier[0].message.contains("tier 2.5/3"),
            "{}",
            float_tier[0].message
        );

        // Live exception silences error; reported basis emits V26 warning.
        let live_reg = source_reg(
            "position:pos-grade-a",
            "grade-a-primary",
            "2026-12-01",
            "primary source requested",
        );
        let excepted =
            json!([{ "id": "pos-grade-a", "confidence": "A", "sources": ["s-journalism"] }]);
        assert!(run_v25(&make_context(
            vec![
                ("source", ruritania_sources()),
                ("position", excepted.clone())
            ],
            Some(&live_reg),
        ))
        .is_empty());

        let reported = json!([{
            "id": "pos-grade-a",
            "confidence": "A",
            "basis": "reported",
            "sources": ["s-journalism"]
        }]);
        let warned = run_v25(&make_context(
            vec![("source", ruritania_sources()), ("position", reported)],
            Some(&live_reg),
        ));
        assert_eq!(warned.len(), 1);
        assert_eq!(warned[0].rule, "V25");
        assert_eq!(warned[0].severity, Severity::Warning);
        assert_eq!(
            warned[0].message,
            "grade A with a reported kind and no tier-1/2 source (V26): the exception is live, but the claim reads stronger than its evidence"
        );

        // Expired exception fails again.
        let expired_reg = source_reg(
            "position:pos-grade-a",
            "grade-a-primary",
            "2026-01-01",
            "primary source requested",
        );
        assert_eq!(
            run_v25(&make_context(
                vec![("source", ruritania_sources()), ("position", excepted)],
                Some(&expired_reg),
            ))
            .len(),
            1
        );
    }

    // -- V27 (test/rules.ts) -----------------------------------------------

    fn full_override() -> Value {
        json!({
            "id": "pos-override",
            "sources": ["s-primary"],
            "confidence": "C",
            "verification": "needs-primary-source",
            "basis": "documented",
            "attributed_to": "An observer",
            "reasoning": "Reasoned from the decree structure.",
            "falsifiable_by": "A later decree reversing the structure.",
            "basis_override_reason": "The primary decree is the claim; the grade reflects the missing literature.",
            "review": { "by": "maintainer", "date": "2026-09-10" }
        })
    }

    #[test]
    fn v27_basis_override_provenance_and_exceptions() {
        assert!(run_v27(&make_context(
            vec![("position", json!([full_override()]))],
            None,
        ))
        .is_empty());

        assert!(run_v27(&make_context(
            vec![(
                "position",
                json!([{ "id": "pos-plain", "confidence": "B" }])
            )],
            None,
        ))
        .is_empty());

        assert!(run_v27(&make_context(
            vec![(
                "position",
                json!([{ "id": "pos-equal", "confidence": "B", "basis": "reported" }])
            )],
            None,
        ))
        .is_empty());

        assert!(run_v27(&make_context(
            vec![(
                "position",
                json!([{ "id": "pos-down", "confidence": "B", "basis": "inferred" }])
            )],
            None,
        ))
        .is_empty());

        let with_removed = |field: &str| {
            let mut obj = full_override().as_object().cloned().unwrap();
            obj.remove(field);
            Value::Object(obj)
        };
        let with_replaced = |field: &str, val: Value| {
            let mut obj = full_override().as_object().cloned().unwrap();
            obj.insert(field.to_string(), val);
            Value::Object(obj)
        };

        let no_review = run_v27(&make_context(
            vec![("position", json!([with_removed("review")]))],
            None,
        ));
        assert!(no_review
            .iter()
            .any(|f| f.message.contains("review object")));

        let no_reasoning = run_v27(&make_context(
            vec![("position", json!([with_removed("reasoning")]))],
            None,
        ));
        assert!(no_reasoning
            .iter()
            .any(|f| f.message.contains("non-blank reasoning")));

        let no_falsifier = run_v27(&make_context(
            vec![("position", json!([with_removed("falsifiable_by")]))],
            None,
        ));
        assert!(no_falsifier
            .iter()
            .any(|f| f.message.contains("falsifiable_by")));

        let no_source = run_v27(&make_context(
            vec![("position", json!([with_replaced("sources", json!([]))]))],
            None,
        ));
        assert!(no_source
            .iter()
            .any(|f| f.message.contains("at least one source")));

        let short_reason = run_v27(&make_context(
            vec![(
                "position",
                json!([with_replaced("basis_override_reason", json!("too short"))]),
            )],
            None,
        ));
        assert!(short_reason
            .iter()
            .any(|f| f.message.contains("basis_override_reason")));

        let bare = run_v27(&make_context(
            vec![(
                "position",
                json!([{ "id": "pos-bare", "confidence": "B", "basis": "documented" }]),
            )],
            None,
        ));
        assert_eq!(bare.len(), 4);
        assert!(bare.iter().all(|f| {
            f.rule == "V27"
                && f.severity == Severity::Error
                && f.message
                    .starts_with("authored basis \"documented\" over grade-implied \"reported\"")
        }));
        assert!(bare[3].message.contains("the exception register"));

        // Registered override passes; without register fails; expired fails.
        let reg = ExceptionRegister {
            source_exceptions: Vec::new(),
            basis_overrides: vec![(
                "position:pos-legacy:inferred>documented".to_string(),
                BasisOverrideEntry {
                    reason: "pre-dates the rule".to_string(),
                    source: "gazette-1".to_string(),
                    expires: None,
                },
            )],
        };
        let legacy = json!([{
            "id": "pos-legacy",
            "confidence": "C",
            "verification": "needs-primary-source",
            "basis": "documented"
        }]);
        assert!(run_v27(&make_context(
            vec![("position", legacy.clone())],
            Some(&reg),
        ))
        .is_empty());
        assert!(!run_v27(&make_context(vec![("position", legacy.clone())], None)).is_empty());

        let expired_reg = ExceptionRegister {
            source_exceptions: Vec::new(),
            basis_overrides: vec![(
                "position:pos-legacy:inferred>documented".to_string(),
                BasisOverrideEntry {
                    reason: "pre-dates the rule".to_string(),
                    source: "gazette-1".to_string(),
                    expires: Some("2026-01-01".to_string()),
                },
            )],
        };
        assert!(!run_v27(&make_context(
            vec![("position", legacy)],
            Some(&expired_reg),
        ))
        .is_empty());

        // Kind outside claim_kinds is not checked.
        let mut ctx_no_claim = make_context(
            vec![(
                "question",
                json!([{ "id": "q-1", "confidence": "B", "basis": "documented" }]),
            )],
            None,
        );
        ctx_no_claim.claim_kinds.clear();
        assert!(run_v27(&ctx_no_claim).is_empty());
    }

    // -- verified_grounded & V33 (test/kernel-utils.ts) --------------------

    #[test]
    fn verified_grounded_cases() {
        assert!(verified_grounded(None, None, None));
        assert!(verified_grounded(Some("unflagged"), None, None));
        assert!(verified_grounded(Some("disputed"), None, None));
        assert!(verified_grounded(Some("needs-primary-source"), None, None));
        assert!(!verified_grounded(Some("verified"), None, None));
        assert!(!verified_grounded(
            Some("verified"),
            Some("agent"),
            Some("source-check")
        ));
        assert!(!verified_grounded(
            Some("verified"),
            Some("human"),
            Some("peer-review")
        ));
        assert!(verified_grounded(
            Some("verified"),
            Some("human"),
            Some("source-check")
        ));
    }

    #[test]
    fn v33_verified_review_and_exceptions() {
        assert!(run_v33(&make_context(
            vec![(
                "position",
                json!([{ "id": "pos-unflagged", "verification": "unflagged" }])
            )],
            None,
        ))
        .is_empty());
        assert!(run_v33(&make_context(
            vec![("position", json!([{ "id": "pos-plain" }]))],
            None,
        ))
        .is_empty());

        let bare = run_v33(&make_context(
            vec![(
                "position",
                json!([{ "id": "pos-bare", "verification": "verified" }]),
            )],
            None,
        ));
        assert_eq!(bare.len(), 1);
        assert_eq!(bare[0].rule, "V33");
        assert_eq!(bare[0].severity, Severity::Error);
        assert_eq!(
            bare[0].record,
            Some(RecordRef {
                kind: "position".to_string(),
                id: "pos-bare".to_string(),
            })
        );
        assert_eq!(
            bare[0].message,
            "verification \"verified\" needs a review with actor human and method source-check (V33); an agent pass or an unrecorded check cannot make a record verified"
        );

        // Null or non-object review fails.
        assert_eq!(
            run_v33(&make_context(
                vec![(
                    "position",
                    json!([{ "id": "pos-null-rev", "verification": "verified", "review": null }])
                )],
                None,
            ))
            .len(),
            1
        );
        assert_eq!(
            run_v33(&make_context(
                vec![(
                    "position",
                    json!([{ "id": "pos-arr-rev", "verification": "verified", "review": [] }])
                )],
                None,
            ))
            .len(),
            1
        );

        let agent = run_v33(&make_context(
            vec![(
                "position",
                json!([{
                    "id": "pos-agent",
                    "verification": "verified",
                    "review": { "actor": "agent", "method": "source-check" }
                }]),
            )],
            None,
        ));
        assert_eq!(agent.len(), 1);
        assert_eq!(
            agent[0].record.as_ref().map(|r| r.id.as_str()),
            Some("pos-agent")
        );

        let human_other = run_v33(&make_context(
            vec![(
                "position",
                json!([{
                    "id": "pos-human-other",
                    "verification": "verified",
                    "review": { "actor": "human", "method": "copy-edit" }
                }]),
            )],
            None,
        ));
        assert_eq!(human_other.len(), 1);

        assert!(run_v33(&make_context(
            vec![(
                "position",
                json!([{
                    "id": "pos-grounded",
                    "verification": "verified",
                    "review": { "actor": "human", "method": "source-check" }
                }]),
            )],
            None,
        ))
        .is_empty());

        // verifiedExceptions skips by bare id OR kind:id, and does not skip other records.
        let mut ctx_exc = make_context(
            vec![(
                "position",
                json!([
                    { "id": "pos-excepted", "verification": "verified" },
                    { "id": "pos-other", "verification": "verified" }
                ]),
            )],
            None,
        );
        ctx_exc.verified_exceptions = Some(["pos-excepted".to_string()].into_iter().collect());
        let exc_findings = run_v33(&ctx_exc);
        assert_eq!(exc_findings.len(), 1);
        assert_eq!(
            exc_findings[0].record.as_ref().map(|r| r.id.as_str()),
            Some("pos-other")
        );

        let mut ctx_kind_exc = make_context(
            vec![
                (
                    "position",
                    json!([{ "id": "shared-id", "verification": "verified" }]),
                ),
                (
                    "event",
                    json!([{ "id": "shared-id", "verification": "verified" }]),
                ),
            ],
            None,
        );
        ctx_kind_exc.verified_exceptions =
            Some(["position:shared-id".to_string()].into_iter().collect());
        let kind_exc_findings = run_v33(&ctx_kind_exc);
        assert_eq!(kind_exc_findings.len(), 1);
        assert_eq!(
            kind_exc_findings[0].record,
            Some(RecordRef {
                kind: "event".to_string(),
                id: "shared-id".to_string(),
            })
        );

        // source, verification, and group-layer are skipped.
        assert!(run_v33(&make_context(
            vec![
                (
                    "source",
                    json!([{ "id": "s-odd", "verification": "verified" }])
                ),
                (
                    "verification",
                    json!([{ "id": "v-odd", "verification": "verified" }])
                ),
                (
                    "group-layer",
                    json!([{ "id": "g-odd", "verification": "verified" }])
                ),
            ],
            None,
        ))
        .is_empty());

        // Mixed across kinds.
        let mixed = run_v33(&make_context(
            vec![
                (
                    "position",
                    json!([
                        { "id": "pos-good", "verification": "verified", "review": { "actor": "human", "method": "source-check" } },
                        { "id": "pos-bad", "verification": "verified", "review": { "actor": "agent", "method": "source-check" } }
                    ]),
                ),
                (
                    "event",
                    json!([{ "id": "ev-bad", "verification": "verified" }]),
                ),
            ],
            None,
        ));
        assert_eq!(mixed.len(), 2);
        assert_eq!(
            mixed[0].record,
            Some(RecordRef {
                kind: "position".to_string(),
                id: "pos-bad".to_string(),
            })
        );
        assert_eq!(
            mixed[1].record,
            Some(RecordRef {
                kind: "event".to_string(),
                id: "ev-bad".to_string(),
            })
        );
    }

    // -- run_kernel_rules & ordering ---------------------------------------

    #[test]
    fn run_kernel_rules_order_and_only_filter() {
        let ctx = make_context(
            vec![
                ("source", ruritania_sources()),
                (
                    "position",
                    json!([{
                        "id": "pos-multi",
                        "confidence": "A",
                        "verification": "verified",
                        "sources": []
                    }]),
                ),
            ],
            None,
        );
        let all = run_kernel_rules(&ctx, None);
        let rules: Vec<&str> = all.iter().map(|f| f.rule.as_str()).collect();
        assert_eq!(rules, vec!["V12", "V25", "V33"]);

        // Reversed `only` still emits in register order (V12 before V33).
        let only = vec!["V33".to_string(), "V12".to_string()];
        let filtered = run_kernel_rules(&ctx, Some(&only));
        let filtered_rules: Vec<&str> = filtered.iter().map(|f| f.rule.as_str()).collect();
        assert_eq!(filtered_rules, vec!["V12", "V33"]);

        assert!(run_kernel_rules(&ctx, Some(&[])).is_empty());
    }

    #[test]
    fn expired_exceptions_never_suppress_findings() {
        let past_cutoff = end_of_day_ms("2026-05-31").unwrap() + 1; // 2026-06-01T00:00:00Z
        assert_eq!(past_cutoff, RURITANIA_CUTOFF);

        let reg = ExceptionRegister {
            source_exceptions: vec![
                (
                    "position:p1".to_string(),
                    SourceExceptionEntry {
                        rule: "no-source".to_string(),
                        expires: "2026-05-31".to_string(),
                        reason: "expired before cutoff".to_string(),
                    },
                ),
                (
                    "position:p2".to_string(),
                    SourceExceptionEntry {
                        rule: "grade-a-primary".to_string(),
                        expires: "2026-05-31".to_string(),
                        reason: "expired before cutoff".to_string(),
                    },
                ),
            ],
            basis_overrides: vec![(
                "position:p3:reported>documented".to_string(),
                BasisOverrideEntry {
                    reason: "expired before cutoff".to_string(),
                    source: "s-1".to_string(),
                    expires: Some("2026-05-31".to_string()),
                },
            )],
        };
        let converted = convert_register(Some(&reg), RURITANIA_CUTOFF);
        assert!(converted.empty_sources.is_empty());
        assert!(converted.grade_a_primary.is_empty());
        assert!(converted.basis_overrides.is_empty());
        assert_eq!(converted.expired.len(), 3);

        assert!(check_v12_record("position", "p1", 0, &converted, None)
            .is_some_and(|f| f.severity == Severity::Error));
        assert!(check_v25_record(
            "position",
            "p2",
            Some(Confidence::A),
            None,
            None,
            &[3],
            &converted
        )
        .is_some_and(|f| f.severity == Severity::Error));

        let claim_kinds: BTreeSet<String> = ["position".to_string()].into_iter().collect();
        let ov_findings = check_v27_record(
            "position",
            "p3",
            Some(Confidence::B),
            None,
            &BasisOverrideInput {
                basis: Some(Basis::Documented),
                ..Default::default()
            },
            &claim_kinds,
            &converted,
        );
        assert_eq!(ov_findings.len(), 4);
        assert!(ov_findings.iter().all(|f| f.severity == Severity::Error));
    }

    proptest! {
        #[test]
        fn prop_v12_unexcepted_required_zero_sources_always_errors(
            kind_idx in 0usize..14usize,
            id in "[a-z0-9-]{1,12}",
        ) {
            let kind = REQUIRED_SOURCE_KINDS[kind_idx];
            let exc = ConvertedExceptions::default();
            let finding = check_v12_record(kind, &id, 0, &exc, None);
            prop_assert!(finding.is_some());
            if let Some(f) = finding {
                prop_assert_eq!(f.rule, "V12");
                prop_assert_eq!(f.severity, Severity::Error);
            }
            prop_assert!(check_v12_record(kind, &id, 1, &exc, None).is_none());
        }

        #[test]
        fn prop_v25_tier_primary_boundary(tiers in proptest::collection::vec(1i64..=5i64, 0..6)) {
            let exc = ConvertedExceptions::default();
            let has_primary = tiers.iter().any(|&t| t <= 2);
            let finding = check_v25_record(
                "position",
                "p-1",
                Some(Confidence::A),
                None,
                None,
                &tiers,
                &exc,
            );
            prop_assert_eq!(finding.is_none(), has_primary);
            if let Some(f) = finding {
                prop_assert_eq!(f.rule, "V25");
                prop_assert_eq!(f.severity, Severity::Error);
            }
        }

        #[test]
        fn prop_v33_verified_requires_human_source_check(
            ver in prop_oneof![
                Just(None),
                Just(Some("unflagged")),
                Just(Some("verified")),
                Just(Some("needs-primary-source")),
                Just(Some("disputed")),
            ],
            actor in prop_oneof![Just(None), Just(Some("human")), Just(Some("agent"))],
            method in prop_oneof![
                Just(None),
                Just(Some("source-check")),
                Just(Some("peer-review")),
            ],
        ) {
            let ok = verified_grounded(ver, actor, method);
            let expected = ver != Some("verified")
                || (actor == Some("human") && method == Some("source-check"));
            prop_assert_eq!(ok, expected);
            let finding = check_v33_record("position", "p-1", ver, actor, method, None);
            prop_assert_eq!(finding.is_none(), expected);
        }
    }
}
