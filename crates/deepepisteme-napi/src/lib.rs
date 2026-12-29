//! Native Node.js N-API v3 bindings for the DeepEpisteme kernel.
//!
//! Exposes coarse-grained batch operations (native YAML 1.2 loading via
//! `serde-saphyr`, single-pass canonical projection and SHA-256 hashing,
//! batch interval/basis resolution, and batch kernel rule checks) alongside
//! direct epistemic helpers so callers avoid per-record FFI overhead.

use std::collections::BTreeSet;
use std::marker::PhantomData;

use napi::Error as NapiError;
use napi_derive::napi;
use rayon::prelude::*;
use serde::de::{DeserializeOwned, Deserializer, MapAccess, SeqAccess, Visitor};
use serde::Serialize;
use serde_json::{Map, Value};

use deepepisteme_kernel::canonical;
use deepepisteme_kernel::core::alignment::{self, AlignmentRecord};
use deepepisteme_kernel::core::basis::{self, Basis, Confidence, Verification};
use deepepisteme_kernel::core::envelope::{self, ClaimEnvelopeInput, EnvelopeTexts};
use deepepisteme_kernel::core::rules::{self, RuleContextInput};
use deepepisteme_kernel::encoding;
use deepepisteme_kernel::evidence;
use deepepisteme_kernel::exceptions::{
    self, BasisOverrideEntry, ConvertedExceptions, ExceptionRegister, ExpiredException, RecordRef,
    SourceExceptionEntry,
};
use deepepisteme_kernel::kinds::{self, KindLiterals};
use deepepisteme_kernel::origins;
use deepepisteme_kernel::pipeline::{self, ResolveBatchInput};
use deepepisteme_kernel::review;

// ---------------------------------------------------------------------------
// Shared error, JSON, and YAML helpers
// ---------------------------------------------------------------------------

fn napi_err(message: String) -> NapiError {
    NapiError::from_reason(message)
}

fn parse_json<T: DeserializeOwned>(json: &str, what: &str) -> Result<T, String> {
    serde_json::from_str(json).map_err(|error| format!("invalid {what}: {error}"))
}

/// `None`, and the JSON literal `null`, both mean "absent".
fn parse_optional_json<T: DeserializeOwned>(
    json: Option<&str>,
    what: &str,
) -> Result<Option<T>, String> {
    match json {
        None => Ok(None),
        Some(text) if text.trim() == "null" => Ok(None),
        Some(text) => parse_json(text, what).map(Some),
    }
}

fn to_json<T: Serialize>(value: &T) -> Result<String, String> {
    serde_json::to_string(value).map_err(|error| format!("failed to serialize result: {error}"))
}

/// Strict YAML 1.2 Core Schema options matching JS `yaml` v2.9 defaults.
fn yaml_options() -> serde_saphyr::Options {
    let mut budget = serde_saphyr::Budget::default();
    budget.max_nodes = 10_000_000;
    budget.max_events = 40_000_000;

    let mut opts = serde_saphyr::Options::default();
    opts.budget = Some(budget);
    opts.strict_booleans = true;
    opts.allow_numeric_underscores = false;
    opts.lowercase_radix_prefixes_only = true;
    opts.merge_keys = serde_saphyr::MergeKeyPolicy::AsOrdinary;
    opts.duplicate_keys = serde_saphyr::DuplicateKeyPolicy::Error;
    opts.non_finite_float_policy = serde_saphyr::NonFiniteFloatPolicy::PassThrough;
    opts.emit_comments = false;
    opts
}

fn parse_confidence(text: &str) -> Result<Confidence, String> {
    match text {
        "A" => Ok(Confidence::A),
        "B" => Ok(Confidence::B),
        "C" => Ok(Confidence::C),
        "D" => Ok(Confidence::D),
        _ => Err(format!(
            "invalid confidence \"{text}\": expected \"A\", \"B\", \"C\" or \"D\""
        )),
    }
}

fn parse_verification(text: &str) -> Result<Verification, String> {
    match text {
        "unflagged" => Ok(Verification::Unflagged),
        "verified" => Ok(Verification::Verified),
        "needs-primary-source" => Ok(Verification::NeedsPrimarySource),
        "disputed" => Ok(Verification::Disputed),
        _ => Err(format!(
            "invalid verification \"{text}\": expected \"unflagged\", \"verified\", \
             \"needs-primary-source\" or \"disputed\""
        )),
    }
}

fn parse_basis_value(text: &str) -> Result<Basis, String> {
    match text {
        "unsubstantiated" => Ok(Basis::Unsubstantiated),
        "inferred" => Ok(Basis::Inferred),
        "reported" => Ok(Basis::Reported),
        "documented" => Ok(Basis::Documented),
        _ => Err(format!(
            "invalid basis \"{text}\": expected \"unsubstantiated\", \"inferred\", \
             \"reported\" or \"documented\""
        )),
    }
}

/// JS milliseconds since the epoch must be a whole, in-range `i64`.
fn parse_cutoff_ms(cutoff_ms: f64) -> Result<i64, String> {
    if !cutoff_ms.is_finite() {
        return Err("invalid cutoff: must be a finite number of milliseconds".to_string());
    }
    if cutoff_ms.fract() != 0.0 {
        return Err("invalid cutoff: must be a whole number of milliseconds".to_string());
    }
    // -2^63 <= f < 2^63 (f64 cannot spell i64::MAX exactly; it spells 2^63).
    if cutoff_ms < -9_223_372_036_854_775_808.0 || cutoff_ms >= 9_223_372_036_854_775_808.0 {
        return Err("invalid cutoff: milliseconds out of range".to_string());
    }
    Ok(cutoff_ms as i64)
}

/// JS truthiness for a `review` field: `if (!record.review)` with arrays and objects truthy.
fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(number) => number.as_f64().is_some_and(|n| n != 0.0 && !n.is_nan()),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

// ---------------------------------------------------------------------------
// Wire adapters accepting both camelCase (JS) and snake_case (Rust) payloads
// ---------------------------------------------------------------------------

