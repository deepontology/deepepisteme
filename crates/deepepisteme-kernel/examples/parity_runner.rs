//! NDJSON parity runner for the TypeScript-vs-Rust differential harness.
//!
//! Reads one JSON request object per line from stdin, dispatches it to the
//! kernel, and writes exactly one JSON response line per request to stdout:
//!
//!   {"ok":true,"value":...}   the op completed
//!   {"ok":false,"error":"..."} the op failed (the TS reference threw, or the
//!                              wire input was malformed)
//!
//! Requests are `{"op":"...", ...args}` at the top level. The runner is a
//! test-only example: it holds no state between lines, so one persistent
//! process can answer thousands of batched requests quickly.

use std::io::{self, BufRead, Write};

use serde::de::DeserializeOwned;
use serde_json::{json, Value};

use deepepisteme_kernel::canonical;
use deepepisteme_kernel::core::alignment::{
    check_alignment_span_entries, checkable_slots_from_json_value, derive_record_verdict,
    verdicts_from_json_value,
};
use deepepisteme_kernel::core::basis::{
    derive_basis, is_basis_upgrade, Basis, Confidence, Verification,
};
use deepepisteme_kernel::core::envelope::{
    check_claim_envelope, ClaimEnvelopeInput, EnvelopeTexts, SourceRelation,
};
use deepepisteme_kernel::core::rules::{run_kernel_rules, RuleContextInput};
use deepepisteme_kernel::core::time::{
    ResolveOptions, ResolvedInterval, TimeModel, TimeParameters,
};
use deepepisteme_kernel::encoding::has_double_encoding;
use deepepisteme_kernel::evidence::is_archive_snapshot;
use deepepisteme_kernel::exceptions::{
    convert_register, BasisOverrideEntry, ConvertedExceptions, ExceptionRegister,
    SourceExceptionEntry,
};
use deepepisteme_kernel::kinds::{is_valid_date_token, validate_kernel_kind, KindLiterals};
use deepepisteme_kernel::origins::{
    count_origins, normalise_publisher, origin_host, rests_on_default, EvidenceLike,
};
use deepepisteme_kernel::pipeline::{
    resolve_batch, ClaimBasisInput, DatedRecordInput, ResolveBatchInput, SourceDateInput,
};
use deepepisteme_kernel::review::{
    review_overclaims, reviewer_label_matches, reviewer_label_message, GazetteVocabulary,
};

fn main() {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = io::BufWriter::new(stdout.lock());
    for line in stdin.lock().lines() {
        let Ok(line) = line else {
            break;
        };
        if line.trim().is_empty() {
            continue;
        }
        let response = match serde_json::from_str::<Value>(&line) {
            Ok(request) => match handle_request(&request) {
                Ok(value) => json!({ "ok": true, "value": value }),
                Err(error) => json!({ "ok": false, "error": error }),
            },
            Err(error) => json!({ "ok": false, "error": format!("invalid request JSON: {error}") }),
        };
        if writeln!(out, "{response}").is_err() {
            break;
        }
        // Flush per response: the harness writes a batch then waits for the
        // matching responses, so nothing may sit in the buffer.
        if out.flush().is_err() {
            break;
        }
    }
}

// ---------------------------------------------------------------------------
// Wire helpers
// ---------------------------------------------------------------------------

fn required_str<'a>(request: &'a Value, key: &str) -> Result<&'a str, String> {
    match request.get(key) {
        Some(Value::String(value)) => Ok(value),
        Some(_) => Err(format!("argument \"{key}\" must be a string")),
        None => Err(format!("missing argument \"{key}\"")),
    }
}

fn optional_str<'a>(request: &'a Value, key: &str) -> Result<Option<&'a str>, String> {
    match request.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value)),
        Some(_) => Err(format!("argument \"{key}\" must be a string or null")),
    }
}

fn required_i64(request: &Value, key: &str) -> Result<i64, String> {
    match request.get(key) {
        Some(value) => value
            .as_i64()
            .ok_or_else(|| format!("argument \"{key}\" must be an integer")),
        None => Err(format!("missing argument \"{key}\"")),
    }
}

fn optional_i64(request: &Value, key: &str) -> Result<Option<i64>, String> {
    match request.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => value
            .as_i64()
            .map(Some)
            .ok_or_else(|| format!("argument \"{key}\" must be an integer or null")),
    }
}

