//! `deepepisteme-kernel`: the standalone zero-Node CLI for DeepEpisteme
//! kernel verification and canonical hashing.
//!
//! Hand-written argument parsing (no `clap`): `--flag value` and
//! `--flag=value` forms are both accepted, unknown flags are usage errors.
//!
//! Exit codes follow `src/cli.ts`: `0` on success, `1` when a check reports
//! error findings, `2` on usage or IO errors.

#![forbid(unsafe_code)]

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use deepepisteme_kernel::canonical;
use deepepisteme_kernel::core::envelope::REQUIRED_SOURCE_KINDS;
use deepepisteme_kernel::core::rules::{run_kernel_rules, Finding, RuleContextInput, Severity};
use deepepisteme_kernel::encoding::has_double_encoding;
use deepepisteme_kernel::exceptions::{
    convert_register, parse_iso_day, BasisOverrideEntry, ExceptionRegister, RecordRef,
    SourceExceptionEntry,
};
use deepepisteme_kernel::kinds::{validate_kernel_kind, KindLiterals};
use deepepisteme_kernel::pipeline::parse_source_date_ms;
use rayon::prelude::*;
use serde::Serialize;
use serde_json::{Map, Value};

const USAGE: &str = "usage: deepepisteme-kernel <command> [options]\n\
     \n\
     commands:\n\
     \x20 deepepisteme-kernel version\n\
     \x20 deepepisteme-kernel canonical-hash <file.json> [--drop <path>]...\n\
     \x20 deepepisteme-kernel canonical-project <file.json> [--drop <path>]...\n\
     \x20 deepepisteme-kernel encoding-check <dir-or-file> [--json]\n\
     \x20 deepepisteme-kernel check <data-dir> [--cutoff YYYY-MM-DD] [--floor YYYY-MM-DD] [--lang en,fr,ar] [--locales fr,ar] [--json]\n\
     \n\
     exit codes: 0 ok, 1 findings with errors, 2 usage or IO error";

/// `--cutoff` default: the end of the current planning horizon.
const DEFAULT_CUTOFF: &str = "2026-12-31";
/// `--floor` default. Accepted and validated; the kernel rules do not need a
/// floor to run, so it currently only guards against malformed input.
const DEFAULT_FLOOR: &str = "1900-01-01";
/// `--lang` default: the languages a `source` record may be written in.
const DEFAULT_LANGS: [&str; 3] = ["en", "fr", "ar"];
/// `--locales` default: the locales prose may be translated into.
const DEFAULT_LOCALES: [&str; 2] = ["fr", "ar"];

/// Data-file stem -> record kind, in registration order (kernel kinds first,
/// then the atlas vocabulary), mirroring `createKernelKinds` +
/// `createAtlasKinds` in the TypeScript engine.
const FILE_KINDS: [(&str, &str); 22] = [
    ("sources", "source"),
    ("questions", "question"),
    ("hypotheses", "hypothesis"),
    ("verifications", "verification"),
    ("institutions", "institution"),
    ("people", "person"),
    ("positions", "position"),
    ("relationships", "relationship"),
    ("events", "event"),
    ("agreements", "agreement"),
    ("world-claims", "world-claim"),
    ("companies", "company"),
    ("contracts", "contract"),
    ("licences", "licence"),
    ("vacancies", "vacancy"),
    ("declarations", "declaration"),
    ("education", "education"),
    ("places", "place"),
    ("roles", "role"),
    ("eras", "era"),
    ("regions", "region"),
    ("groups", "group-layer"),
];

/// The outcome of one CLI invocation, before it reaches the process streams.
/// Handlers build strings rather than printing so unit tests can assert on
/// exit code, stdout and stderr directly.
struct Outcome {
    code: i32,
    stdout: String,
    stderr: String,
}

impl Outcome {
    fn new(code: i32, stdout: String, stderr: String) -> Self {
        Outcome {
            code,
            stdout,
            stderr,
        }
    }

    fn ok(stdout: String) -> Self {
        Outcome::new(0, stdout, String::new())
    }

    /// Usage error: message line plus the full usage text on stderr, exit 2.
    fn usage(message: &str) -> Self {
        Outcome::new(
            2,
            String::new(),
            format!("deepepisteme-kernel: {message}\n{USAGE}\n"),
        )
    }

    /// IO / data error on stderr, exit 2.
    fn error(message: String) -> Self {
        Outcome::new(2, String::new(), format!("{message}\n"))
    }
}

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

/// The tokens of one subcommand after flag scanning.
struct Tokens {
    positionals: Vec<String>,
    /// Value flags in occurrence order; single-value flags take the last.
    values: Vec<(String, String)>,
    bools: Vec<String>,
}

impl Tokens {
    fn value(&self, flag: &str) -> Option<&str> {
        self.values
            .iter()
            .rev()
            .find(|(name, _)| name == flag)
            .map(|(_, value)| value.as_str())
    }

    fn has_bool(&self, flag: &str) -> bool {
        self.bools.iter().any(|name| name == flag)
    }
}