/// Deserialize either a JSON array of `[key, value]` tuples or a JSON object `{ key: value }`
/// in order, matching both `Map.entries()` arrays and `Object.fromEntries()` objects.
fn deserialize_register_entries<'de, D, T>(deserializer: D) -> Result<Vec<(String, T)>, D::Error>
where
    D: Deserializer<'de>,
    T: serde::Deserialize<'de>,
{
    struct EntriesVisitor<T>(PhantomData<T>);

    impl<'de, T: serde::Deserialize<'de>> Visitor<'de> for EntriesVisitor<T> {
        type Value = Vec<(String, T)>;

        fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            formatter.write_str("a sequence of [key, value] pairs or a key/value map")
        }

        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
            let mut entries = Vec::with_capacity(seq.size_hint().unwrap_or(0));
            while let Some(pair) = seq.next_element::<(String, T)>()? {
                entries.push(pair);
            }
            Ok(entries)
        }

        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            let mut entries = Vec::with_capacity(map.size_hint().unwrap_or(0));
            while let Some((key, value)) = map.next_entry::<String, T>()? {
                entries.push((key, value));
            }
            Ok(entries)
        }
    }

    deserializer.deserialize_any(EntriesVisitor(PhantomData))
}

#[derive(Debug, Default, serde::Deserialize)]
#[serde(default)]
struct RegisterWire {
    #[serde(
        alias = "sourceExceptions",
        deserialize_with = "deserialize_register_entries"
    )]
    source_exceptions: Vec<(String, SourceExceptionEntry)>,
    #[serde(
        alias = "basisOverrides",
        deserialize_with = "deserialize_register_entries"
    )]
    basis_overrides: Vec<(String, BasisOverrideEntry)>,
}

impl RegisterWire {
    fn into_register(self) -> ExceptionRegister {
        ExceptionRegister {
            source_exceptions: self.source_exceptions,
            basis_overrides: self.basis_overrides,
        }
    }
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResolveBatchInputWire {
    time: deepepisteme_kernel::core::time::TimeParameters,
    #[serde(default)]
    sources: Vec<pipeline::SourceDateInput>,
    #[serde(default)]
    claims: Vec<pipeline::ClaimBasisInput>,
    #[serde(default)]
    dated: Vec<pipeline::DatedRecordInput>,
    #[serde(default)]
    register: Option<RegisterWire>,
}

#[derive(Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct ExpiredExceptionWire {
    key: String,
    rule: String,
    #[serde(alias = "finding_rule")]
    finding_rule: String,
    record: Option<RecordRef>,
    detail: String,
}

#[derive(Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct ConvertedExceptionsWire {
    #[serde(alias = "empty_sources")]
    empty_sources: BTreeSet<String>,
    #[serde(alias = "basis_overrides")]
    basis_overrides: BTreeSet<String>,
    #[serde(alias = "grade_a_primary")]
    grade_a_primary: BTreeSet<String>,
    expired: Vec<ExpiredExceptionWire>,
}

impl ConvertedExceptionsWire {
    fn into_converted(self) -> ConvertedExceptions {
        ConvertedExceptions {
            empty_sources: self.empty_sources,
            basis_overrides: self.basis_overrides,
            grade_a_primary: self.grade_a_primary,
            expired: self
                .expired
                .into_iter()
                .map(|e| ExpiredException {
                    key: e.key,
                    rule: e.rule,
                    finding_rule: e.finding_rule,
                    record: e.record,
                    detail: e.detail,
                })
                .collect(),
        }
    }
}

#[derive(Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct RuleContextWire {
    records: Map<String, Value>,
    exceptions: ConvertedExceptionsWire,
    #[serde(alias = "claim_kinds")]
    claim_kinds: BTreeSet<String>,
    #[serde(alias = "source_required_kinds")]
    source_required_kinds: Option<BTreeSet<String>>,
    #[serde(alias = "verified_exceptions")]
    verified_exceptions: Option<BTreeSet<String>>,
    #[serde(alias = "independent_origins")]
    independent_origins: Option<std::collections::BTreeMap<String, usize>>,
    alignments: Vec<AlignmentRecord>,
    captures: Option<std::collections::BTreeMap<String, String>>,
}

#[derive(Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct EnvelopeTextsWire {
    #[serde(alias = "exception_file")]
    exception_file: Option<String>,
    #[serde(alias = "basis_override_rule")]
    basis_override_rule: Option<String>,
    #[serde(alias = "requires_sources")]
    requires_sources: Option<bool>,
}

impl EnvelopeTextsWire {
    fn into_texts(self) -> EnvelopeTexts {
        EnvelopeTexts {
            exception_file: self.exception_file,
            basis_override_rule: self.basis_override_rule,
            requires_sources: self.requires_sources,
        }
    }
}

fn default_source_language_en() -> String {
    "en".to_string()
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct KindLiteralsWire {
    #[serde(alias = "source_languages")]
    source_languages: Vec<String>,
    #[serde(
        alias = "default_source_language",
        default = "default_source_language_en"
    )]
    default_source_language: String,
    #[serde(alias = "translated_locales")]
    translated_locales: Vec<String>,
    #[serde(alias = "reviewer_labels")]
    reviewer_labels: Vec<String>,
}

impl Default for KindLiteralsWire {
    fn default() -> Self {
        Self {
            source_languages: Vec::new(),
            default_source_language: default_source_language_en(),
            translated_locales: Vec::new(),
            reviewer_labels: Vec::new(),
        }
    }
}

impl KindLiteralsWire {
    fn into_literals(self) -> KindLiterals {
        KindLiterals {
            source_languages: self.source_languages,
            default_source_language: self.default_source_language,
            translated_locales: self.translated_locales,
            reviewer_labels: self.reviewer_labels,
        }
    }
}

/// Wire shape of `check_claim_envelope_json` input: accepts a whole record
/// (`sources` array, `review` object) or the decomposed form (`sourcesLen`, `hasReview`)
/// in either camelCase or snake_case.
#[derive(Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct EnvelopeInputWire {
    confidence: Option<Confidence>,
    verification: Option<Verification>,
    basis: Option<Basis>,
    #[serde(alias = "attributed_to")]
    attributed_to: Option<String>,
    reasoning: Option<String>,
    #[serde(alias = "falsifiable_by")]
    falsifiable_by: Option<String>,
    #[serde(alias = "basis_override_reason")]
    basis_override_reason: Option<String>,
    review: Option<Value>,
    #[serde(alias = "has_review")]
    has_review: Option<bool>,
    sources: Option<Vec<Value>>,
    #[serde(alias = "sources_len")]
    sources_len: Option<usize>,
    #[serde(alias = "source_relation")]
    source_relation: Option<envelope::SourceRelation>,
    independence: Option<usize>,
}

