//! Single-threaded `wasm-bindgen` bindings for the DeepEpisteme kernel.
//!
//! Universal fallback for Node, Cloudflare Workers and browsers: no threads,
//! no SharedArrayBuffer, no COOP/COEP headers required. There is no
//! filesystem I/O; every structured value crosses the boundary as a JSON
//! string and every failure is thrown to JS as a plain string
//! (`JsValue::from_str`).
//!
//! Each export is a thin wrapper over a pure `inner_*` function returning
//! `Result<_, String>`, so the full dispatch surface is unit-tested on the
//! native host with `cargo test -p deepepisteme-wasm`.

use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::Value;
use wasm_bindgen::prelude::*;

use deepepisteme_kernel::canonical;
use deepepisteme_kernel::core::alignment;
use deepepisteme_kernel::core::basis::{self, Basis, Confidence, Verification};
use deepepisteme_kernel::core::envelope::{self, ClaimEnvelopeInput, EnvelopeTexts};
use deepepisteme_kernel::core::rules;
use deepepisteme_kernel::encoding;
use deepepisteme_kernel::evidence;
use deepepisteme_kernel::exceptions::{self, ConvertedExceptions, ExceptionRegister};
use deepepisteme_kernel::kinds;
use deepepisteme_kernel::origins;
use deepepisteme_kernel::pipeline;
use deepepisteme_kernel::review;

// ---------------------------------------------------------------------------
// JSON helpers (pure, panic-free)
// ---------------------------------------------------------------------------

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

fn parse_string_array(json: &str, what: &str) -> Result<Vec<String>, String> {
    parse_json(json, what)
}

fn parse_optional_string_array(
    json: Option<&str>,
    what: &str,
) -> Result<Option<Vec<String>>, String> {
    parse_optional_json(json, what)
}