/// Scan `rest` into positionals and flags. `--flag value` and `--flag=value`
/// are both accepted for value flags; `--` ends flag scanning. Any unknown
/// flag, a missing or empty flag value, or a value attached to a boolean flag
/// is an error.
fn scan_flags(rest: &[String], value_flags: &[&str], bool_flags: &[&str]) -> Result<Tokens, String> {
    let mut tokens = Tokens {
        positionals: Vec::new(),
        values: Vec::new(),
        bools: Vec::new(),
    };
    let mut index = 0;
    let mut only_positional = false;
    while index < rest.len() {
        let token = &rest[index];
        if only_positional {
            tokens.positionals.push(token.clone());
            index += 1;
            continue;
        }
        if token == "--" {
            only_positional = true;
            index += 1;
            continue;
        }
        if let Some(body) = token.strip_prefix("--") {
            let (name, inline_value) = match body.split_once('=') {
                Some((name, value)) => (format!("--{name}"), Some(value.to_string())),
                None => (token.clone(), None),
            };
            if bool_flags.contains(&name.as_str()) {
                if inline_value.is_some() {
                    return Err(format!("flag {name} takes no value"));
                }
                tokens.bools.push(name);
                index += 1;
                continue;
            }
            if value_flags.contains(&name.as_str()) {
                let value = match inline_value {
                    Some(value) => value,
                    None => {
                        let next = rest.get(index + 1).ok_or_else(|| {
                            format!("flag {name} needs a value")
                        })?;
                        index += 1;
                        next.clone()
                    }
                };
                if value.is_empty() {
                    return Err(format!("flag {name} needs a non-empty value"));
                }
                tokens.values.push((name, value));
                index += 1;
                continue;
            }
            return Err(format!("unknown flag {name}"));
        }
        if token.len() > 1 && token.starts_with('-') {
            return Err(format!("unknown flag {token}"));
        }
        tokens.positionals.push(token.clone());
        index += 1;
    }
    Ok(tokens)
}

/// One required positional argument, or a usage error.
fn single_positional<'a>(tokens: &'a Tokens, what: &str) -> Result<&'a str, String> {
    match tokens.positionals.as_slice() {
        [only] => Ok(only.as_str()),
        [] => Err(format!("{what} is required")),
        _ => Err(format!("expected exactly one {what}")),
    }
}

/// Split a comma-separated flag value (`en,fr, ar`), trimming blanks. An
/// empty result is a usage error.
fn split_list(flag: &str, value: &str) -> Result<Vec<String>, String> {
    let parts: Vec<String> = value
        .split(',')
        .map(|part| part.trim().to_string())
        .filter(|part| !part.is_empty())
        .collect();
    if parts.is_empty() {
        return Err(format!("flag {flag} needs at least one value"));
    }
    Ok(parts)
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

fn run_inner(args: &[String]) -> Outcome {
    let Some(command) = args.first() else {
        return Outcome::usage("no command given");
    };
    let rest = &args[1..];
    match command.as_str() {
        "version" | "--version" | "-V" => {
            if !rest.is_empty() {
                return Outcome::usage("version takes no arguments");
            }
            Outcome::ok(format!(
                "deepepisteme-kernel {}\n",
                deepepisteme_kernel::kernel_version()
            ))
        }
        "help" | "--help" | "-h" => Outcome::ok(format!("{USAGE}\n")),
        "canonical-hash" => run_canonical_command(rest, true),
        "canonical-project" => run_canonical_command(rest, false),
        "encoding-check" => run_encoding_command(rest),
        "check" => run_check_command(rest),
        other => Outcome::usage(&format!("unknown command \"{other}\"")),
    }
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let outcome = run_inner(&args);
    print!("{}", outcome.stdout);
    eprint!("{}", outcome.stderr);
    ExitCode::from(outcome.code as u8)
}

// ---------------------------------------------------------------------------
// canonical-hash / canonical-project
// ---------------------------------------------------------------------------

fn run_canonical_command(rest: &[String], is_hash: bool) -> Outcome {
    let label = if is_hash {
        "canonical-hash"
    } else {
        "canonical-project"
    };
    let tokens = match scan_flags(rest, &["--drop"], &[]) {
        Ok(tokens) => tokens,
        Err(message) => return Outcome::usage(&message),
    };
    let file = match single_positional(&tokens, "a JSON file") {
        Ok(file) => file.to_string(),
        Err(message) => return Outcome::usage(&message),
    };
    let drops: Vec<&str> = tokens
        .values
        .iter()
        .filter(|(name, _)| name == "--drop")
        .map(|(_, value)| value.as_str())
        .collect();
    let text = match fs::read_to_string(&file) {
        Ok(text) => text,
        Err(err) => {
            return Outcome::error(format!("{label}: cannot read {file}: {err}"));
        }
    };
    if is_hash {
        match canonical::hash_json_str(&text, &drops) {
            Ok(digest) => Outcome::ok(format!("{digest}\n")),
            Err(err) => Outcome::error(format!("{label}: {file}: {err}")),
        }
    } else {
        match canonical::project_json_str(&text, &drops) {
            Ok(projected) => Outcome::ok(projected),
            Err(err) => Outcome::error(format!("{label}: {file}: {err}")),
        }
    }
}

// ---------------------------------------------------------------------------
// encoding-check
// ---------------------------------------------------------------------------

#[derive(Serialize)]
struct EncodingFinding {
    file: String,
    detail: String,
}

fn run_encoding_command(rest: &[String]) -> Outcome {
    let tokens = match scan_flags(rest, &[], &["--json"]) {
        Ok(tokens) => tokens,
        Err(message) => return Outcome::usage(&message),
    };
    let target = match single_positional(&tokens, "a file or directory") {
        Ok(path) => path.to_string(),
        Err(message) => return Outcome::usage(&message),
    };
    run_encoding_check(&target, tokens.has_bool("--json"))
}

fn run_encoding_check(target: &str, json: bool) -> Outcome {
    let root = Path::new(target);
    let metadata = match fs::metadata(root) {
        Ok(metadata) => metadata,
        Err(err) => {
            return Outcome::error(format!(
                "encoding-check: cannot access {target}: {err}"
            ));
        }
    };
    let files = if metadata.is_dir() {
        match collect_text_files(root) {
            Ok(files) => files,
            Err(message) => return Outcome::error(message),
        }
    } else if metadata.is_file() {
        vec![root.to_path_buf()]
    } else {
        return Outcome::error(format!(
            "encoding-check: {target} is neither a file nor a directory"
        ));
    };

    let per_file: Vec<Result<Vec<EncodingFinding>, String>> = files
        .par_iter()
        .map(|file| {
            let text = fs::read_to_string(file).map_err(|err| {
                format!("encoding-check: cannot read {}: {err}", file.display())
            })?;
            let mut details: Vec<String> = Vec::new();
            check_text_for_encoding(file, &text, &mut details);
            let file_str = file.display().to_string();
            Ok(details
                .into_iter()
                .map(|detail| EncodingFinding {
                    file: file_str.clone(),
                    detail,
                })
                .collect())
        })
        .collect();

    let mut findings: Vec<EncodingFinding> = Vec::new();
    for res in per_file {
        match res {
            Ok(file_findings) => findings.extend(file_findings),
            Err(message) => return Outcome::error(message),
        }
    }

    let code = if findings.is_empty() { 0 } else { 1 };
    if json {
        let body = serde_json::to_string(&findings).unwrap_or_else(|_| "[]".to_string());
        Outcome::new(code, format!("{body}\n"), String::new())
    } else {
        let mut stdout = String::new();
        for finding in &findings {
            stdout.push_str(&format!("{}: {}\n", finding.file, finding.detail));
        }
        Outcome::new(code, stdout, String::new())
    }
}

/// Every `.yaml` / `.yml` / `.json` file under `dir`, recursively, sorted.
fn collect_text_files(dir: &Path) -> Result<Vec<PathBuf>, String> {
    let mut files = Vec::new();
    let mut stack = vec![dir.to_path_buf()];
    while let Some(current) = stack.pop() {
        let entries = fs::read_dir(&current).map_err(|err| {
            format!(
                "encoding-check: cannot read directory {}: {err}",
                current.display()
            )
        })?;
        for entry in entries {
            let entry = entry.map_err(|err| {
                format!(
                    "encoding-check: cannot read directory {}: {err}",
                    current.display()
                )
            })?;
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
            } else if is_text_data_file(&path) {
                files.push(path);
            }
        }
    }
    files.sort();
    Ok(files)
}