// ---------------------------------------------------------------------------
// Pure inner dispatchers (testable without a Node N-API environment)
// ---------------------------------------------------------------------------

fn inner_kernel_version() -> String {
    deepepisteme_kernel::kernel_version().to_string()
}

fn inner_parse_yaml_str(content: &str) -> Result<Value, String> {
    serde_saphyr::from_str_with_options(content, yaml_options())
        .map_err(|error| format!("yaml parse error: {error}"))
}

fn inner_load_yaml_file(path: &str) -> Result<Value, String> {
    let content = std::fs::read_to_string(path)
        .map_err(|error| format!("loadYamlFile: cannot read {path}: {error}"))?;
    inner_parse_yaml_str(&content)
        .map_err(|error| format!("loadYamlFile: {path}: {error}"))
}

fn inner_load_yaml_files_json(paths: &[String]) -> Result<Vec<String>, String> {
    paths
        .par_iter()
        .map(|path| {
            let value = inner_load_yaml_file(path)?;
            to_json(&value)
        })
        .collect()
}

fn inner_canonical_project_json(json: &str, drops: &[String]) -> Result<String, String> {
    let drop_refs: Vec<&str> = drops.iter().map(String::as_str).collect();
    canonical::project_json_str(json, &drop_refs).map_err(|error| error.to_string())
}

fn inner_canonical_hash_json(json: &str, drops: &[String]) -> Result<String, String> {
    let drop_refs: Vec<&str> = drops.iter().map(String::as_str).collect();
    canonical::hash_json_str(json, &drop_refs).map_err(|error| error.to_string())
}

fn inner_canonical_hash_file(path: &str, drops: &[String]) -> Result<String, String> {
    let json = std::fs::read_to_string(path)
        .map_err(|error| format!("canonical: cannot read {path}: {error}"))?;
    inner_canonical_hash_json(&json, drops)
}

fn inner_canonical_hash_value(value: &Value, drops: &[String]) -> Result<String, String> {
    let drop_refs: Vec<&str> = drops.iter().map(String::as_str).collect();
    canonical::hash(value, &drop_refs).map_err(|error| error.to_string())
}

fn inner_resolve_batch_json(input_json: &str) -> Result<String, String> {
    let wire: ResolveBatchInputWire = parse_json(input_json, "resolve batch input")?;
    let input = ResolveBatchInput {
        time: wire.time,
        sources: wire.sources,
        claims: wire.claims,
        dated: wire.dated,
        register: wire.register.map(RegisterWire::into_register),
    };
    let output = pipeline::resolve_batch(&input).map_err(|error| error.to_string())?;
    to_json(&output)
}

fn inner_run_kernel_rules_json(ctx_json: &str, only: Option<&[String]>) -> Result<String, String> {
    let wire: RuleContextWire = parse_json(ctx_json, "rule context")?;
    let ctx = RuleContextInput {
        records: wire.records,
        exceptions: wire.exceptions.into_converted(),
        claim_kinds: wire.claim_kinds,
        source_required_kinds: wire.source_required_kinds,
        verified_exceptions: wire.verified_exceptions,
        independent_origins: wire.independent_origins,
        alignments: wire.alignments,
        captures: wire.captures,
    };
    let findings = rules::run_kernel_rules(&ctx, only);
    to_json(&findings)
}

fn inner_derive_record_verdict_json(slots_json: &str) -> Result<String, String> {
    let value: Value = parse_json(slots_json, "alignment slots")?;
    let verdicts = alignment::verdicts_from_json_value(&value)?;
    to_json(&alignment::derive_record_verdict(&verdicts))
}

fn inner_check_alignment_span_json(
    alignment_json: &str,
    capture_bytes: &[u8],
) -> Result<String, String> {
    let value: Value = parse_json(alignment_json, "alignment line")?;
    let slots = alignment::checkable_slots_from_json_value(&value)?;
    let result = alignment::check_alignment_span_entries(&slots, capture_bytes);
    to_json(&result)
}

fn inner_derive_basis(
    confidence: &str,
    verification: &str,
    explicit: Option<&str>,
) -> Result<String, String> {
    let confidence = parse_confidence(confidence)?;
    let verification = parse_verification(verification)?;
    let explicit = match explicit {
        None => None,
        Some(text) => Some(parse_basis_value(text)?),
    };
    Ok(basis::derive_basis(confidence, verification, explicit)
        .as_str()
        .to_string())
}

fn inner_is_basis_upgrade(authored: &str, derived: &str) -> Result<bool, String> {
    let authored = parse_basis_value(authored)?;
    let derived = parse_basis_value(derived)?;
    Ok(basis::is_basis_upgrade(authored, derived))
}

fn inner_non_blank(value: Option<&str>, min: Option<u32>) -> bool {
    envelope::non_blank(value, min.unwrap_or(1) as usize)
}

fn inner_is_slug(value: &str) -> bool {
    envelope::is_slug(value)
}

fn inner_is_archive_snapshot(url: &str) -> bool {
    evidence::is_archive_snapshot(url)
}

fn inner_is_valid_date_token(token: &str) -> bool {
    kinds::is_valid_date_token(token)
}

fn inner_convert_register_json(
    register_json: Option<&str>,
    cutoff_ms: f64,
) -> Result<String, String> {
    let register: Option<RegisterWire> =
        parse_optional_json(register_json, "exception register")?;
    let register = register.map(RegisterWire::into_register);
    let cutoff = parse_cutoff_ms(cutoff_ms)?;
    to_json(&exceptions::convert_register(register.as_ref(), cutoff))
}

fn inner_has_double_encoding(text: &str) -> Result<Value, String> {
    serde_json::to_value(encoding::has_double_encoding(text))
        .map_err(|error| format!("failed to serialize encoding check: {error}"))
}

fn inner_normalise_publisher(publisher: &str) -> String {
    origins::normalise_publisher(publisher)
}

fn inner_origin_host(url: Option<&str>) -> String {
    origins::origin_host(url)
}