fn bool_or_default(request: &Value, key: &str) -> Result<bool, String> {
    match request.get(key) {
        None | Some(Value::Null) => Ok(false),
        Some(Value::Bool(value)) => Ok(*value),
        Some(_) => Err(format!("argument \"{key}\" must be a boolean")),
    }
}

fn required_value<'a>(request: &'a Value, key: &str) -> Result<&'a Value, String> {
    request
        .get(key)
        .ok_or_else(|| format!("missing argument \"{key}\""))
}

fn required_enum<T: DeserializeOwned>(request: &Value, key: &str) -> Result<T, String> {
    let value = required_value(request, key)?;
    serde_json::from_value(value.clone()).map_err(|error| format!("invalid \"{key}\": {error}"))
}

fn optional_enum<T: DeserializeOwned>(request: &Value, key: &str) -> Result<Option<T>, String> {
    match request.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => serde_json::from_value(value.clone())
            .map(Some)
            .map_err(|error| format!("invalid \"{key}\": {error}")),
    }
}

fn parse_time_model(request: &Value) -> Result<TimeModel, String> {
    let params: TimeParameters = serde_json::from_value(required_value(request, "params")?.clone())
        .map_err(|error| format!("invalid \"params\": {error}"))?;
    TimeModel::new(&params).map_err(|error| error.to_string())
}

fn parse_interval(request: &Value) -> Result<ResolvedInterval, String> {
    serde_json::from_value(required_value(request, "interval")?.clone())
        .map_err(|error| format!("invalid \"interval\": {error}"))
}

fn parse_drops(request: &Value) -> Result<Vec<String>, String> {
    match request.get("drops") {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| {
                item.as_str()
                    .map(str::to_string)
                    .ok_or_else(|| "drops must be an array of strings".to_string())
            })
            .collect(),
        Some(_) => Err("drops must be an array of strings".to_string()),
    }
}

fn to_value<T: serde::Serialize>(value: &T) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|error| error.to_string())
}

/// JavaScript truthiness for the `review` field: `if (!record.review)`.
fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(number) => number.as_f64().is_some_and(|number| number != 0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

// ---------------------------------------------------------------------------
// Register wire types (camelCase, as the TS harness sends them)
// ---------------------------------------------------------------------------

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RegisterWire {
    #[serde(default)]
    source_exceptions: Vec<(String, SourceEntryWire)>,
    #[serde(default)]
    basis_overrides: Vec<(String, BasisEntryWire)>,
}

#[derive(Debug, serde::Deserialize)]
struct SourceEntryWire {
    rule: String,
    expires: String,
    reason: String,
}

#[derive(Debug, serde::Deserialize)]
struct BasisEntryWire {
    reason: String,
    source: String,
    #[serde(default)]
    expires: Option<String>,
}

impl RegisterWire {
    fn into_register(self) -> ExceptionRegister {
        ExceptionRegister {
            source_exceptions: self
                .source_exceptions
                .into_iter()
                .map(|(key, entry)| {
                    (
                        key,
                        SourceExceptionEntry {
                            rule: entry.rule,
                            expires: entry.expires,
                            reason: entry.reason,
                        },
                    )
                })
                .collect(),
            basis_overrides: self
                .basis_overrides
                .into_iter()
                .map(|(key, entry)| {
                    (
                        key,
                        BasisOverrideEntry {
                            reason: entry.reason,
                            source: entry.source,
                            expires: entry.expires,
                        },
                    )
                })
                .collect(),
        }
    }
}

fn parse_register(request: &Value) -> Result<Option<ExceptionRegister>, String> {
    match request.get("register") {
        None | Some(Value::Null) => Ok(None),
        Some(value) => {
            let wire: RegisterWire = serde_json::from_value(value.clone())
                .map_err(|error| format!("invalid \"register\": {error}"))?;
            Ok(Some(wire.into_register()))
        }
    }
}

/// The resolve_batch wire input: the register arrives camelCase on the wire
/// (as every other op takes it) but the library register type is snake_case,
/// so the two are bridged here rather than in library code.
#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResolveBatchWire {
    time: TimeParameters,
    #[serde(default)]
    sources: Vec<SourceDateInput>,
    #[serde(default)]
    claims: Vec<ClaimBasisInput>,
    #[serde(default)]
    dated: Vec<DatedRecordInput>,
    #[serde(default)]
    register: Option<RegisterWire>,
}