fn is_text_data_file(path: &Path) -> bool {
    match path.extension().and_then(|ext| ext.to_str()) {
        Some(ext) => {
            ext.eq_ignore_ascii_case("yaml")
                || ext.eq_ignore_ascii_case("yml")
                || ext.eq_ignore_ascii_case("json")
        }
        None => false,
    }
}

/// Double-encoding findings for one file's text. JSON and YAML files are
/// parsed so string values are checked after unescaping; a clean parse that
/// finds nothing still falls back to the raw text (which covers mojibake in
/// comments), and an unparseable file is checked raw.
fn check_text_for_encoding(path: &Path, text: &str, details: &mut Vec<String>) {
    let extension = path
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let parsed: Option<Value> = if extension == "json" {
        serde_json::from_str(text).ok()
    } else if extension == "yaml" || extension == "yml" {
        serde_saphyr::from_str(text).ok()
    } else {
        None
    };
    if let Some(value) = &parsed {
        collect_string_details(value, details);
    }
    if details.is_empty() {
        // Check the raw bytes as one string. For JSON this cannot invent a
        // finding the parsed check missed on values, but it covers YAML
        // comments and unparseable input.
        let raw = has_double_encoding(text);
        if raw.found {
            if let Some(detail) = raw.detail {
                push_unique_detail(details, detail);
            }
        }
        // When the parse found nothing but the file parsed, the raw check
        // above is the only remaining signal; when the parse failed it is
        // the only signal at all. Either way `details` now holds the truth.
    }
}

fn collect_string_details(value: &Value, details: &mut Vec<String>) {
    match value {
        Value::String(text) => {
            let check = has_double_encoding(text);
            if check.found {
                if let Some(detail) = check.detail {
                    push_unique_detail(details, detail);
                }
            }
        }
        Value::Array(items) => {
            for item in items {
                collect_string_details(item, details);
            }
        }
        Value::Object(map) => {
            for (key, item) in map {
                let key_check = has_double_encoding(key);
                if key_check.found {
                    if let Some(detail) = key_check.detail {
                        push_unique_detail(details, detail);
                    }
                }
                collect_string_details(item, details);
            }
        }
        _ => {}
    }
}

fn push_unique_detail(details: &mut Vec<String>, detail: String) {
    if !details.contains(&detail) {
        details.push(detail);
    }
}

// ---------------------------------------------------------------------------
// check
// ---------------------------------------------------------------------------

fn run_check_command(rest: &[String]) -> Outcome {
    let tokens = match scan_flags(
        rest,
        &["--cutoff", "--floor", "--lang", "--locales"],
        &["--json"],
    ) {
        Ok(tokens) => tokens,
        Err(message) => return Outcome::usage(&message),
    };
    let dir = match single_positional(&tokens, "a data directory") {
        Ok(path) => path.to_string(),
        Err(message) => return Outcome::usage(&message),
    };
    let cutoff = tokens
        .value("--cutoff")
        .unwrap_or(DEFAULT_CUTOFF)
        .to_string();
    let floor = tokens
        .value("--floor")
        .unwrap_or(DEFAULT_FLOOR)
        .to_string();
    let langs = match tokens.value("--lang") {
        Some(value) => match split_list("--lang", value) {
            Ok(parts) => parts,
            Err(message) => return Outcome::usage(&message),
        },
        None => DEFAULT_LANGS.iter().map(|s| s.to_string()).collect(),
    };
    let locales = match tokens.value("--locales") {
        Some(value) => match split_list("--locales", value) {
            Ok(parts) => parts,
            Err(message) => return Outcome::usage(&message),
        },
        None => DEFAULT_LOCALES.iter().map(|s| s.to_string()).collect(),
    };
    run_check(
        &dir,
        &cutoff,
        &floor,
        langs,
        locales,
        tokens.has_bool("--json"),
    )
}