fn inner_count_origins_json(evidence_json: Option<&str>) -> Result<Option<u32>, String> {
    let evidence: Option<Vec<origins::EvidenceLike>> =
        parse_optional_json(evidence_json, "evidence")?;
    match origins::count_origins(evidence.as_deref()) {
        None => Ok(None),
        Some(count) => u32::try_from(count)
            .map(Some)
            .map_err(|_| format!("origin count {count} exceeds u32 range")),
    }
}

fn inner_rests_on_default(publishers: &[String]) -> Result<Option<Value>, String> {
    let refs: Vec<&str> = publishers.iter().map(String::as_str).collect();
    match origins::rests_on_default(&refs) {
        None => Ok(None),
        Some(result) => serde_json::to_value(&result)
            .map(Some)
            .map_err(|error| format!("failed to serialize restsOn result: {error}")),
    }
}

fn inner_review_overclaims(
    vocabulary: Vec<String>,
    source_prefixes: Vec<String>,
    method: Option<&str>,
    sources: &[String],
) -> bool {
    let gazette = review::GazetteVocabulary {
        vocabulary,
        source_prefixes,
    };
    review::review_overclaims(&gazette, method, sources)
}

fn inner_reviewer_label_matches(labels: &[String], candidate: &str) -> bool {
    review::reviewer_label_matches(labels, candidate)
}

fn inner_check_claim_envelope_json(
    kind: &str,
    id: Option<&str>,
    input_json: &str,
    exceptions_json: Option<&str>,
    texts_json: Option<&str>,
) -> Result<String, String> {
    let wire: EnvelopeInputWire = parse_json(input_json, "envelope input")?;
    let exceptions: Option<ConvertedExceptionsWire> =
        parse_optional_json(exceptions_json, "exceptions")?;
    let exceptions = exceptions.map(ConvertedExceptionsWire::into_converted);
    let texts: Option<EnvelopeTextsWire> = parse_optional_json(texts_json, "envelope texts")?;
    let texts = texts.map(EnvelopeTextsWire::into_texts);

    let has_review = match wire.has_review {
        Some(flag) => flag,
        None => wire.review.as_ref().is_some_and(js_truthy),
    };
    let sources_len = match wire.sources_len {
        Some(len) => len,
        None => wire.sources.as_ref().map_or(0, Vec::len),
    };
    let input = ClaimEnvelopeInput {
        confidence: wire.confidence.unwrap_or(Confidence::B),
        verification: wire.verification.unwrap_or(Verification::Unflagged),
        basis: wire.basis,
        attributed_to: wire.attributed_to.as_deref(),
        reasoning: wire.reasoning.as_deref(),
        falsifiable_by: wire.falsifiable_by.as_deref(),
        basis_override_reason: wire.basis_override_reason.as_deref(),
        has_review,
        sources_len,
        source_relation: wire.source_relation,
        independence: wire.independence,
    };
    let issues = envelope::check_claim_envelope(
        kind,
        id,
        &input,
        exceptions.as_ref(),
        texts.as_ref(),
    );
    to_json(&issues)
}

fn inner_validate_kernel_kind_json(
    kind: &str,
    record_json: &str,
    literals_json: &str,
) -> Result<String, String> {
    let record: Value = parse_json(record_json, "record")?;
    let literals: KindLiteralsWire = parse_json(literals_json, "kind literals")?;
    let literals = literals.into_literals();
    match kinds::validate_kernel_kind(kind, &record, &literals) {
        Some(Ok(value)) => to_json(&value),
        Some(Err(issues)) => Err(to_json(&issues)?),
        None => Err(format!("unknown kernel kind \"{kind}\"")),
    }
}

// ---------------------------------------------------------------------------
// N-API v3 exports
// ---------------------------------------------------------------------------

/// Return the DeepEpisteme Rust kernel semantic version.
#[napi]
pub fn kernel_version() -> String {
    inner_kernel_version()
}

/// Parse a YAML 1.2 string directly into a JS value (`null` for empty documents).
#[napi]
pub fn parse_yaml_str(content: String) -> napi::Result<Value> {
    inner_parse_yaml_str(&content).map_err(napi_err)
}

/// Read a UTF-8 YAML 1.2 file from disk and convert directly into a JS value.
#[napi]
pub fn load_yaml_file(path: String) -> napi::Result<Value> {
    inner_load_yaml_file(&path).map_err(napi_err)
}

/// Batch-read UTF-8 YAML 1.2 files from disk and return serialized JSON strings.
#[napi]
pub fn load_yaml_files_json(paths: Vec<String>) -> napi::Result<Vec<String>> {
    inner_load_yaml_files_json(&paths).map_err(napi_err)
}

/// Compute the canonical ECMAScript-formatted JSON projection of `json` with `drops` pruned.
#[napi]
pub fn canonical_project_json(json: String, drops: Vec<String>) -> napi::Result<String> {
    inner_canonical_project_json(&json, &drops).map_err(napi_err)
}

/// Compute the SHA-256 hex digest of the canonical projection of `json`.
#[napi]
pub fn canonical_hash_json(json: String, drops: Vec<String>) -> napi::Result<String> {
    inner_canonical_hash_json(&json, &drops).map_err(napi_err)
}

/// Read a UTF-8 JSON file on disk and compute its canonical SHA-256 hex digest without JS copies.
#[napi]
pub fn canonical_hash_file(path: String, drops: Vec<String>) -> napi::Result<String> {
    inner_canonical_hash_file(&path, &drops).map_err(napi_err)
}

/// Compute the canonical SHA-256 hex digest directly from a JS object via N-API traversal.
#[napi]
pub fn canonical_hash_value(value: Value, drops: Vec<String>) -> napi::Result<String> {
    inner_canonical_hash_value(&value, &drops).map_err(napi_err)
}

/// Resolve a full dataset batch (time intervals, derived bases, exceptions, V15/V22 findings).
#[napi]
pub fn resolve_batch_json(input_json: String) -> napi::Result<String> {
    inner_resolve_batch_json(&input_json).map_err(napi_err)
}

/// Run kernel validation rules (`V12`, `V25`, `V27`, `V33`, `V26`, `V34`,
/// `V35`), optionally filtered by `only`.
#[napi]
pub fn run_kernel_rules_json(
    ctx_json: String,
    only: Option<Vec<String>>,
) -> napi::Result<String> {
    inner_run_kernel_rules_json(&ctx_json, only.as_deref()).map_err(napi_err)
}