impl ResolveBatchWire {
    fn into_input(self) -> ResolveBatchInput {
        ResolveBatchInput {
            time: self.time,
            sources: self.sources,
            claims: self.claims,
            dated: self.dated,
            register: self.register.map(RegisterWire::into_register),
        }
    }
}

/// A `(key, value)` list as a JSON object, preserving insertion order.
fn pairs_to_object<V: serde::Serialize>(pairs: Vec<(String, V)>) -> Result<Value, String> {
    let mut object = serde_json::Map::new();
    for (key, value) in pairs {
        object.insert(key, to_value(&value)?);
    }
    Ok(Value::Object(object))
}

fn parse_converted(request: &Value) -> Result<Option<ConvertedExceptions>, String> {
    match request.get("exceptions") {
        None | Some(Value::Null) => Ok(None),
        Some(value) => serde_json::from_value(value.clone())
            .map(Some)
            .map_err(|error| format!("invalid \"exceptions\": {error}")),
    }
}

fn parse_texts(request: &Value) -> Result<Option<EnvelopeTexts>, String> {
    match request.get("texts") {
        None | Some(Value::Null) => Ok(None),
        Some(value) => serde_json::from_value(value.clone())
            .map(Some)
            .map_err(|error| format!("invalid \"texts\": {error}")),
    }
}