fn run_check(
    dir: &str,
    cutoff: &str,
    floor: &str,
    source_languages: Vec<String>,
    translated_locales: Vec<String>,
    json: bool,
) -> Outcome {
    if parse_iso_day(cutoff).is_none() {
        return Outcome::error(format!(
            "check: --cutoff must be a calendar-valid ISO date (YYYY-MM-DD): {cutoff}"
        ));
    }
    if parse_iso_day(floor).is_none() {
        return Outcome::error(format!(
            "check: --floor must be a calendar-valid ISO date (YYYY-MM-DD): {floor}"
        ));
    }
    let root = Path::new(dir);
    match fs::metadata(root) {
        Ok(metadata) if metadata.is_dir() => {}
        Ok(_) => {
            return Outcome::error(format!("check: {dir} is not a directory"));
        }
        Err(err) => {
            return Outcome::error(format!("check: cannot access {dir}: {err}"));
        }
    }

    // Index the directory's files by name so the table order below (not
    // readdir order) drives loading, which keeps findings deterministic.
    let listing = match read_dir_names(root) {
        Ok(listing) => listing,
        Err(message) => return Outcome::error(message),
    };

    let literals = KindLiterals {
        source_languages,
        default_source_language: "en".to_string(),
        translated_locales,
        reviewer_labels: Vec::new(),
    };

    let mut register: Option<ExceptionRegister> = None;
    if let Some(path) = find_data_file(root, &listing, "source-exceptions") {
        match load_register(&path) {
            Ok(loaded) => register = Some(loaded),
            Err(message) => return Outcome::error(message),
        }
    }

    let mut records: Map<String, Value> = Map::new();
    let mut findings: Vec<Finding> = Vec::new();

    let loaded_kinds: Vec<_> = FILE_KINDS
        .par_iter()
        .map(|&(stem, kind)| {
            find_data_file(root, &listing, stem)
                .map(|path| (kind, load_yaml_rows(&path, kind)))
        })
        .collect();

    for (kind, rows_res) in loaded_kinds.into_iter().flatten() {
        let rows = match rows_res {
            Ok(rows) => rows,
            Err(message) => return Outcome::error(message),
        };
        let validated = validate_rows(kind, &rows, &literals, &mut findings);
        records.insert(kind.to_string(), Value::Array(validated));
    }

    let cutoff_ms = parse_source_date_ms(cutoff).unwrap_or(0);
    let converted = convert_register(register.as_ref(), cutoff_ms);
    for expired in &converted.expired {
        findings.push(Finding {
            rule: expired.finding_rule.clone(),
            severity: Severity::Error,
            record: expired.record.clone(),
            message: format!(
                "the exception \"{}\" no longer counts: {}; source the record, fix it, or re-justify it with a new deadline",
                expired.key, expired.detail
            ),
        });
    }

    let claim_kinds: BTreeSet<String> =
        REQUIRED_SOURCE_KINDS.iter().map(|s| s.to_string()).collect();
    let ctx = RuleContextInput {
        records: records.clone(),
        exceptions: converted,
        claim_kinds,
        source_required_kinds: None,
        verified_exceptions: None,
        independent_origins: None,
        alignments: Vec::new(),
        captures: None,
    };
    findings.extend(run_kernel_rules(&ctx, None));

    let (total, counts_text) = record_counts(&records);
    let errors = findings
        .iter()
        .filter(|finding| finding.severity == Severity::Error)
        .count();
    let warnings = findings.len() - errors;

    if json {
        let body = serde_json::to_string(&findings).unwrap_or_else(|_| "[]".to_string());
        let code = if errors > 0 { 1 } else { 0 };
        return Outcome::new(code, format!("{body}\n"), String::new());
    }

    // Warnings first, then the error block, mirroring the TypeScript CLI.
    let mut text = String::new();
    for finding in findings.iter().filter(|f| f.severity != Severity::Error) {
        text.push_str(&format!("  ⚠ {}\n", format_finding(finding)));
    }
    if errors > 0 {
        text.push_str(&format!("\n  ✗ check failed with {errors} error(s):\n"));
        for finding in findings.iter().filter(|f| f.severity == Severity::Error) {
            text.push_str(&format!("    • {}\n", format_finding(finding)));
        }
    }

    let kept = if counts_text.is_empty() {
        String::new()
    } else {
        format!(" ({counts_text})")
    };
    if errors > 0 {
        text.push_str(&format!(
            "check: {dir} failed with {errors} error(s){}; {total} record(s){kept}\n",
            if warnings > 0 {
                format!(", {warnings} warning(s)")
            } else {
                String::new()
            }
        ));
        Outcome::new(1, text, String::new())
    } else if warnings > 0 {
        text.push_str(&format!(
            "check: {dir} passed with {warnings} warning(s) — {total} record(s){kept}\n"
        ));
        Outcome::new(0, text, String::new())
    } else {
        text.push_str(&format!(
            "check: {dir} clean — {total} record(s){kept}\n"
        ));
        Outcome::new(0, text, String::new())
    }
}

/// `V12 source abc: message` — the rule, then the record when it has one.
fn format_finding(finding: &Finding) -> String {
    match &finding.record {
        Some(record) => format!(
            "{} {} {}: {}",
            finding.rule, record.kind, record.id, finding.message
        ),
        None => format!("{}: {}", finding.rule, finding.message),
    }
}

/// Record counts by kind over the records that reached the rules: an entry
/// with a non-empty string `id` (presentation rows such as group layers
/// carry no id and are not records). Mirrors `recordCountsByKind` in
/// `src/cli.ts`.
fn record_counts(records: &Map<String, Value>) -> (usize, String) {
    let mut total = 0usize;
    let mut parts: Vec<String> = Vec::new();
    for (kind, value) in records {
        let Some(rows) = value.as_array() else {
            continue;
        };
        let count = rows
            .iter()
            .filter(|row| {
                row.as_object()
                    .and_then(|obj| obj.get("id"))
                    .and_then(Value::as_str)
                    .is_some_and(|id| !id.is_empty())
            })
            .count();
        total += count;
        if count > 0 {
            parts.push(format!("{count} {kind}"));
        }
    }
    (total, parts.join(", "))
}

fn read_dir_names(root: &Path) -> Result<Vec<String>, String> {
    let entries = fs::read_dir(root)
        .map_err(|err| format!("check: cannot read directory {}: {err}", root.display()))?;
    let mut names = Vec::new();
    for entry in entries {
        let entry = entry
            .map_err(|err| format!("check: cannot read directory {}: {err}", root.display()))?;
        names.push(entry.file_name().to_string_lossy().into_owned());
    }
    Ok(names)
}