/// Derive the aggregate alignment verdict from a JSON slot list.
#[napi]
pub fn derive_record_verdict_json(slots_json: String) -> napi::Result<String> {
    inner_derive_record_verdict_json(&slots_json).map_err(napi_err)
}

/// Check alignment span entries against raw capture bytes.
#[napi]
pub fn check_alignment_span_json(
    alignment_json: String,
    capture_bytes: napi::bindgen_prelude::Buffer,
) -> napi::Result<String> {
    let bytes: &[u8] = capture_bytes.as_ref();
    inner_check_alignment_span_json(&alignment_json, bytes).map_err(napi_err)
}

/// Derive claim basis from `confidence`, `verification`, and optional explicit authored `basis`.
#[napi]
pub fn derive_basis(
    confidence: String,
    verification: String,
    explicit: Option<String>,
) -> napi::Result<String> {
    inner_derive_basis(&confidence, &verification, explicit.as_deref()).map_err(napi_err)
}

/// True when `authored` claims stronger epistemic standing than `derived`.
#[napi]
pub fn is_basis_upgrade(authored: String, derived: String) -> napi::Result<bool> {
    inner_is_basis_upgrade(&authored, &derived).map_err(napi_err)
}

/// True when `value` is a string with at least `min` (default 1) non-blank UTF-16 code units.
#[napi]
pub fn non_blank(value: Option<String>, min: Option<u32>) -> bool {
    inner_non_blank(value.as_deref(), min)
}

/// True when `value` matches lowercase kebab-case slug grammar (`^[a-z0-9][a-z0-9-]*$`).
#[napi]
pub fn is_slug(value: String) -> bool {
    inner_is_slug(&value)
}

/// True when `url` is non-archive or a timestamped `web.archive.org` snapshot URL (V29).
#[napi]
pub fn is_archive_snapshot(url: String) -> bool {
    inner_is_archive_snapshot(&url)
}

/// True when `token` matches the interval date token grammar (V21).
#[napi]
pub fn is_valid_date_token(token: String) -> bool {
    inner_is_valid_date_token(&token)
}

/// Convert an optional exception register JSON payload at `cutoff_ms` UTC epoch milliseconds.
#[napi]
pub fn convert_register_json(
    register_json: Option<String>,
    cutoff_ms: f64,
) -> napi::Result<String> {
    inner_convert_register_json(register_json.as_deref(), cutoff_ms).map_err(napi_err)
}

/// Detect cp1252-in-UTF-8 double-encoding mojibake (`{ found, detail? }`).
#[napi]
pub fn has_double_encoding(text: String) -> napi::Result<Value> {
    inner_has_double_encoding(&text).map_err(napi_err)
}

/// Normalise a publisher name (NFD accent strip, `&` expansion, lowercase alphanumeric words).
#[napi]
pub fn normalise_publisher(publisher: String) -> String {
    inner_normalise_publisher(&publisher)
}

/// Extract normalised origin host from a URL, ignoring archive hosts.
#[napi]
pub fn origin_host(url: Option<String>) -> String {
    inner_origin_host(url.as_deref())
}

/// Count independent origin groups from JSON-encoded `EvidenceLike[]`, or `null` when none.
#[napi]
pub fn count_origins_json(evidence_json: Option<String>) -> napi::Result<Option<u32>> {
    inner_count_origins_json(evidence_json.as_deref()).map_err(napi_err)
}

/// Compute `{ restsOnOrigins, encyclopediaOnly }` using default encyclopedia origin rules.
#[napi]
pub fn rests_on_default(publishers: Vec<String>) -> napi::Result<Option<Value>> {
    inner_rests_on_default(&publishers).map_err(napi_err)
}

/// True when a review method claims primary/gazette verification without citing a matching source.
#[napi]
pub fn review_overclaims(
    vocabulary: Vec<String>,
    source_prefixes: Vec<String>,
    method: Option<String>,
    sources: Vec<String>,
) -> bool {
    inner_review_overclaims(vocabulary, source_prefixes, method.as_deref(), &sources)
}

/// True when `candidate` matches a built-in or deployment reviewer label (V23).
#[napi]
pub fn reviewer_label_matches(labels: Vec<String>, candidate: String) -> bool {
    inner_reviewer_label_matches(&labels, &candidate)
}

/// Run shared claim-envelope checks on one record JSON payload.
#[napi]
pub fn check_claim_envelope_json(
    kind: String,
    id: Option<String>,
    input_json: String,
    exceptions_json: Option<String>,
    texts_json: Option<String>,
) -> napi::Result<String> {
    inner_check_claim_envelope_json(
        &kind,
        id.as_deref(),
        &input_json,
        exceptions_json.as_deref(),
        texts_json.as_deref(),
    )
    .map_err(napi_err)
}