fn to_json<T: Serialize>(value: &T) -> Result<String, String> {
    serde_json::to_string(value).map_err(|error| format!("failed to serialize result: {error}"))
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

/// JS truthiness for a `review` field, as in the parity runner:
/// `if (!record.review)` with arrays and objects always truthy.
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
// Inner dispatchers (native-testable)
// ---------------------------------------------------------------------------

fn inner_kernel_version() -> String {
    deepepisteme_kernel::kernel_version().to_string()
}

fn inner_canonical_project_json(json: &str, drops_json: &str) -> Result<String, String> {
    let drops = parse_string_array(drops_json, "canonical drops")?;
    let drop_refs: Vec<&str> = drops.iter().map(String::as_str).collect();
    canonical::project_json_str(json, &drop_refs).map_err(|error| error.to_string())
}

fn inner_canonical_hash_json(json: &str, drops_json: &str) -> Result<String, String> {
    let drops = parse_string_array(drops_json, "canonical drops")?;
    let drop_refs: Vec<&str> = drops.iter().map(String::as_str).collect();
    canonical::hash_json_str(json, &drop_refs).map_err(|error| error.to_string())
}

fn inner_resolve_batch_json(input_json: &str) -> Result<String, String> {
    let input: pipeline::ResolveBatchInput =
        parse_json(input_json, "resolve batch input")?;
    let output =
        pipeline::resolve_batch(&input).map_err(|error| error.to_string())?;
    to_json(&output)
}

fn inner_run_kernel_rules_json(
    ctx_json: &str,
    only_json: Option<&str>,
) -> Result<String, String> {
    let ctx: rules::RuleContextInput = parse_json(ctx_json, "rule context")?;
    let only = parse_optional_string_array(only_json, "rule filter")?;
    let findings = rules::run_kernel_rules(&ctx, only.as_deref());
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
    let register: Option<ExceptionRegister> =
        parse_optional_json(register_json, "exception register")?;
    let cutoff = parse_cutoff_ms(cutoff_ms)?;
    to_json(&exceptions::convert_register(register.as_ref(), cutoff))
}

fn inner_has_double_encoding_json(text: &str) -> Result<String, String> {
    to_json(&encoding::has_double_encoding(text))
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
    Ok(origins::count_origins(evidence.as_deref())
        .map(|count| u32::try_from(count).unwrap_or(u32::MAX)))
}

fn inner_rests_on_default_json(publishers_json: &str) -> Result<Option<String>, String> {
    let publishers = parse_string_array(publishers_json, "publishers")?;
    let refs: Vec<&str> = publishers.iter().map(String::as_str).collect();
    match origins::rests_on_default(&refs) {
        Some(result) => Ok(Some(to_json(&result)?)),
        None => Ok(None),
    }
}

fn inner_review_overclaims_json(
    gazette_json: &str,
    method: Option<&str>,
    sources_json: &str,
) -> Result<bool, String> {
    let gazette: review::GazetteVocabulary = parse_json(gazette_json, "gazette vocabulary")?;
    let sources = parse_string_array(sources_json, "sources")?;
    Ok(review::review_overclaims(&gazette, method, &sources))
}

fn inner_reviewer_label_matches_json(
    labels_json: &str,
    candidate: &str,
) -> Result<bool, String> {
    let labels = parse_string_array(labels_json, "reviewer labels")?;
    Ok(review::reviewer_label_matches(&labels, candidate))
}

/// Wire shape of the envelope `input_json`: a claim record (snake_case field
/// names, `sources` array, `review` object) or the decomposed camelCase
/// variant (`sourcesLen`, `hasReview`). Unknown fields are ignored, so a
/// whole record may be passed. Missing `confidence`/`verification` take the
/// schema defaults (B / unflagged).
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

fn inner_check_claim_envelope_json(
    kind: &str,
    id: Option<&str>,
    input_json: &str,
    exceptions_json: Option<&str>,
    texts_json: Option<&str>,
) -> Result<String, String> {
    let wire: EnvelopeInputWire = parse_json(input_json, "envelope input")?;
    let exceptions: Option<ConvertedExceptions> =
        parse_optional_json(exceptions_json, "exceptions")?;
    let texts: Option<EnvelopeTexts> = parse_optional_json(texts_json, "envelope texts")?;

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

/// On success: the validated record JSON (defaults applied). On validation
/// failure: `Err` carrying the JSON-encoded issue list. An unknown kind is
/// an `Err` naming the kind.
fn inner_validate_kernel_kind_json(
    kind: &str,
    record_json: &str,
    literals_json: &str,
) -> Result<String, String> {
    let record: Value = parse_json(record_json, "record")?;
    let literals: kinds::KindLiterals = parse_json(literals_json, "kind literals")?;
    match kinds::validate_kernel_kind(kind, &record, &literals) {
        Some(Ok(value)) => to_json(&value),
        Some(Err(issues)) => Err(to_json(&issues)?),
        None => Err(format!("unknown kernel kind \"{kind}\"")),
    }
}

// ---------------------------------------------------------------------------
// wasm-bindgen entrypoints (thin wrappers over the inner dispatchers)
// ---------------------------------------------------------------------------

#[wasm_bindgen]
pub fn kernel_version() -> String {
    inner_kernel_version()
}

#[wasm_bindgen]
pub fn canonical_project_json(json: &str, drops_json: &str) -> Result<String, JsValue> {
    inner_canonical_project_json(json, drops_json).map_err(|err| JsValue::from_str(&err))
}

#[wasm_bindgen]
pub fn canonical_hash_json(json: &str, drops_json: &str) -> Result<String, JsValue> {
    inner_canonical_hash_json(json, drops_json).map_err(|err| JsValue::from_str(&err))
}

#[wasm_bindgen]
pub fn resolve_batch_json(input_json: &str) -> Result<String, JsValue> {
    inner_resolve_batch_json(input_json).map_err(|err| JsValue::from_str(&err))
}

#[wasm_bindgen]
pub fn run_kernel_rules_json(
    ctx_json: &str,
    only_json: Option<String>,
) -> Result<String, JsValue> {
    inner_run_kernel_rules_json(ctx_json, only_json.as_deref())
        .map_err(|err| JsValue::from_str(&err))
}

#[wasm_bindgen]
pub fn derive_record_verdict_json(slots_json: &str) -> Result<String, JsValue> {
    inner_derive_record_verdict_json(slots_json).map_err(|err| JsValue::from_str(&err))
}

#[wasm_bindgen]
pub fn check_alignment_span_json(
    alignment_json: &str,
    capture_bytes: &[u8],
) -> Result<String, JsValue> {
    inner_check_alignment_span_json(alignment_json, capture_bytes)
        .map_err(|err| JsValue::from_str(&err))
}

#[wasm_bindgen]
pub fn derive_basis(
    confidence: &str,
    verification: &str,
    explicit: Option<String>,
) -> Result<String, JsValue> {
    inner_derive_basis(confidence, verification, explicit.as_deref())
        .map_err(|err| JsValue::from_str(&err))
}

#[wasm_bindgen]
pub fn is_basis_upgrade(authored: &str, derived: &str) -> Result<bool, JsValue> {
    inner_is_basis_upgrade(authored, derived).map_err(|err| JsValue::from_str(&err))
}

#[wasm_bindgen]
pub fn non_blank(value: Option<String>, min: Option<u32>) -> bool {
    inner_non_blank(value.as_deref(), min)
}

#[wasm_bindgen]
pub fn is_slug(value: &str) -> bool {
    inner_is_slug(value)
}

#[wasm_bindgen]
pub fn is_archive_snapshot(url: &str) -> bool {
    inner_is_archive_snapshot(url)
}

#[wasm_bindgen]
pub fn is_valid_date_token(token: &str) -> bool {
    inner_is_valid_date_token(token)
}

#[wasm_bindgen]
pub fn convert_register_json(
    register_json: Option<String>,
    cutoff_ms: f64,
) -> Result<String, JsValue> {
    inner_convert_register_json(register_json.as_deref(), cutoff_ms)
        .map_err(|err| JsValue::from_str(&err))
}

#[wasm_bindgen]
pub fn has_double_encoding_json(text: &str) -> Result<String, JsValue> {
    inner_has_double_encoding_json(text).map_err(|err| JsValue::from_str(&err))
}

#[wasm_bindgen]
pub fn normalise_publisher(publisher: &str) -> String {
    inner_normalise_publisher(publisher)
}

#[wasm_bindgen]
pub fn origin_host(url: Option<String>) -> String {
    inner_origin_host(url.as_deref())
}

#[wasm_bindgen]
pub fn count_origins_json(evidence_json: Option<String>) -> Result<Option<u32>, JsValue> {
    inner_count_origins_json(evidence_json.as_deref()).map_err(|err| JsValue::from_str(&err))
}

#[wasm_bindgen]
pub fn rests_on_default_json(publishers_json: &str) -> Result<Option<String>, JsValue> {
    inner_rests_on_default_json(publishers_json).map_err(|err| JsValue::from_str(&err))
}

#[wasm_bindgen]
pub fn review_overclaims_json(
    gazette_json: &str,
    method: Option<String>,
    sources_json: &str,
) -> Result<bool, JsValue> {
    inner_review_overclaims_json(gazette_json, method.as_deref(), sources_json)
        .map_err(|err| JsValue::from_str(&err))
}

#[wasm_bindgen]
pub fn reviewer_label_matches_json(
    labels_json: &str,
    candidate: &str,
) -> Result<bool, JsValue> {
    inner_reviewer_label_matches_json(labels_json, candidate)
        .map_err(|err| JsValue::from_str(&err))
}

#[wasm_bindgen]
pub fn check_claim_envelope_json(
    kind: &str,
    id: Option<String>,
    input_json: &str,
    exceptions_json: Option<String>,
    texts_json: Option<String>,
) -> Result<String, JsValue> {
    inner_check_claim_envelope_json(
        kind,
        id.as_deref(),
        input_json,
        exceptions_json.as_deref(),
        texts_json.as_deref(),
    )
    .map_err(|err| JsValue::from_str(&err))
}

#[wasm_bindgen]
pub fn validate_kernel_kind_json(
    kind: &str,
    record_json: &str,
    literals_json: &str,
) -> Result<String, JsValue> {
    inner_validate_kernel_kind_json(kind, record_json, literals_json)
        .map_err(|err| JsValue::from_str(&err))
}

// ---------------------------------------------------------------------------
// Tests (native host): every inner dispatcher, happy path and error path
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// 2026-06-01T00:00:00Z in epoch milliseconds.
    const CUTOFF_MS: f64 = 1_780_272_000_000.0;

    fn value(json: &str) -> Value {
        serde_json::from_str(json).expect("test JSON must parse")
    }

    #[test]
    fn kernel_version_is_non_empty() {
        assert_eq!(inner_kernel_version(), deepepisteme_kernel::kernel_version());
        assert!(!inner_kernel_version().is_empty());
    }

    #[test]
    fn canonical_project_sorts_keys_and_drops_paths() {
        let projected = inner_canonical_project_json(r#"{"b":1,"a":2}"#, "[]").expect("project");
        assert_eq!(projected, "{\n  \"a\": 2,\n  \"b\": 1\n}\n");

        let input = json!({
            "meta": { "generated": "x", "shippedKB": 412 },
            "people": [{ "id": "a", "timeline": [{ "from": 1956 }] }],
        })
        .to_string();
        let projected = inner_canonical_project_json(&input, r#"["people[].timeline"]"#)
            .expect("project with drops");
        let parsed = value(&projected);
        assert_eq!(parsed["people"][0].get("timeline"), None);
        assert_eq!(parsed["meta"]["shippedKB"], json!(412));
        // The canonical projection pins meta.generated to the fixed stamp.
        assert_eq!(parsed["meta"]["generated"], json!("1970-01-01T00:00:00.000Z"));
    }

    #[test]
    fn canonical_hash_matches_kernel_fixture_and_rejects_bad_input() {
        let input = json!({
            "meta": {
                "generated": "2026-11-12T03:04:05.000Z",
                "jurisdiction": "Ruritania",
                "shippedKB": 412,
                "datasetKB": 233,
                "datasetHash": "not-the-real-one"
            },
            "people": [
                { "id": "vodrik", "name_en": "Aleks Vodrik",
                  "tagline": "Held the interior ministry through two constitutions",
                  "timeline": [{ "from": 1956, "to": 1961 }] },
                { "id": "halbeck", "name_en": "Mira Halbeck",
                  "tagline": "A judge who outlasted three governments",
                  "timeline": [{ "from": 1961, "to": 1974 }] }
            ],
            "institutions": [
                { "id": "ministry-interior", "name_en": "Ministry of the Interior",
                  "timeline": [{ "from": 1949, "to": 1980 }] }
            ]
        })
        .to_string();
        let drops = r#"["people[].timeline","institutions[].timeline","meta.shippedKB","meta.datasetKB"]"#;
        let hash = inner_canonical_hash_json(&input, drops).expect("hash");
        assert_eq!(hash, "6f871500a91f180c28af75b6c47b2da5be99ccd675993b03b23aa49dc605f90d");

        assert!(inner_canonical_hash_json("{not json", "[]").is_err());
        assert!(inner_canonical_project_json("{}", "{}").is_err());
        assert!(inner_canonical_project_json("{}", r#"[1]"#).is_err());
        assert!(inner_canonical_project_json("{}", r#"["meta..x"]"#).is_err());
    }

    #[test]
    fn resolve_batch_json_resolves_basis_and_intervals() {
        let input = json!({
            "time": {
                "floor": "1900-01-01", "cutoff": "2026-06-01",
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
            }]
        })
        .to_string();
        let output = inner_resolve_batch_json(&input).expect("resolve");
        let parsed = value(&output);
        assert_eq!(parsed["basis"], json!([["position:pos-1", "reported"]]));
        assert_eq!(parsed["intervals"][0][0], json!("position:pos-1"));
        assert_eq!(parsed["intervals"][0][1]["status"], json!("ongoing"));
        assert_eq!(parsed["findings"], json!([]));
    }

    #[test]
    fn alignment_verdict_and_span_helpers() {
        let slots = json!([
            { "slot": "holder", "verdict": "supported" },
            { "slot": "role", "verdict": "supported" }
        ])
        .to_string();
        assert_eq!(
            inner_derive_record_verdict_json(&slots).expect("verdict"),
            "\"supported\""
        );
        assert_eq!(
            inner_derive_record_verdict_json("[]").expect("empty"),
            "\"unreadable\""
        );
        assert_eq!(
            inner_derive_record_verdict_json(r#"["partly","unreadable"]"#).expect("strings"),
            "\"partly\""
        );
        assert!(inner_derive_record_verdict_json("{broken").is_err());
        assert!(inner_derive_record_verdict_json(r#"[{"verdict":"maybe"}]"#).is_err());

        let line = json!({
            "slots": [
                { "slot": "ok", "span": { "quote": "café", "startByte": 3, "endByte": 8 } },
                { "slot": "empty", "span": { "quote": "" } },
                { "slot": "missing", "span": { "quote": "not here" } },
                { "slot": "none" }
            ]
        })
        .to_string();
        let capture = "Le café".as_bytes();
        let parsed = value(&inner_check_alignment_span_json(&line, capture).expect("span"));
        assert_eq!(parsed["ok"], json!(false));
        assert_eq!(parsed["issues"].as_array().map(Vec::len), Some(2));
        assert_eq!(parsed["issues"][0]["code"], json!("missing-quote"));
        assert_eq!(parsed["issues"][1]["code"], json!("quote-not-found"));

        let clean = json!({ "slots": [{ "slot": "ok", "span": { "quote": "café" } }] }).to_string();
        let clean_parsed =
            value(&inner_check_alignment_span_json(&clean, capture).expect("clean span"));
        assert_eq!(clean_parsed["ok"], json!(true));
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
                    "verification": "verified",
                    "evidence": [{ "lineage": [{ "publisher": "Alpha News", "url": "https://alpha.example/a" }] }],
                    "source_relation": "corroborated-report"
                }]
            },
            "claimKinds": ["position"],
            "alignments": [{
                "id": "a-1",
                "record": { "kind": "position", "id": "p-1" },
                "sourceId": "s-1",
                "captureHash": "missing",
                "datasetHash": "d",
                "modelId": "m",
                "rubricHash": "r",
                "evaluatedAt": "2026-11-12T03:04:05Z",
                "verdict": "contradicted",
                "slots": [{
                    "slot": "s",
                    "verdict": "contradicted",
                    "span": { "quote": "x", "startByte": 0, "endByte": 1 }
                }]
            }]
        })
        .to_string();
        let findings = value(&inner_run_kernel_rules_json(&ctx, None).expect("rules"));
        let rules: Vec<&str> = findings
            .as_array()
            .expect("findings array")
            .iter()
            .map(|finding| finding["rule"].as_str().unwrap_or(""))
            .collect();
        assert_eq!(rules, vec!["V33", "V26", "V34", "V35"]);
        assert_eq!(
            findings[1]["message"],
            json!("source_relation \"corroborated-report\" collapses to 1 independent origin(s) from evidence lineage (V26)")
        );
        assert_eq!(
            findings[2]["message"],
            json!("alignment a-1: capture missing not provided for span verification (V34)")
        );
        assert_eq!(
            findings[3]["message"],
            json!("alignment a-1 (s-1) contradicts record on slot(s) s; flagged for human review (V35)")
        );
    }

    #[test]
    fn resolve_batch_json_rejects_bad_input() {
        assert!(inner_resolve_batch_json("{broken").is_err());
        let bad_floor = json!({
            "time": {
                "floor": "1900", "cutoff": "2026-06-01",
                "beforeWindowYears": 8.0,
                "approxSlackDays": { "year": 365.0, "month": 92.0 }
            }
        })
        .to_string();
        let err = inner_resolve_batch_json(&bad_floor).expect_err("floor must be day precision");
        assert!(err.contains("day-precision"), "{err}");
    }

    #[test]
    fn run_kernel_rules_json_flags_missing_sources_and_honours_filter() {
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
        let all = inner_run_kernel_rules_json(&ctx, None).expect("rules");
        let findings = value(&all);
        assert_eq!(findings.as_array().map(Vec::len), Some(1));
        assert_eq!(findings[0]["rule"], json!("V12"));
        assert_eq!(findings[0]["record"]["id"], json!("p-1"));

        let filtered = inner_run_kernel_rules_json(&ctx, Some(r#"["V25"]"#)).expect("filtered");
        assert_eq!(value(&filtered), json!([]));

        let null_filter = inner_run_kernel_rules_json(&ctx, Some("null")).expect("null filter");
        assert_eq!(value(&null_filter), findings);

        assert!(inner_run_kernel_rules_json("{broken", None).is_err());
        assert!(inner_run_kernel_rules_json(&ctx, Some("{}")).is_err());
    }

    #[test]
    fn derive_basis_json_table_and_errors() {
        assert_eq!(
            inner_derive_basis("A", "unflagged", None).expect("A"),
            "documented"
        );
        assert_eq!(
            inner_derive_basis("D", "verified", None).expect("D"),
            "unsubstantiated"
        );
        assert_eq!(
            inner_derive_basis("C", "needs-primary-source", None).expect("C+nps"),
            "inferred"
        );
        assert_eq!(
            inner_derive_basis("C", "unflagged", None).expect("C"),
            "reported"
        );
        // Explicit basis always wins.
        assert_eq!(
            inner_derive_basis("D", "disputed", Some("documented")).expect("explicit"),
            "documented"
        );
        assert!(inner_derive_basis("Z", "unflagged", None).is_err());
        assert!(inner_derive_basis("A", "sometimes", None).is_err());
        assert!(inner_derive_basis("A", "unflagged", Some("certain")).is_err());
    }

    #[test]
    fn is_basis_upgrade_json() {
        assert!(inner_is_basis_upgrade("documented", "reported").expect("upgrade"));
        assert!(inner_is_basis_upgrade("inferred", "unsubstantiated").expect("upgrade"));
        assert!(!inner_is_basis_upgrade("reported", "documented").expect("downgrade"));
        assert!(!inner_is_basis_upgrade("reported", "reported").expect("equal"));
        assert!(inner_is_basis_upgrade("Documented", "reported").is_err());
        assert!(inner_is_basis_upgrade("documented", "verified").is_err());
    }

    #[test]
    fn non_blank_json_defaults_to_min_one() {
        assert!(inner_non_blank(Some("  claim  "), None));
        assert!(inner_non_blank(Some("ab"), Some(2)));
        assert!(!inner_non_blank(Some("ab"), Some(3)));
        // Length counts UTF-16 code units, like JS String.length.
        assert!(inner_non_blank(Some("\u{1F600}"), Some(2)));
        assert!(!inner_non_blank(Some("   "), None));
        assert!(!inner_non_blank(None, None));
        // A zero minimum is satisfied even by the empty string.
        assert!(inner_non_blank(Some(""), Some(0)));
    }

    #[test]
    fn slug_archive_and_date_token_predicates() {
        assert!(inner_is_slug("abc-1"));
        assert!(inner_is_slug("0abc"));
        assert!(!inner_is_slug(""));
        assert!(!inner_is_slug("-abc"));
        assert!(!inner_is_slug("Abc"));
        assert!(!inner_is_slug("a b"));

        assert!(inner_is_archive_snapshot("https://example.com/story"));
        assert!(inner_is_archive_snapshot(
            "https://web.archive.org/web/20260101000000/https://example.com/"
        ));
        assert!(!inner_is_archive_snapshot(
            "https://web.archive.org/web/2024/https://example.com/"
        ));
        assert!(!inner_is_archive_snapshot(
            "https://web.archive.org/web/20260101000000evil!"
        ));

        assert!(inner_is_valid_date_token("2026"));
        assert!(inner_is_valid_date_token("~2026-01"));
        assert!(inner_is_valid_date_token("<=2026-01-31"));
        assert!(inner_is_valid_date_token("verified:2026-01-31"));
        assert!(inner_is_valid_date_token("ongoing"));
        assert!(inner_is_valid_date_token("?"));
        // Shape only: impossible months still match the token grammar.
        assert!(inner_is_valid_date_token("2026-13-45"));
        assert!(!inner_is_valid_date_token("2026-1-1"));
        assert!(!inner_is_valid_date_token("garbage"));
    }

    #[test]
    fn convert_register_json_live_and_expired_entries() {
        let register = json!({
            "source_exceptions": [
                ["position:live", { "rule": "no-source", "expires": "2026-12-01", "reason": "in progress" }],
                ["position:dead", { "rule": "no-source", "expires": "2026-01-01", "reason": "too old" }]
            ],
            "basis_overrides": [
                ["position:p:inferred>documented", { "reason": "documented directly", "source": "s-1" }]
            ]
        })
        .to_string();
        let converted = inner_convert_register_json(Some(&register), CUTOFF_MS).expect("convert");
        let parsed = value(&converted);
        assert_eq!(parsed["emptySources"], json!(["position:live"]));
        assert_eq!(
            parsed["basisOverrides"],
            json!(["position:p:inferred>documented"])
        );
        assert_eq!(parsed["expired"].as_array().map(Vec::len), Some(1));
        assert_eq!(parsed["expired"][0]["key"], json!("position:dead"));
        assert_eq!(parsed["expired"][0]["findingRule"], json!("V12"));

        // Absent register converts to the empty register.
        let empty = inner_convert_register_json(None, CUTOFF_MS).expect("empty");
        assert_eq!(value(&empty)["emptySources"], json!([]));
        let null = inner_convert_register_json(Some("null"), CUTOFF_MS).expect("null");
        assert_eq!(value(&null)["expired"], json!([]));

        assert!(inner_convert_register_json(Some("{broken"), CUTOFF_MS).is_err());
        assert!(inner_convert_register_json(None, f64::NAN).is_err());
        assert!(inner_convert_register_json(None, f64::INFINITY).is_err());
        assert!(inner_convert_register_json(None, 1.5).is_err());
        assert!(inner_convert_register_json(None, 1e30).is_err());
    }

    #[test]
    fn has_double_encoding_json_reports_found_and_clean() {
        let mojibake = inner_has_double_encoding_json("Le caf\u{00C3}\u{00A9} est ferm\u{00C3}\u{00A9}.")
            .expect("mojibake");
        let parsed = value(&mojibake);
        assert_eq!(parsed["found"], json!(true));
        assert!(parsed["detail"].as_str().is_some_and(|d| d.contains("d\u{00E9}codes")
            || d.contains("\u{00E9}")));

        let clean = inner_has_double_encoding_json("The quick brown fox.").expect("clean");
        let parsed = value(&clean);
        assert_eq!(parsed["found"], json!(false));
        assert_eq!(parsed.get("detail"), None);
    }

    #[test]
    fn normalise_publisher_and_origin_host() {
        assert_eq!(
            inner_normalise_publisher("Tunis Afrique Presse (TAP)"),
            "tunis afrique presse tap"
        );
        assert_eq!(inner_normalise_publisher("Wikip\u{00E9}dia"), "wikipedia");
        assert_eq!(
            inner_normalise_publisher("Research & Policy!"),
            "research and policy"
        );

        assert_eq!(inner_origin_host(None), "");
        assert_eq!(inner_origin_host(Some("")), "");
        assert_eq!(
            inner_origin_host(Some("https://WWW.Example.COM:443/Path")),
            "example.com"
        );
        assert_eq!(
            inner_origin_host(Some("https://example.com:8443/x")),
            "example.com:8443"
        );
        assert_eq!(
            inner_origin_host(Some("https://web.archive.org/web/2024/https://example.com/")),
            ""
        );
    }

    #[test]
    fn count_origins_json_counts_independent_first_steps() {
        assert_eq!(inner_count_origins_json(None).expect("none"), None);
        assert_eq!(inner_count_origins_json(Some("null")).expect("null"), None);
        assert_eq!(inner_count_origins_json(Some("[]")).expect("empty"), None);

        let evidence = json!([
            { "lineage": [{ "publisher": "Alpha News", "url": "https://alpha.example/1" }] },
            { "lineage": [{ "publisher": "alpha news", "url": "https://alpha.example/2" }] },
            { "lineage": [{ "publisher": "Beta News", "url": "https://beta.example/1" }] },
            { "lineage": null }
        ])
        .to_string();
        assert_eq!(
            inner_count_origins_json(Some(&evidence)).expect("count"),
            Some(2)
        );
        assert!(inner_count_origins_json(Some("{broken")).is_err());
        assert!(inner_count_origins_json(Some("{}")).is_err());
    }

    #[test]
    fn rests_on_default_json_collapses_encyclopedias() {
        assert_eq!(inner_rests_on_default_json("[]").expect("empty"), None);
        let one = inner_rests_on_default_json(r#"["Wikipedia","Wikipédia (fr)"]"#)
            .expect("wiki")
            .expect("some");
        let parsed = value(&one);
        assert_eq!(parsed["restsOnOrigins"], json!(1));
        assert_eq!(parsed["encyclopediaOnly"], json!(true));

        let mixed = inner_rests_on_default_json(r#"["Wikipedia","Reuters"]"#)
            .expect("mixed")
            .expect("some");
        let parsed = value(&mixed);
        assert_eq!(parsed["restsOnOrigins"], json!(2));
        assert_eq!(parsed["encyclopediaOnly"], json!(false));

        assert!(inner_rests_on_default_json("{}").is_err());
    }

    #[test]
    fn review_overclaims_json() {
        let gazette = r#"{"vocabulary":["JORT","gazette"],"sourcePrefixes":["jort-"]}"#;
        let method = "checked directly against the JORT decree text";
        assert!(
            inner_review_overclaims_json(gazette, Some(method), r#"["tier3-article"]"#)
                .expect("overclaim")
        );
        assert!(
            !inner_review_overclaims_json(gazette, Some(method), r#"["jort-2020-123"]"#)
                .expect("answered")
        );
        assert!(
            !inner_review_overclaims_json(gazette, None, r#"[]"#).expect("no method")
        );
        assert!(
            !inner_review_overclaims_json(
                gazette,
                Some("NOT verified against a JORT decree"),
                "[]"
            )
            .expect("disclaimer")
        );
        assert!(inner_review_overclaims_json("{broken", None, "[]").is_err());
        assert!(inner_review_overclaims_json(gazette, None, "{}").is_err());
    }

    #[test]
    fn reviewer_label_matches_json() {
        let labels = r#"["Research pass YYYY-MM-DD","Gazette verification pass"]"#;
        assert!(
            inner_reviewer_label_matches_json(labels, "Research pass 2026-10-09")
                .expect("dated pass")
        );
        assert!(
            inner_reviewer_label_matches_json(labels, "Gazette verification pass")
                .expect("fixed pass")
        );
        assert!(inner_reviewer_label_matches_json(labels, "maintainer").expect("builtin"));
        assert!(inner_reviewer_label_matches_json(labels, "reviewer-12").expect("numbered"));
        assert!(!inner_reviewer_label_matches_json(labels, "Jane Doe").expect("outsider"));
        assert!(inner_reviewer_label_matches_json("{broken", "maintainer").is_err());
    }

    #[test]
    fn check_claim_envelope_json_clean_and_flagged_records() {
        // Clean grade-B record citing a source: no issues.
        let clean = r#"{"confidence":"B","verification":"unflagged","sources":["s-1"]}"#;
        let out =
            inner_check_claim_envelope_json("person", Some("p-1"), clean, None, None)
                .expect("clean");
        assert_eq!(value(&out), json!([]));

        // Grade C without attribution: V20.
        let flagged = r#"{"confidence":"C","verification":"unflagged","sources":["s-1"]}"#;
        let out =
            inner_check_claim_envelope_json("person", Some("p-1"), flagged, None, None)
                .expect("flagged");
        let issues = value(&out);
        assert!(!issues.as_array().is_some_and(Vec::is_empty));
        assert!(issues
            .as_array()
            .is_some_and(|list| list.iter().any(|i| i["rule"] == json!("V20"))));

        // Snake_case records with a decomposed sourcesLen also work.
        let decomposed =
            r#"{"confidence":"B","verification":"unflagged","sources_len":1}"#;
        let out =
            inner_check_claim_envelope_json("person", Some("p-1"), decomposed, None, None)
                .expect("decomposed");
        assert_eq!(value(&out), json!([]));
    }

    #[test]
    fn check_claim_envelope_json_exceptions_excuse_missing_source() {
        let bare = r#"{"confidence":"B","verification":"unflagged","sources":[]}"#;
        let out = inner_check_claim_envelope_json("person", Some("p-1"), bare, None, None)
            .expect("bare");
        let issues = value(&out);
        assert!(issues
            .as_array()
            .is_some_and(|list| list.iter().any(|i| i["rule"] == json!("V12"))));

        let exceptions = json!({
            "emptySources": ["person:p-1"],
            "basisOverrides": [],
            "gradeAPrimary": [],
            "expired": []
        })
        .to_string();
        let out = inner_check_claim_envelope_json(
            "person",
            Some("p-1"),
            bare,
            Some(&exceptions),
            None,
        )
        .expect("excepted");
        assert_eq!(value(&out), json!([]));

        assert!(inner_check_claim_envelope_json("person", None, "{broken", None, None).is_err());
        assert!(
            inner_check_claim_envelope_json("person", None, bare, Some("{broken"), None).is_err()
        );
        assert!(
            inner_check_claim_envelope_json("person", None, bare, None, Some("{broken")).is_err()
        );
    }

    #[test]
    fn validate_kernel_kind_json_source_record() {
        let literals = json!({
            "sourceLanguages": ["ar", "fr", "en"],
            "translatedLocales": ["fr"],
            "reviewerLabels": []
        })
        .to_string();
        let record = json!({
            "id": "s-1",
            "title": "A title",
            "publisher": "A publisher",
            "url": "https://example.invalid/a",
            "tier": 1
        })
        .to_string();
        let out = inner_validate_kernel_kind_json("source", &record, &literals).expect("valid");
        let parsed = value(&out);
        assert_eq!(parsed["id"], json!("s-1"));
        // Defaults are applied to the returned value.
        assert_eq!(parsed["lang"], json!("en"));

        // A record missing a required field fails, carrying the issue list.
        let broken = json!({ "id": "s-1", "publisher": "A publisher",
            "url": "https://example.invalid/a", "tier": 1 })
        .to_string();
        let err = inner_validate_kernel_kind_json("source", &broken, &literals)
            .expect_err("missing title must fail");
        let issues = value(&err);
        assert!(issues
            .as_array()
            .is_some_and(|list| list.iter().any(|i| {
                i["message"].as_str().is_some_and(|m| m.contains("title"))
            })));

        // Kinds the kernel does not own are an explicit error, not silence.
        let err = inner_validate_kernel_kind_json("widget", "{}", &literals)
            .expect_err("unknown kind must fail");
        assert!(err.contains("widget"), "{err}");

        assert!(inner_validate_kernel_kind_json("source", "{broken", &literals).is_err());
        assert!(inner_validate_kernel_kind_json("source", "{}", "{broken").is_err());
    }
}