/// `<stem>.yaml` if present, else `<stem>.yml`, else nothing.
fn find_data_file(root: &Path, listing: &[String], stem: &str) -> Option<PathBuf> {
    for extension in ["yaml", "yml"] {
        let name = format!("{stem}.{extension}");
        if listing.iter().any(|candidate| candidate == &name) {
            return Some(root.join(name));
        }
    }
    None
}

/// Read and parse one YAML data file into its top-level row list. A missing
/// file never reaches here; an empty file is zero rows (loader parity); any
/// other non-list shape is an error naming the file.
fn load_yaml_rows(path: &Path, kind: &str) -> Result<Vec<Value>, String> {
    let text = fs::read_to_string(path)
        .map_err(|err| format!("check: cannot read {}: {err}", path.display()))?;
    let parsed: Value = if is_effectively_empty_yaml(&text) {
        Value::Null
    } else {
        serde_saphyr::from_str(&text)
            .map_err(|err| format!("check: cannot parse {}: {err}", path.display()))?
    };
    yaml_list_rows(path, parsed, kind)
}

fn yaml_list_rows(path: &Path, parsed: Value, what: &str) -> Result<Vec<Value>, String> {
    match parsed {
        Value::Array(rows) => Ok(rows),
        Value::Null => Ok(Vec::new()),
        other => Err(format!(
            "check: {} must contain a YAML list of {what} records, got {}",
            path.display(),
            describe_yaml_shape(&other)
        )),
    }
}

fn describe_yaml_shape(value: &Value) -> String {
    match value {
        Value::Object(_) => "a mapping".to_string(),
        Value::String(_) => "a scalar (string)".to_string(),
        Value::Number(_) => "a scalar (number)".to_string(),
        Value::Bool(_) => "a scalar (boolean)".to_string(),
        Value::Null => "null".to_string(),
        Value::Array(_) => "a list".to_string(),
    }
}

/// True when every line is blank or a comment: YAML with no document.
fn is_effectively_empty_yaml(text: &str) -> bool {
    text.lines()
        .all(|line| {
            let trimmed = line.trim();
            trimmed.is_empty() || trimmed.starts_with('#')
        })
}

/// The record label a finding names: its `id` when it has one, else its
/// index in the file, mirroring the TypeScript engine's `recordLabel`.
fn record_label(row: &Value, index: usize) -> String {
    row.as_object()
        .and_then(|obj| obj.get("id"))
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| index.to_string())
}

/// Validate one kind's rows. Kernel kinds go through `validate_kernel_kind`
/// (validated rows, defaults applied, reach the rules; failures become
/// error findings mirroring `engine.parse`). Other kinds have no kernel
/// schema here and pass through raw for the kernel rules.
fn validate_rows(
    kind: &str,
    rows: &[Value],
    literals: &KindLiterals,
    findings: &mut Vec<Finding>,
) -> Vec<Value> {
    let mut validated = Vec::with_capacity(rows.len());
    for (index, row) in rows.iter().enumerate() {
        match validate_kernel_kind(kind, row, literals) {
            Some(Ok(value)) => validated.push(value),
            Some(Err(issues)) => {
                let label = record_label(row, index);
                for issue in issues {
                    let path = if issue.path.is_empty() {
                        String::new()
                    } else {
                        format!("{}: ", issue.path.join("."))
                    };
                    findings.push(Finding {
                        rule: issue.rule,
                        severity: Severity::Error,
                        record: Some(RecordRef {
                            kind: kind.to_string(),
                            id: label.clone(),
                        }),
                        message: format!("{kind} {label}: {path}{}", issue.message),
                    });
                }
            }
            None => validated.push(row.clone()),
        }
    }
    validated
}

/// Read `source-exceptions.yaml` into the kernel register, mirroring
/// `readExceptionRegister` in `src/ops/loader.ts`: a `basis-override` entry
/// with both `implied` and `authored` becomes a basis override keyed by the
/// pair (deadline as both source and expiry); every other entry becomes a
/// source exception keyed by kind and id.
fn load_register(path: &Path) -> Result<ExceptionRegister, String> {
    let text = fs::read_to_string(path)
        .map_err(|err| format!("check: cannot read {}: {err}", path.display()))?;
    let parsed: Value = if is_effectively_empty_yaml(&text) {
        Value::Null
    } else {
        serde_saphyr::from_str(&text)
            .map_err(|err| format!("check: cannot parse {}: {err}", path.display()))?
    };
    let rows = yaml_list_rows(path, parsed, "source exceptions")?;
    let mut register = ExceptionRegister::default();
    for (index, row) in rows.iter().enumerate() {
        let entry = validate_register_entry(row, index, path)?;
        if entry.rule == "basis-override" {
            if let (Some(implied), Some(authored)) = (&entry.implied, &entry.authored) {
                register.basis_overrides.push((
                    format!("{}:{}:{implied}>{authored}", entry.kind, entry.id),
                    BasisOverrideEntry {
                        reason: entry.reason.clone(),
                        source: entry.deadline.clone(),
                        expires: Some(entry.deadline.clone()),
                    },
                ));
                continue;
            }
        }
        register.source_exceptions.push((
            format!("{}:{}", entry.kind, entry.id),
            SourceExceptionEntry {
                rule: entry.rule.clone(),
                expires: entry.deadline.clone(),
                reason: entry.reason.clone(),
            },
        ));
    }
    Ok(register)
}

struct RegisterRow {
    rule: String,
    kind: String,
    id: String,
    deadline: String,
    reason: String,
    implied: Option<String>,
    authored: Option<String>,
}