/// Validate a kernel kind (`source`, `question`, `hypothesis`, `verification`) against `literals_json`.
#[napi]
pub fn validate_kernel_kind_json(
    kind: String,
    record_json: String,
    literals_json: String,
) -> napi::Result<String> {
    inner_validate_kernel_kind_json(&kind, &record_json, &literals_json).map_err(napi_err)
}

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::path::Path;
    use std::time::Instant;

    const CUTOFF_MS: f64 = 1_780_272_000_000.0; // 2026-06-01T00:00:00Z

    fn parse(json: &str) -> Value {
        serde_json::from_str(json).expect("valid test JSON")
    }

    #[test]
    fn kernel_version_matches_kernel_crate() {
        let v = inner_kernel_version();
        assert!(!v.is_empty());
        assert_eq!(v, deepepisteme_kernel::kernel_version());
    }

    #[test]
    fn yaml_empty_and_scalar_edge_cases_match_yaml_1_2() {
        for empty in ["", "   \n\t ", "# comment only\n", "---\n", "---\n...\n", "null", "Null", "NULL", "~"] {
            assert_eq!(
                inner_parse_yaml_str(empty).expect("empty/null YAML"),
                Value::Null,
                "input={empty:?}"
            );
        }

        let doc = inner_parse_yaml_str(
            r#"
yes_word: yes
no_word: no
on_word: on
off_word: off
true_core: True
false_core: FALSE
leading_zero: 0755
underscore_str: 1_000
hex_lower: 0x1a
hex_upper: 0X1a
oct_lower: 0o17
oct_upper: 0O17
date_str: 2026-05-01
base: &b
  a: 1
sub:
  <<: *b
  c: 2
"#,
        )
        .expect("YAML 1.2 edge cases");

        assert_eq!(doc["yes_word"], json!("yes"));
        assert_eq!(doc["no_word"], json!("no"));
        assert_eq!(doc["on_word"], json!("on"));
        assert_eq!(doc["off_word"], json!("off"));
        assert_eq!(doc["true_core"], json!(true));
        assert_eq!(doc["false_core"], json!(false));
        assert_eq!(doc["leading_zero"].as_f64(), Some(755.0));
        assert_eq!(doc["underscore_str"], json!("1_000"));
        assert_eq!(doc["hex_lower"], json!(26));
        assert_eq!(doc["hex_upper"], json!("0X1a"));
        assert_eq!(doc["oct_lower"], json!(15));
        assert_eq!(doc["oct_upper"], json!("0O17"));
        assert_eq!(doc["date_str"], json!("2026-05-01"));
        assert_eq!(doc["sub"]["<<"], json!({ "a": 1 }));
        assert_eq!(doc["sub"]["c"], json!(2));

        // Duplicate keys and multi-document streams are rejected cleanly.
        assert!(inner_parse_yaml_str("a: 1\na: 2\n").is_err());
        assert!(inner_parse_yaml_str("a: 1\n---\nb: 2\n").is_err());
    }

    #[test]
    fn yaml_loads_ruritania_examples_and_batch_json() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples/ruritania/data");
        assert!(dir.is_dir(), "expected examples/ruritania/data at {}", dir.display());

        let mut paths = Vec::new();
        for entry in std::fs::read_dir(&dir).expect("read ruritania data dir") {
            let path = entry.expect("dir entry").path();
            if path.extension().and_then(|e| e.to_str()) == Some("yaml") {
                paths.push(path.to_string_lossy().into_owned());
            }
        }
        paths.sort();
        assert!(!paths.is_empty());

        let started = Instant::now();
        let mut total_records = 0usize;
        for path in &paths {
            let parsed = inner_load_yaml_file(path).expect("load ruritania yaml");
            assert!(
                parsed.is_array() || parsed.is_null(),
                "unexpected root shape in {path}"
            );
            if let Some(arr) = parsed.as_array() {
                total_records += arr.len();
            }
        }
        let single_elapsed = started.elapsed();

        let batch_started = Instant::now();
        let batch_json = inner_load_yaml_files_json(&paths).expect("batch load ruritania yaml");
        let batch_elapsed = batch_started.elapsed();
        assert_eq!(batch_json.len(), paths.len());

        eprintln!(
            "examples/ruritania/data/*.yaml ({} files, {} records): load_yaml_file={:.2?} load_yaml_files_json={:.2?}",
            paths.len(),
            total_records,
            single_elapsed,
            batch_elapsed
        );
    }

    #[test]
    fn yaml_loads_live_corpus_sources_readonly_with_timing() {
        let Some(corpus_dir) = std::env::var_os("DEEPEPISTEME_CORPUS_DIR") else {
            return;
        };
        let path = Path::new(&corpus_dir).join("data/sources.yaml");
        if !path.exists() {
            eprintln!("skipping live corpus YAML test: {} not present", path.display());
            return;
        }
        let path_str = path.to_string_lossy();
        let bytes = std::fs::metadata(&path).expect("stat sources.yaml").len();

        let started = Instant::now();
        let val = inner_load_yaml_file(&path_str).expect("load corpus sources.yaml");
        let elapsed = started.elapsed();

        let arr = val.as_array().expect("sources.yaml must parse to array");
        assert!(!arr.is_empty());
        eprintln!(
            "live corpus data/sources.yaml ({:.2} MB, {} records): serde_saphyr parse in {:.2?}",
            bytes as f64 / (1024.0 * 1024.0),
            arr.len(),
            elapsed
        );
    }

    #[test]
    fn canonical_project_hash_file_and_value_match_fixture() {
        let input = json!({
            "meta": {
                "generated": "2026-11-12T03:04:05.000Z",
                "jurisdiction": "Ruritania",
                "shippedKB": 412,
                "datasetKB": 233,
                "datasetHash": "not-the-real-one"
            },
            "people": [
                {
                    "id": "vodrik",
                    "name_en": "Aleks Vodrik",
                    "tagline": "Held the interior ministry through two constitutions",
                    "timeline": [{ "from": 1956, "to": 1961 }]
                },
                {
                    "id": "halbeck",
                    "name_en": "Mira Halbeck",
                    "tagline": "A judge who outlasted three governments",
                    "timeline": [{ "from": 1961, "to": 1974 }]
                }
            ],
            "institutions": [
                {
                    "id": "ministry-interior",
                    "name_en": "Ministry of the Interior",
                    "timeline": [{ "from": 1949, "to": 1980 }]
                }
            ]
        });
        let drops = vec![
            "people[].timeline".to_string(),
            "institutions[].timeline".to_string(),
            "meta.shippedKB".to_string(),
            "meta.datasetKB".to_string(),
        ];
        let input_str = input.to_string();
        let expected_hash = "6f871500a91f180c28af75b6c47b2da5be99ccd675993b03b23aa49dc605f90d";

        assert_eq!(
            inner_canonical_hash_json(&input_str, &drops).expect("hash json"),
            expected_hash
        );
        assert_eq!(
            inner_canonical_hash_value(&input, &drops).expect("hash value"),
            expected_hash
        );

        let projected = inner_canonical_project_json(&input_str, &drops).expect("project json");
        let parsed = parse(&projected);
        assert_eq!(parsed["meta"]["generated"], json!("1970-01-01T00:00:00.000Z"));
        assert_eq!(parsed["meta"]["datasetHash"], json!("not-the-real-one"));
        assert_eq!(parsed["people"][0].get("timeline"), None);

        let tmp = std::env::temp_dir().join(format!(
            "deepepisteme_napi_canonical_test_{}.json",
            std::process::id()
        ));
        std::fs::write(&tmp, &input_str).expect("write temp canonical file");
        let file_hash =
            inner_canonical_hash_file(&tmp.to_string_lossy(), &drops).expect("hash file");
        let _ = std::fs::remove_file(&tmp);
        assert_eq!(file_hash, expected_hash);

        assert!(inner_canonical_hash_json("{bad", &[]).is_err());
        assert!(inner_canonical_project_json("{}", &["meta..x".to_string()]).is_err());
        assert!(inner_canonical_hash_file("/nonexistent/deepepisteme/path.json", &[]).is_err());
    }

    #[test]
    fn resolve_batch_and_kernel_rules_work_with_both_camel_and_snake_register() {
        let input = json!({
            "time": {
                "floor": "1900-01-01",
                "cutoff": "2026-06-01",
                "beforeWindowYears": 8.0,
                "approxSlackDays": { "year": 365.0, "month": 92.0 }
            },
            "sources": [{ "id": "s-recent", "date": "2026-05-01" }],
            "claims": [{
                "kind": "position", "id": "pos-1",
                "confidence": "B", "verification": "unflagged"
            }],
            "dated": [{
                "kind": "position", "id": "pos-1",
                "start": "2022-03-15", "end": "ongoing",
                "settled": true, "sources": ["s-recent"]
            }],
            "register": {
                "sourceExceptions": [
                    ["person:live", { "rule": "no-source", "expires": "2026-12-01", "reason": "pending" }]
                ],
                "basisOverrides": {
                    "position:p:inferred>documented": { "reason": "direct record", "source": "s-recent" }
                }
            }
        })
        .to_string();

        let resolved = parse(&inner_resolve_batch_json(&input).expect("resolve batch"));
        assert_eq!(resolved["basis"], json!([["position:pos-1", "reported"]]));
        assert_eq!(resolved["intervals"][0][1]["status"], json!("ongoing"));
        assert_eq!(
            resolved["exceptions"]["emptySources"],
            json!(["person:live"])
        );
        assert_eq!(
            resolved["exceptions"]["basisOverrides"],
            json!(["position:p:inferred>documented"])
        );
        assert_eq!(resolved["findings"], json!([]));

        let ctx = json!({
            "records": {
                "source": [{ "id": "s-1", "tier": 2 }],
                "person": [
                    { "id": "p-1", "confidence": "B", "verification": "unflagged", "sources": [] },
                    { "id": "p-2", "confidence": "B", "verification": "unflagged", "sources": ["s-1"] }
                ]
            },
            "claimKinds": ["person"]
        })
        .to_string();
        let all = parse(&inner_run_kernel_rules_json(&ctx, None).expect("run all rules"));
        assert_eq!(all.as_array().map(Vec::len), Some(1));
        assert_eq!(all[0]["rule"], json!("V12"));

        let filter = vec!["V25".to_string()];
        let filtered =
            parse(&inner_run_kernel_rules_json(&ctx, Some(&filter)).expect("filtered rules"));
        assert_eq!(filtered, json!([]));
    }

    #[test]
    fn basis_and_predicates_match_kernel() {
        assert_eq!(
            inner_derive_basis("A", "unflagged", None).expect("A"),
            "documented"
        );
        assert_eq!(
            inner_derive_basis("C", "needs-primary-source", None).expect("C+nps"),
            "inferred"
        );
        assert_eq!(
            inner_derive_basis("D", "disputed", Some("documented")).expect("override"),
            "documented"
        );
        assert!(inner_derive_basis("Z", "unflagged", None).is_err());

        assert!(inner_is_basis_upgrade("documented", "reported").expect("upgrade"));
        assert!(!inner_is_basis_upgrade("reported", "documented").expect("downgrade"));
        assert!(inner_is_basis_upgrade("bad", "reported").is_err());

        assert!(inner_non_blank(Some("  x  "), None));
        assert!(!inner_non_blank(Some("   "), None));
        assert!(!inner_non_blank(None, None));
        assert!(inner_non_blank(Some("\u{1F600}"), Some(2)));

        assert!(inner_is_slug("person-1"));
        assert!(!inner_is_slug("Person_1"));
        assert!(inner_is_archive_snapshot(
            "https://web.archive.org/web/20260101000000/https://example.invalid/"
        ));
        assert!(!inner_is_archive_snapshot(
            "https://web.archive.org/web/2026/https://example.invalid/"
        ));
        assert!(inner_is_valid_date_token("~2026-04"));
        assert!(!inner_is_valid_date_token("2026-4-1"));
    }

    #[test]
    fn register_encoding_origins_and_review_helpers() {
        let reg_camel = json!({
            "sourceExceptions": [
                ["person:live", { "rule": "no-source", "expires": "2026-12-01", "reason": "pending" }],
                ["person:dead", { "rule": "no-source", "expires": "2026-01-01", "reason": "old" }]
            ],
            "basisOverrides": [
                ["position:p:inferred>documented", { "reason": "direct", "source": "s-1" }]
            ]
        })
        .to_string();
        let converted = parse(
            &inner_convert_register_json(Some(&reg_camel), CUTOFF_MS).expect("convert camel"),
        );
        assert_eq!(converted["emptySources"], json!(["person:live"]));
        assert_eq!(
            converted["basisOverrides"],
            json!(["position:p:inferred>documented"])
        );
        assert_eq!(converted["expired"][0]["key"], json!("person:dead"));
        assert!(inner_convert_register_json(None, f64::NAN).is_err());
        assert!(inner_convert_register_json(None, 1.5).is_err());

        let clean = inner_has_double_encoding("Créé à Âme").expect("clean encoding");
        assert_eq!(clean, json!({ "found": false }));
        let dirty =
            inner_has_double_encoding("Le caf\u{00C3}\u{00A9}").expect("mojibake encoding");
        assert_eq!(dirty["found"], json!(true));
        assert!(dirty["detail"].as_str().is_some());

        assert_eq!(
            inner_normalise_publisher("Tunis Afrique Presse (TAP)"),
            "tunis afrique presse tap"
        );
        assert_eq!(
            inner_origin_host(Some("https://WWW.Example.COM:443/a")),
            "example.com"
        );
        assert_eq!(
            inner_origin_host(Some("https://web.archive.org/web/2024/https://example.com/")),
            ""
        );

        let ev = json!([
            { "lineage": [{ "publisher": "Alpha", "url": "https://alpha.example/1" }] },
            { "lineage": [{ "publisher": "Beta", "url": "https://beta.example/1" }] }
        ])
        .to_string();
        assert_eq!(inner_count_origins_json(Some(&ev)).expect("origins"), Some(2));
        assert_eq!(inner_count_origins_json(None).expect("none"), None);

        assert_eq!(inner_rests_on_default(&[]).expect("empty rests_on"), None);
        assert_eq!(
            inner_rests_on_default(&["Wikipedia".into(), "Wikipédia (fr)".into()])
                .expect("wiki"),
            Some(json!({ "restsOnOrigins": 1, "encyclopediaOnly": true }))
        );

        assert!(inner_review_overclaims(
            vec!["JORT".into()],
            vec!["jort-".into()],
            Some("checked against the JORT text"),
            &["tier3-news".into()]
        ));
        assert!(!inner_review_overclaims(
            vec!["JORT".into()],
            vec!["jort-".into()],
            Some("checked against the JORT text"),
            &["jort-2024-1".into()]
        ));
        assert!(inner_reviewer_label_matches(
            &["Research pass YYYY-MM-DD".into()],
            "Research pass 2026-10-09"
        ));
        assert!(!inner_reviewer_label_matches(&[], "Jane Doe"));
    }

    #[test]
    fn alignment_verdict_and_span_helpers() {
        let slots = json!([
            { "slot": "holder", "verdict": "supported" },
            { "slot": "role", "verdict": "partly" }
        ])
        .to_string();
        assert_eq!(
            inner_derive_record_verdict_json(&slots).expect("verdict"),
            "\"partly\""
        );
        assert_eq!(
            inner_derive_record_verdict_json("[]").expect("empty"),
            "\"unreadable\""
        );
        assert_eq!(
            inner_derive_record_verdict_json(r#"["supported","contradicted"]"#).expect("strings"),
            "\"contradicted\""
        );
        assert!(inner_derive_record_verdict_json("{broken").is_err());
        assert!(inner_derive_record_verdict_json(r#"[{"verdict":"maybe"}]"#).is_err());

        let line = json!({
            "slots": [
                { "slot": "ok", "span": { "quote": "café", "startByte": 3, "endByte": 8 } },
                { "slot": "missing", "span": { "quote": "" } },
                { "slot": "bad", "span": { "quote": "x", "startByte": "0", "endByte": 1 } },
                { "slot": "none" }
            ]
        })
        .to_string();
        let capture = "Le café".as_bytes();
        let parsed = parse(&inner_check_alignment_span_json(&line, capture).expect("span"));
        assert_eq!(parsed["ok"], json!(false));
        assert_eq!(parsed["issues"].as_array().map(Vec::len), Some(2));
        assert_eq!(parsed["issues"][0]["code"], json!("missing-quote"));
        assert_eq!(parsed["issues"][1]["code"], json!("invalid-range"));
        assert_eq!(
            parsed["issues"][1]["message"],
            json!("slot \"bad\": invalid byte range [0, 1)")
        );

        let clean = json!({ "slots": [{ "slot": "ok", "span": { "quote": "café" } }] }).to_string();
        let clean_parsed =
            parse(&inner_check_alignment_span_json(&clean, capture).expect("clean span"));
        assert_eq!(clean_parsed["ok"], json!(true));
        assert_eq!(clean_parsed["issues"], json!([]));
        assert!(inner_check_alignment_span_json("{broken", capture).is_err());
    }

    #[test]
    fn kernel_rules_accept_alignment_evidence_context() {
        let ctx = json!({
            "records": {
                "source": [{ "id": "s-1", "tier": 2 }],
                "position": [{
                    "id": "p-1",
                    "sources": ["s-1"],
                    "independence": 2,
                    "evidence": [{ "lineage": [{ "publisher": "Wire News", "url": "https://wire.example/a" }] }],
                    "verification": "verified"
                }]
            },
            "claimKinds": ["position"],
            "independentOrigins": { "position:p-1": 1 },
            "alignments": [{
                "id": "a-1",
                "record": { "kind": "position", "id": "p-1" },
                "sourceId": "s-1",
                "captureHash": "abc",
                "datasetHash": "d",
                "modelId": "m",
                "rubricHash": "r",
                "evaluatedAt": "2026-11-12T03:04:05Z",
                "verdict": "contradicted",
                "slots": [{ "slot": "s", "verdict": "supported", "span": { "quote": "café", "startByte": 3, "endByte": 8 } }]
            }],
            "captures": { "abc": "4c6520636166c3a9" }
        })
        .to_string();
        let findings = parse(&inner_run_kernel_rules_json(&ctx, None).expect("rules"));
        let rules: Vec<&str> = findings
            .as_array()
            .expect("findings array")
            .iter()
            .map(|finding| finding["rule"].as_str().unwrap_or(""))
            .collect();
        assert_eq!(rules, vec!["V33", "V26", "V35"]);
        let v26 = &findings[1];
        assert_eq!(v26["severity"], json!("warning"));
        assert_eq!(
            v26["message"],
            json!("declared independence 2 exceeds computed independentOrigins 1 from evidence lineage (V26)")
        );
        // The V34 rule reads captures; here the bytes match, so V34 is silent.
        assert!(findings.as_array().unwrap().iter().all(|f| f["rule"] != json!("V34")));
    }

    #[test]
    fn claim_envelope_and_kernel_kinds_validate_cleanly() {
        let flagged = r#"{"confidence":"C","verification":"unflagged","sources":["s-1"]}"#;
        let issues = parse(
            &inner_check_claim_envelope_json("person", Some("p-1"), flagged, None, None)
                .expect("envelope"),
        );
        assert!(issues
            .as_array()
            .is_some_and(|list| list.iter().any(|i| i["rule"] == json!("V20"))));

        let literals = json!({
            "sourceLanguages": ["ar", "fr", "en"],
            "translatedLocales": ["fr"],
            "reviewerLabels": []
        })
        .to_string();
        let source = json!({
            "id": "s-1",
            "title": "A title",
            "publisher": "A publisher",
            "url": "https://example.invalid/a",
            "tier": 1
        })
        .to_string();
        let validated =
            parse(&inner_validate_kernel_kind_json("source", &source, &literals).expect("valid"));
        assert_eq!(validated["lang"], json!("en"));

        let broken = json!({ "id": "s-1" }).to_string();
        let err = inner_validate_kernel_kind_json("source", &broken, &literals)
            .expect_err("broken source");
        assert!(parse(&err).is_array());

        let unknown = inner_validate_kernel_kind_json("widget", "{}", &literals)
            .expect_err("unknown kind");
        assert!(unknown.contains("widget"));
    }
}