// ---------------------------------------------------------------------------
// Envelope input wire type
// ---------------------------------------------------------------------------

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct EnvelopeInputWire {
    confidence: Confidence,
    verification: Verification,
    #[serde(default)]
    basis: Option<Basis>,
    #[serde(default)]
    attributed_to: Option<String>,
    #[serde(default)]
    reasoning: Option<String>,
    #[serde(default)]
    falsifiable_by: Option<String>,
    #[serde(default)]
    basis_override_reason: Option<String>,
    #[serde(default)]
    review: Option<Value>,
    #[serde(default)]
    sources: Option<Vec<Value>>,
    #[serde(default)]
    source_relation: Option<SourceRelation>,
    #[serde(default)]
    independence: Option<usize>,
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

fn handle_request(request: &Value) -> Result<Value, String> {
    let op = required_str(request, "op")?;
    match op {
        "ping" => Ok(Value::String("pong".to_string())),

        // -- basis ---------------------------------------------------------
        "derive_basis" => {
            let confidence: Confidence = required_enum(request, "confidence")?;
            let verification: Verification = required_enum(request, "verification")?;
            let explicit: Option<Basis> = optional_enum(request, "explicit")?;
            Ok(Value::String(
                derive_basis(confidence, verification, explicit)
                    .as_str()
                    .to_string(),
            ))
        }
        "is_basis_upgrade" => {
            let authored: Basis = required_enum(request, "authored")?;
            let derived: Basis = required_enum(request, "derived")?;
            Ok(Value::Bool(is_basis_upgrade(authored, derived)))
        }

        // -- exceptions ----------------------------------------------------
        "convert_register" => {
            let register = parse_register(request)?;
            let cutoff = required_i64(request, "cutoff")?;
            let converted = convert_register(register.as_ref(), cutoff);
            to_value(&converted)
        }

        // -- time ----------------------------------------------------------
        "time_parse_edge" => {
            let model = parse_time_model(request)?;
            let token = required_str(request, "token")?;
            let edge = model
                .parse_date_edge(token)
                .map_err(|error| error.to_string())?;
            to_value(&edge)
        }
        "time_resolve_interval" => {
            let model = parse_time_model(request)?;
            let start = optional_str(request, "start")?;
            let end = optional_str(request, "end")?;
            let allow_envelope_trim = bool_or_default(request, "allowEnvelopeTrim")?;
            let interval = model
                .resolve_interval(
                    start,
                    end,
                    ResolveOptions {
                        allow_envelope_trim,
                    },
                )
                .map_err(|error| error.to_string())?;
            to_value(&interval)
        }
        "time_apply_ongoing" => {
            let model = parse_time_model(request)?;
            let interval = parse_interval(request)?;
            let last_observation = optional_i64(request, "lastObservation")?;
            let settled = model.apply_ongoing_observation(&interval, last_observation);
            to_value(&settled)
        }
        "time_predicates" => {
            let model = parse_time_model(request)?;
            let interval = parse_interval(request)?;
            let at = required_i64(request, "at")?;
            Ok(json!({
                "certainlyActive": model.certainly_active(&interval, at),
                "possiblyActive": model.possibly_active(&interval, at),
                "durationYears": model.duration_years(&interval),
            }))
        }

        // -- canonical -----------------------------------------------------
        "canonical_project" => {
            let input = required_str(request, "json")?;
            let drops = parse_drops(request)?;
            let drop_refs: Vec<&str> = drops.iter().map(String::as_str).collect();
            let projected = canonical::project_json_str(input, &drop_refs)
                .map_err(|error| error.to_string())?;
            Ok(Value::String(projected))
        }
        "canonical_hash" => {
            let input = required_str(request, "json")?;
            let drops = parse_drops(request)?;
            let drop_refs: Vec<&str> = drops.iter().map(String::as_str).collect();
            let hash =
                canonical::hash_json_str(input, &drop_refs).map_err(|error| error.to_string())?;
            Ok(Value::String(hash))
        }
        "canonical_hash_file" => {
            let path = required_str(request, "path")?;
            let drops = parse_drops(request)?;
            let input = std::fs::read_to_string(path)
                .map_err(|error| format!("canonical: cannot read {path}: {error}"))?;
            let drop_refs: Vec<&str> = drops.iter().map(String::as_str).collect();
            let hash =
                canonical::hash_json_str(&input, &drop_refs).map_err(|error| error.to_string())?;
            Ok(Value::String(hash))
        }

        // -- encoding ------------------------------------------------------
        "has_double_encoding" => {
            let text = required_str(request, "text")?;
            to_value(&has_double_encoding(text))
        }

        // -- origins -------------------------------------------------------
        "normalise_publisher" => {
            let publisher = required_str(request, "publisher")?;
            Ok(Value::String(normalise_publisher(publisher)))
        }
        "origin_host" => {
            let url = optional_str(request, "url")?;
            Ok(Value::String(origin_host(url)))
        }
        "count_origins" => {
            let evidence: Option<Vec<EvidenceLike>> = match request.get("evidence") {
                None | Some(Value::Null) => None,
                Some(value) => Some(
                    serde_json::from_value(value.clone())
                        .map_err(|error| format!("invalid \"evidence\": {error}"))?,
                ),
            };
            match count_origins(evidence.as_deref()) {
                Some(count) => Ok(json!(count)),
                None => Ok(Value::Null),
            }
        }
        "rests_on" => {
            let publishers: Vec<String> =
                serde_json::from_value(required_value(request, "publishers")?.clone())
                    .map_err(|error| format!("invalid \"publishers\": {error}"))?;
            let refs: Vec<&str> = publishers.iter().map(String::as_str).collect();
            match rests_on_default(&refs) {
                Some(result) => to_value(&result),
                None => Ok(Value::Null),
            }
        }

        // -- review --------------------------------------------------------
        "review_overclaims" => {
            let gazette: GazetteVocabulary =
                serde_json::from_value(required_value(request, "gazette")?.clone())
                    .map_err(|error| format!("invalid \"gazette\": {error}"))?;
            let method = optional_str(request, "method")?;
            let sources: Vec<String> = match request.get("sources") {
                None | Some(Value::Null) => Vec::new(),
                Some(value) => serde_json::from_value(value.clone())
                    .map_err(|error| format!("invalid \"sources\": {error}"))?,
            };
            Ok(Value::Bool(review_overclaims(&gazette, method, &sources)))
        }
        "reviewer_label" => {
            let labels: Vec<String> =
                serde_json::from_value(required_value(request, "labels")?.clone())
                    .map_err(|error| format!("invalid \"labels\": {error}"))?;
            let candidate = required_str(request, "candidate")?;
            Ok(json!({
                "matches": reviewer_label_matches(&labels, candidate),
                "message": reviewer_label_message(&labels),
            }))
        }

        // -- evidence / kinds ---------------------------------------------
        "is_archive_snapshot" => {
            let url = required_str(request, "url")?;
            Ok(Value::Bool(is_archive_snapshot(url)))
        }
        "is_valid_date_token" => {
            let token = required_str(request, "token")?;
            Ok(Value::Bool(is_valid_date_token(token)))
        }
        "validate_kernel_kind" => {
            let kind = required_str(request, "kind")?;
            let literals: KindLiterals =
                serde_json::from_value(required_value(request, "literals")?.clone())
                    .map_err(|error| format!("invalid \"literals\": {error}"))?;
            let record = required_value(request, "record")?;
            match validate_kernel_kind(kind, record, &literals) {
                None => Ok(json!({ "known": false })),
                Some(Ok(value)) => Ok(json!({ "known": true, "ok": true, "value": value })),
                Some(Err(issues)) => {
                    // The kind validators report friendly sentences; the
                    // differential contract covers acceptance, the value a
                    // valid record receives, and the rule ids a refused record
                    // cites. Wording and per-key issue granularity are the
                    // implementation's own.
                    let mut rules: Vec<String> =
                        issues.into_iter().map(|issue| issue.rule).collect();
                    rules.sort();
                    rules.dedup();
                    Ok(json!({ "known": true, "ok": false, "rules": rules }))
                }
            }
        }

        // -- alignment ------------------------------------------------------
        "derive_record_verdict" => {
            let payload = request
                .get("slots")
                .or_else(|| request.get("verdicts"))
                .or_else(|| request.get("alignment"))
                .ok_or_else(|| "missing argument \"slots\"".to_string())?;
            let verdicts = verdicts_from_json_value(payload)?;
            to_value(&derive_record_verdict(&verdicts))
        }
        "check_alignment_span" => {
            let capture_hex = required_str(request, "captureHex")?;
            let capture_bytes = hex::decode(capture_hex)
                .map_err(|error| format!("invalid \"captureHex\": {error}"))?;
            let payload = request
                .get("alignment")
                .or_else(|| request.get("line"))
                .or_else(|| request.get("slots"))
                .ok_or_else(|| "missing argument \"alignment\"".to_string())?;
            let slots = checkable_slots_from_json_value(payload)?;
            let result = check_alignment_span_entries(&slots, &capture_bytes);
            to_value(&result)
        }

        // -- kernel rules ---------------------------------------------------
        "run_kernel_rules" => {
            let ctx: RuleContextInput =
                serde_json::from_value(required_value(request, "ctx")?.clone())
                    .map_err(|error| format!("invalid \"ctx\": {error}"))?;
            let only: Option<Vec<String>> = match request.get("only") {
                None | Some(Value::Null) => None,
                Some(value) => Some(
                    serde_json::from_value(value.clone())
                        .map_err(|error| format!("invalid \"only\": {error}"))?,
                ),
            };
            let findings = run_kernel_rules(&ctx, only.as_deref());
            to_value(&findings)
        }

        // -- pipeline -------------------------------------------------------
        "resolve_batch" => {
            let wire: ResolveBatchWire =
                serde_json::from_value(required_value(request, "input")?.clone())
                    .map_err(|error| format!("invalid \"input\": {error}"))?;
            let resolved = resolve_batch(&wire.into_input()).map_err(|error| error.to_string())?;
            Ok(json!({
                "intervals": pairs_to_object(resolved.intervals)?,
                "basis": pairs_to_object(resolved.basis)?,
                "exceptions": to_value(&resolved.exceptions)?,
                "findings": to_value(&resolved.findings)?,
                "independentOrigins": pairs_to_object(resolved.independent_origins)?,
            }))
        }

        // -- envelope ------------------------------------------------------
        "check_claim_envelope" => {
            let kind = required_str(request, "kind")?;
            let id = optional_str(request, "id")?;
            let wire: EnvelopeInputWire =
                serde_json::from_value(required_value(request, "input")?.clone())
                    .map_err(|error| format!("invalid \"input\": {error}"))?;
            let exceptions = parse_converted(request)?;
            let texts = parse_texts(request)?;
            let has_review = wire.review.as_ref().is_some_and(js_truthy);
            let sources_len = wire.sources.as_ref().map_or(0, Vec::len);
            let input = ClaimEnvelopeInput {
                confidence: wire.confidence,
                verification: wire.verification,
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
            let issues =
                check_claim_envelope(kind, id, &input, exceptions.as_ref(), texts.as_ref());
            to_value(&issues)
        }

        other => Err(format!("unknown op \"{other}\"")),
    }
}