/// One register row, validated before it reaches the maps (loader parity): a
/// null or scalar row, or a missing/non-string required field, is an error
/// naming the file and entry, never a silently keyed `undefined:undefined`.
fn validate_register_entry(
    row: &Value,
    index: usize,
    path: &Path,
) -> Result<RegisterRow, String> {
    let fail = |detail: &str| -> String {
        format!(
            "check: readExceptionRegister: {} entry {index} must be a mapping with string fields rule, kind, id, deadline, reason ({detail})",
            path.display()
        )
    };
    let obj = row
        .as_object()
        .ok_or_else(|| fail(&describe_yaml_shape(row)))?;
    let required = |field: &str| -> Result<String, String> {
        match obj.get(field) {
            Some(Value::String(text)) if !text.is_empty() => Ok(text.clone()),
            Some(Value::String(_)) => Err(fail(&format!(
                "field \"{field}\" is missing or not a non-empty string"
            ))),
            Some(_) => Err(fail(&format!(
                "field \"{field}\" is missing or not a non-empty string"
            ))),
            None => Err(fail(&format!(
                "field \"{field}\" is missing or not a non-empty string"
            ))),
        }
    };
    let optional = |field: &str| -> Result<Option<String>, String> {
        match obj.get(field) {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(text)) => Ok(Some(text.clone())),
            Some(_) => Err(fail(&format!("field \"{field}\" must be a string when present"))),
        }
    };
    Ok(RegisterRow {
        rule: required("rule")?,
        kind: required("kind")?,
        id: required("id")?,
        deadline: required("deadline")?,
        reason: required("reason")?,
        implied: optional("implied")?,
        authored: optional("authored")?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(args: &[&str]) -> (i32, String, String) {
        let owned: Vec<String> = args.iter().map(|arg| arg.to_string()).collect();
        let outcome = run_inner(&owned);
        (outcome.code, outcome.stdout, outcome.stderr)
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "deepepisteme-cli-test-{}-{tag}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn write(dir: &Path, name: &str, contents: &str) -> PathBuf {
        let path = dir.join(name);
        fs::write(&path, contents).expect("write fixture file");
        path
    }

    fn ruritania_data() -> String {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../examples/ruritania/data")
            .to_string_lossy()
            .into_owned()
    }

    const FIXTURE_JSON: &str = "{\"meta\":{\"generated\":\"2026-11-12T03:04:05.000Z\",\"jurisdiction\":\"Ruritania\",\"shippedKB\":412,\"datasetKB\":233,\"datasetHash\":\"not-the-real-one\"},\"people\":[{\"id\":\"vodrik\",\"name_en\":\"Aleks Vodrik\",\"tagline\":\"Held the interior ministry through two constitutions\",\"timeline\":[{\"from\":1956,\"to\":1961}]},{\"id\":\"halbeck\",\"name_en\":\"Mira Halbeck\",\"tagline\":\"A judge who outlasted three governments\",\"timeline\":[{\"from\":1961,\"to\":1974}]}],\"institutions\":[{\"id\":\"ministry-interior\",\"name_en\":\"Ministry of the Interior\",\"timeline\":[{\"from\":1949,\"to\":1980}]}]}";
    const FIXTURE_HASH: &str =
        "6f871500a91f180c28af75b6c47b2da5be99ccd675993b03b23aa49dc605f90d";
    const FIXTURE_DROPS: [&str; 4] = [
        "people[].timeline",
        "institutions[].timeline",
        "meta.shippedKB",
        "meta.datasetKB",
    ];

    // -- version & argument parsing -----------------------------------------

    #[test]
    fn version_prints_name_and_version() {
        let (code, stdout, stderr) = run(&["version"]);
        assert_eq!(code, 0);
        assert_eq!(
            stdout,
            format!(
                "deepepisteme-kernel {}\n",
                deepepisteme_kernel::kernel_version()
            )
        );
        assert!(stderr.is_empty());
    }

    #[test]
    fn no_args_is_usage_error() {
        let (code, _stdout, stderr) = run(&[]);
        assert_eq!(code, 2);
        assert!(stderr.contains("usage:"), "{stderr}");
    }

    #[test]
    fn unknown_command_is_usage_error() {
        let (code, _stdout, stderr) = run(&["frobnicate"]);
        assert_eq!(code, 2);
        assert!(stderr.contains("unknown command"), "{stderr}");
    }

    #[test]
    fn unknown_flag_is_usage_error() {
        let (code, _stdout, stderr) = run(&["canonical-hash", "x.json", "--bogus"]);
        assert_eq!(code, 2);
        assert!(stderr.contains("unknown flag"), "{stderr}");
    }

    #[test]
    fn missing_value_is_usage_error() {
        let (code, _stdout, _stderr) = run(&["canonical-hash", "x.json", "--drop"]);
        assert_eq!(code, 2);
    }

    #[test]
    fn missing_positional_is_usage_error() {
        assert_eq!(run(&["canonical-hash"]).0, 2);
        assert_eq!(run(&["canonical-project"]).0, 2);
        assert_eq!(run(&["encoding-check"]).0, 2);
        assert_eq!(run(&["check"]).0, 2);
    }

    #[test]
    fn extra_positional_is_usage_error() {
        assert_eq!(run(&["check", "a", "b"]).0, 2);
        assert_eq!(run(&["encoding-check", "a", "b"]).0, 2);
        assert_eq!(run(&["version", "extra"]).0, 2);
    }

    #[test]
    fn empty_flag_value_is_usage_error() {
        let dir = ruritania_data();
        assert_eq!(run(&["check", &dir, "--lang", ""]).0, 2);
        assert_eq!(run(&["check", &dir, "--lang", ",,,"]).0, 2);
    }

    // -- canonical-hash / canonical-project ---------------------------------

    #[test]
    fn canonical_hash_matches_kernel_fixture() {
        let dir = temp_dir("hash-fixture");
        let file = write(&dir, "dataset.json", FIXTURE_JSON);
        let path = file.to_string_lossy().into_owned();
        let mut args: Vec<&str> = vec!["canonical-hash", &path];
        for drop in FIXTURE_DROPS {
            args.push("--drop");
            args.push(drop);
        }
        let (code, stdout, stderr) = run(&args);
        assert_eq!(code, 0, "{stderr}");
        assert_eq!(stdout.trim(), FIXTURE_HASH);
        assert_eq!(stdout.trim().len(), 64);
    }

    #[test]
    fn canonical_hash_drop_equals_form() {
        let dir = temp_dir("hash-equals");
        let file = write(&dir, "dataset.json", FIXTURE_JSON);
        let path = file.to_string_lossy().into_owned();
        let (code, stdout, stderr) = run(&[
            "canonical-hash",
            &path,
            "--drop=people[].timeline",
            "--drop=institutions[].timeline",
            "--drop=meta.shippedKB",
            "--drop=meta.datasetKB",
        ]);
        assert_eq!(code, 0, "{stderr}");
        assert_eq!(stdout.trim(), FIXTURE_HASH);
    }

    #[test]
    fn canonical_project_drops_and_sorts() {
        let dir = temp_dir("project-fixture");
        let file = write(&dir, "dataset.json", FIXTURE_JSON);
        let path = file.to_string_lossy().into_owned();
        let mut args: Vec<&str> = vec!["canonical-project", &path];
        for drop in FIXTURE_DROPS {
            args.push("--drop");
            args.push(drop);
        }
        let (code, stdout, stderr) = run(&args);
        assert_eq!(code, 0, "{stderr}");
        assert!(stdout.ends_with('\n'));
        assert!(
            stdout.contains("\"generated\": \"1970-01-01T00:00:00.000Z\""),
            "{stdout}"
        );
        assert!(!stdout.contains("timeline"), "{stdout}");
        assert!(!stdout.contains("shippedKB"), "{stdout}");
        // Keys sorted: institutions < meta < people.
        let institutions = stdout.find("\"institutions\"").expect("institutions key");
        let meta = stdout.find("\"meta\"").expect("meta key");
        let people = stdout.find("\"people\"").expect("people key");
        assert!(institutions < meta && meta < people, "{stdout}");
    }

    #[test]
    fn canonical_missing_file_is_io_error() {
        let (code, _stdout, stderr) = run(&["canonical-hash", "/nonexistent/nope.json"]);
        assert_eq!(code, 2);
        assert!(stderr.contains("cannot read"), "{stderr}");
    }

    #[test]
    fn canonical_bad_json_is_error() {
        let dir = temp_dir("bad-json");
        let file = write(&dir, "bad.json", "{not valid json");
        let path = file.to_string_lossy().into_owned();
        assert_eq!(run(&["canonical-hash", &path]).0, 2);
        assert_eq!(run(&["canonical-project", &path]).0, 2);
    }

    #[test]
    fn canonical_bad_drop_path_is_error() {
        let dir = temp_dir("bad-drop");
        let file = write(&dir, "ok.json", FIXTURE_JSON);
        let path = file.to_string_lossy().into_owned();
        let (code, _stdout, stderr) = run(&["canonical-hash", &path, "--drop", "meta..x"]);
        assert_eq!(code, 2);
        assert!(stderr.contains("empty segment"), "{stderr}");
    }

    // -- encoding-check ------------------------------------------------------

    #[test]
    fn encoding_clean_yaml_passes() {
        let dir = temp_dir("enc-clean");
        // A single accented character is legitimate French, not corruption.
        write(&dir, "a.yaml", "- id: x\n  title: \"Café fermé\"\n");
        let path = dir.to_string_lossy().into_owned();
        let (code, stdout, stderr) = run(&["encoding-check", &path]);
        assert_eq!(code, 0, "{stderr}");
        assert!(stdout.is_empty(), "{stdout}");
    }

    #[test]
    fn encoding_mojibake_yaml_fails() {
        let dir = temp_dir("enc-dirty");
        // cafÃ©: U+00C3 U+00A9 is "é" double-encoded.
        write(&dir, "a.yaml", "- id: x\n  title: caf\u{00c3}\u{00a9}\n");
        let path = dir.to_string_lossy().into_owned();
        let (code, stdout, _stderr) = run(&["encoding-check", &path]);
        assert_eq!(code, 1);
        assert!(stdout.contains("a.yaml"), "{stdout}");
        assert!(stdout.contains("decodes to"), "{stdout}");
    }

    #[test]
    fn encoding_json_flag_reports_findings_array() {
        let dir = temp_dir("enc-json");
        write(&dir, "a.yaml", "- id: x\n  title: caf\u{00c3}\u{00a9}\n");
        let path = dir.to_string_lossy().into_owned();
        let (code, stdout, _stderr) = run(&["encoding-check", &path, "--json"]);
        assert_eq!(code, 1);
        let parsed: Value = serde_json::from_str(&stdout).expect("stdout is a JSON array");
        let rows = parsed.as_array().expect("findings array");
        assert_eq!(rows.len(), 1);
        let file = rows[0]["file"].as_str().expect("file field");
        assert!(file.ends_with("a.yaml"), "{file}");
        assert!(rows[0]["detail"].as_str().is_some_and(|d| d.contains("decodes to")));
    }

    #[test]
    fn encoding_json_clean_is_empty_array() {
        let dir = temp_dir("enc-json-clean");
        write(&dir, "a.json", "{\"title\":\"ok\"}\n");
        let path = dir.to_string_lossy().into_owned();
        let (code, stdout, _stderr) = run(&["encoding-check", &path, "--json"]);
        assert_eq!(code, 0);
        assert_eq!(stdout.trim(), "[]");
    }

    #[test]
    fn encoding_single_file_and_missing_path() {
        let dir = temp_dir("enc-file");
        let file = write(&dir, "one.yml", "title: caf\u{00c3}\u{00a9}\n");
        let path = file.to_string_lossy().into_owned();
        assert_eq!(run(&["encoding-check", &path]).0, 1);
        assert_eq!(run(&["encoding-check", "/nonexistent/none.yaml"]).0, 2);
    }

    #[test]
    fn encoding_walks_recursively() {
        let dir = temp_dir("enc-walk");
        let nested = dir.join("sub");
        fs::create_dir_all(&nested).expect("nested dir");
        write(&nested, "deep.yaml", "title: caf\u{00c3}\u{00a9}\n");
        write(&dir, "top.json", "{\"a\":\"fine\"}\n");
        write(&dir, "notes.txt", "caf\u{00c3}\u{00a9} in a text file is not scanned\n");
        let path = dir.to_string_lossy().into_owned();
        let (code, stdout, _stderr) = run(&["encoding-check", &path]);
        assert_eq!(code, 1);
        assert!(stdout.contains("deep.yaml"), "{stdout}");
        assert!(!stdout.contains("notes.txt"), "{stdout}");
    }

    // -- check ---------------------------------------------------------------

    #[test]
    fn check_ruritania_is_clean() {
        let dir = ruritania_data();
        let (code, stdout, stderr) = run(&[
            "check",
            &dir,
            "--cutoff",
            "2026-06-01",
            "--lang",
            "en,fr",
        ]);
        assert_eq!(code, 0, "stdout={stdout} stderr={stderr}");
        assert!(stdout.contains("clean"), "{stdout}");
        assert!(stderr.is_empty(), "{stderr}");
    }

    #[test]
    fn check_ruritania_json_has_no_errors() {
        let dir = ruritania_data();
        let (code, stdout, _stderr) = run(&[
            "check",
            &dir,
            "--cutoff",
            "2026-06-01",
            "--lang",
            "en,fr",
            "--json",
        ]);
        assert_eq!(code, 0);
        let parsed: Value = serde_json::from_str(&stdout).expect("stdout is a JSON array");
        let rows = parsed.as_array().expect("findings array");
        assert!(
            rows.iter().all(|row| row["severity"] != "error"),
            "unexpected error findings: {rows:?}"
        );
    }

    #[test]
    fn check_missing_dir_is_io_error() {
        assert_eq!(run(&["check", "/nonexistent/nope"]).0, 2);
    }

    #[test]
    fn check_bad_cutoff_is_usage_error() {
        let dir = ruritania_data();
        assert_eq!(run(&["check", &dir, "--cutoff", "2026-13-01"]).0, 2);
        assert_eq!(run(&["check", &dir, "--cutoff", "not-a-date"]).0, 2);
        assert_eq!(run(&["check", &dir, "--cutoff", "2026-02-30"]).0, 2);
    }

    #[test]
    fn check_empty_dir_is_clean() {
        let dir = temp_dir("check-empty");
        let path = dir.to_string_lossy().into_owned();
        let (code, stdout, _stderr) = run(&["check", &path]);
        assert_eq!(code, 0);
        assert!(stdout.contains("clean"), "{stdout}");
    }

    #[test]
    fn check_v12_unsourced_position_fails() {
        let dir = temp_dir("check-v12");
        write(
            &dir,
            "positions.yaml",
            "- id: pos-x\n  role: role-x\n  holder: person-x\n  sources: []\n",
        );
        let path = dir.to_string_lossy().into_owned();
        let (code, stdout, _stderr) = run(&["check", &path]);
        assert_eq!(code, 1);
        assert!(stdout.contains("V12"), "{stdout}");
        assert!(stdout.contains("pos-x"), "{stdout}");
    }

    #[test]
    fn check_schema_error_fails() {
        let dir = temp_dir("check-schema");
        // A source with no title: kernel validation must report it.
        write(
            &dir,
            "sources.yaml",
            "- id: s-1\n  publisher: A publisher\n  url: https://example.invalid/a\n  tier: 1\n",
        );
        let path = dir.to_string_lossy().into_owned();
        let (code, stdout, _stderr) = run(&["check", &path]);
        assert_eq!(code, 1);
        assert!(stdout.contains("V19"), "{stdout}");
        assert!(stdout.contains("title is required"), "{stdout}");
    }

    #[test]
    fn check_malformed_yaml_is_io_error() {
        let dir = temp_dir("check-badyaml");
        write(&dir, "sources.yaml", "- id: [unclosed\n");
        let path = dir.to_string_lossy().into_owned();
        assert_eq!(run(&["check", &path]).0, 2);
    }

    #[test]
    fn check_non_list_yaml_is_io_error() {
        let dir = temp_dir("check-nonlist");
        write(&dir, "sources.yaml", "id: s-1\ntitle: Not a list\n");
        let path = dir.to_string_lossy().into_owned();
        let (code, _stdout, stderr) = run(&["check", &path]);
        assert_eq!(code, 2);
        assert!(stderr.contains("must contain a YAML list"), "{stderr}");
    }

    #[test]
    fn check_expired_exception_is_error() {
        let dir = temp_dir("check-expired");
        write(
            &dir,
            "positions.yaml",
            "- id: pos-x\n  role: role-x\n  holder: person-x\n  sources: []\n",
        );
        write(
            &dir,
            "source-exceptions.yaml",
            "- rule: no-source\n  kind: position\n  id: pos-x\n  deadline: \"2020-01-01\"\n  reason: the archive is not public yet\n",
        );
        let path = dir.to_string_lossy().into_owned();
        let (code, stdout, _stderr) = run(&["check", &path, "--cutoff", "2026-06-01"]);
        assert_eq!(code, 1);
        assert!(stdout.contains("no longer counts"), "{stdout}");
    }

    #[test]
    fn check_live_exception_silences_v12() {
        let dir = temp_dir("check-live-exc");
        write(
            &dir,
            "positions.yaml",
            "- id: pos-x\n  role: role-x\n  holder: person-x\n  sources: []\n",
        );
        write(
            &dir,
            "source-exceptions.yaml",
            "- rule: no-source\n  kind: position\n  id: pos-x\n  deadline: \"2027-01-01\"\n  reason: the archive is not public yet\n",
        );
        let path = dir.to_string_lossy().into_owned();
        let (code, stdout, _stderr) = run(&["check", &path, "--cutoff", "2026-06-01"]);
        assert_eq!(code, 0, "{stdout}");
    }
}
