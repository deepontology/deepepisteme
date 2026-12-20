//! Stable canonical projection and SHA-256 hashing of a DeepEpisteme dataset.
//!
//! Mirrors `src/kernel/canonical.ts` with exact byte-for-byte ECMAScript
//! `JSON.stringify(projection, null, 2) + '\n'` parity:
//! - Drop paths (`segment`, `segment[]`) prune derived/size fields without mutating inputs.
//! - `meta.generated` (when root and `meta` are JSON objects) is replaced with
//!   [`CANONICAL_GENERATED`].
//! - Object keys are recursively sorted in UTF-16 code-unit order while arrays
//!   preserve their authored order.
//! - Numbers format identically to ECMAScript via `ryu_js`, and strings follow
//!   ECMAScript `QuoteJSONString` escaping without escaping `/`.

use serde_json::{Map, Number, Value};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::fmt::Write as _;

/// Fixed stand-in for `meta.generated` in every canonical projection.
pub const CANONICAL_GENERATED: &str = "1970-01-01T00:00:00.000Z";

/// Maximum integer exactly representable in IEEE-754 `f64` (`Number.MAX_SAFE_INTEGER`).
const MAX_SAFE_INTEGER_U64: u64 = (1u64 << 53) - 1;
const MAX_SAFE_INTEGER_I64: i64 = (1i64 << 53) - 1;

/// Errors returned by canonical drop-path parsing and JSON boundary helpers.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum CanonicalError {
    /// Drop path is empty or contains only whitespace.
    #[error("canonical: a drop path must be a non-empty string")]
    EmptyDropPath,
    /// Drop path contains an empty `.`-delimited segment (e.g. `"meta..x"` or `".x"`).
    #[error("canonical: drop path \"{path}\" has an empty segment")]
    EmptySegment { path: String },
    /// Drop path contains an array wildcard with no field name (`"[]"`).
    #[error("canonical: drop path \"{path}\" has an empty array name")]
    EmptyArrayName { path: String },
    /// JSON string failed to parse.
    #[error("canonical: invalid JSON input: {message}")]
    InvalidJson { message: String },
}

/// A parsed segment of a canonical [`DropPath`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DropSegment {
    /// Named object property to traverse or delete.
    Field(String),
    /// Array wildcard (`[]`) expanding across every element of an array.
    ArrayWildcard,
}

/// A parsed dotted drop path such as `people[].timeline` or `meta.shippedKB`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DropPath {
    segments: Vec<DropSegment>,
}

impl DropPath {
    /// Returns the parsed path segments in traversal order.
    pub fn segments(&self) -> &[DropSegment] {
        &self.segments
    }

    /// Returns `true` if this path contains no segments.
    pub fn is_empty(&self) -> bool {
        self.segments.is_empty()
    }
}

fn is_js_whitespace(c: char) -> bool {
    c.is_whitespace() || c == '\u{FEFF}'
}

/// Parses a dotted drop path (e.g. `"people[].timeline"` -> `Field("people")`,
/// `ArrayWildcard`, `Field("timeline")`).
pub fn parse_drop_path(path: &str) -> Result<DropPath, CanonicalError> {
    if path.trim_matches(is_js_whitespace).is_empty() {
        return Err(CanonicalError::EmptyDropPath);
    }

    let mut segments = Vec::new();
    for raw in path.split('.') {
        if raw.is_empty() {
            return Err(CanonicalError::EmptySegment {
                path: path.to_owned(),
            });
        }
        if let Some(name) = raw.strip_suffix("[]") {
            if name.is_empty() {
                return Err(CanonicalError::EmptyArrayName {
                    path: path.to_owned(),
                });
            }
            segments.push(DropSegment::Field(name.to_owned()));
            segments.push(DropSegment::ArrayWildcard);
        } else {
            segments.push(DropSegment::Field(raw.to_owned()));
        }
    }

    Ok(DropPath { segments })
}

fn parse_drop_paths(drops: &[&str]) -> Result<Vec<DropPath>, CanonicalError> {
    let mut parsed = Vec::with_capacity(drops.len());
    for path in drops {
        parsed.push(parse_drop_path(path)?);
    }
    Ok(parsed)
}

fn drop_at(node: &mut Value, segments: &[DropSegment]) {
    let Some((first, rest)) = segments.split_first() else {
        return;
    };

    match first {
        DropSegment::ArrayWildcard => {
            if let Value::Array(items) = node {
                for element in items.iter_mut() {
                    drop_at(element, rest);
                }
            }
        }
        DropSegment::Field(key) => {
            if let Value::Object(map) = node {
                if rest.is_empty() {
                    // Use shift_remove so preserved key order is not perturbed if called post-sort.
                    map.shift_remove(key.as_str());
                } else if let Some(child) = map.get_mut(key.as_str()) {
                    drop_at(child, rest);
                }
            }
        }
    }
}

fn with_canonical_meta(value: &mut Value) {
    if let Value::Object(root) = value {
        if let Some(Value::Object(meta)) = root.get_mut("meta") {
            meta.insert(
                "generated".to_owned(),
                Value::String(CANONICAL_GENERATED.to_owned()),
            );
        }
    }
}

fn strip_dataset_hash(value: &mut Value) {
    if let Value::Object(root) = value {
        if let Some(Value::Object(meta)) = root.get_mut("meta") {
            meta.shift_remove("datasetHash");
        }
    }
}

fn cmp_utf16(a: &str, b: &str) -> Ordering {
    if a.is_ascii() && b.is_ascii() {
        return a.cmp(b);
    }
    a.encode_utf16().cmp(b.encode_utf16())
}

fn sort_keys_in_place(value: &mut Value) {
    match value {
        Value::Array(items) => {
            for item in items.iter_mut() {
                sort_keys_in_place(item);
            }
        }
        Value::Object(map) => {
            if map.len() <= 1 {
                for child in map.values_mut() {
                    sort_keys_in_place(child);
                }
                return;
            }
            let taken = std::mem::take(map);
            let mut entries: Vec<(String, Value)> = taken.into_iter().collect();
            entries.sort_unstable_by(|(a, _), (b, _)| cmp_utf16(a, b));
            let mut sorted = Map::with_capacity(entries.len());
            for (k, mut v) in entries {
                sort_keys_in_place(&mut v);
                sorted.insert(k, v);
            }
            *map = sorted;
        }
        _ => {}
    }
}

fn apply_projection(value: &mut Value, drops: &[DropPath], strip_hash: bool) {
    for path in drops {
        drop_at(value, path.segments());
    }
    with_canonical_meta(value);
    if strip_hash {
        strip_dataset_hash(value);
    }
    sort_keys_in_place(value);
}

/// Computes the stable canonical projection of `dataset` without mutating the input.
///
/// Applies `drops`, replaces `meta.generated` with [`CANONICAL_GENERATED`] when
/// `dataset` and `dataset.meta` are JSON objects, retains `meta.datasetHash`, and
/// recursively sorts all object keys in UTF-16 code-unit order while keeping array order.
pub fn project(dataset: &Value, drops: &[&str]) -> Result<Value, CanonicalError> {
    let parsed_drops = parse_drop_paths(drops)?;
    let mut projected = dataset.clone();
    apply_projection(&mut projected, &parsed_drops, false);
    Ok(projected)
}

fn write_indent(depth: usize, out: &mut String) {
    const SPACES: &str = "                                ";
    let mut remaining = depth.saturating_mul(2);
    while remaining >= SPACES.len() {
        out.push_str(SPACES);
        remaining -= SPACES.len();
    }
    if remaining > 0 {
        if let Some(chunk) = SPACES.get(..remaining) {
            out.push_str(chunk);
        }
    }
}

fn write_json_string(s: &str, out: &mut String) {
    const HEX: &[u8; 16] = b"0123456789abcdef";

    out.push('"');
    let mut start = 0usize;
    for (i, &b) in s.as_bytes().iter().enumerate() {
        let esc = match b {
            b'"' => "\\\"",
            b'\\' => "\\\\",
            0x08 => "\\b",
            0x0C => "\\f",
            b'\n' => "\\n",
            b'\r' => "\\r",
            b'\t' => "\\t",
            0x00..=0x1F => {
                if start < i {
                    if let Some(chunk) = s.get(start..i) {
                        out.push_str(chunk);
                    }
                }
                let hi = HEX.get(usize::from(b >> 4)).copied().unwrap_or(b'0') as char;
                let lo = HEX.get(usize::from(b & 0x0F)).copied().unwrap_or(b'0') as char;
                out.push_str("\\u00");
                out.push(hi);
                out.push(lo);
                start = i + 1;
                continue;
            }
            _ => continue,
        };
        if start < i {
            if let Some(chunk) = s.get(start..i) {
                out.push_str(chunk);
            }
        }
        out.push_str(esc);
        start = i + 1;
    }
    if start < s.len() {
        if let Some(tail) = s.get(start..) {
            out.push_str(tail);
        }
    }
    out.push('"');
}

fn write_json_number(n: &Number, out: &mut String, ryu_buf: &mut ryu_js::Buffer) {
    if let Some(u) = n.as_u64() {
        if u <= MAX_SAFE_INTEGER_U64 {
            let _ = write!(out, "{u}");
        } else {
            out.push_str(ryu_buf.format_finite(u as f64));
        }
    } else if let Some(i) = n.as_i64() {
        if (-MAX_SAFE_INTEGER_I64..=MAX_SAFE_INTEGER_I64).contains(&i) {
            let _ = write!(out, "{i}");
        } else {
            out.push_str(ryu_buf.format_finite(i as f64));
        }
    } else if let Some(f) = n.as_f64() {
        if f.is_finite() {
            out.push_str(ryu_buf.format_finite(f));
        } else {
            out.push_str("null");
        }
    } else {
        out.push_str("null");
    }
}

fn write_json_value(value: &Value, depth: usize, out: &mut String, ryu_buf: &mut ryu_js::Buffer) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => write_json_number(n, out, ryu_buf),
        Value::String(s) => write_json_string(s, out),
        Value::Array(items) => {
            if items.is_empty() {
                out.push_str("[]");
                return;
            }
            out.push_str("[\n");
            let child_depth = depth.saturating_add(1);
            for (idx, item) in items.iter().enumerate() {
                if idx > 0 {
                    out.push_str(",\n");
                }
                write_indent(child_depth, out);
                write_json_value(item, child_depth, out, ryu_buf);
            }
            out.push('\n');
            write_indent(depth, out);
            out.push(']');
        }
        Value::Object(map) => {
            if map.is_empty() {
                out.push_str("{}");
                return;
            }
            out.push_str("{\n");
            let child_depth = depth.saturating_add(1);
            for (idx, (k, v)) in map.iter().enumerate() {
                if idx > 0 {
                    out.push_str(",\n");
                }
                write_indent(child_depth, out);
                write_json_string(k, out);
                out.push_str(": ");
                write_json_value(v, child_depth, out, ryu_buf);
            }
            out.push('\n');
            write_indent(depth, out);
            out.push('}');
        }
    }
}

/// Formats `value` identically to ECMAScript `JSON.stringify(value, null, 2) + '\n'`.
pub fn canonical_json_bytes(value: &Value) -> String {
    let mut out = String::new();
    let mut ryu_buf = ryu_js::Buffer::new();
    write_json_value(value, 0, &mut out, &mut ryu_buf);
    out.push('\n');
    out
}

const HASH_BUFFER_CAPACITY: usize = 64 * 1024;
const HASH_DIRECT_THRESHOLD: usize = 8 * 1024;

/// Buffered SHA-256 sink: formatted canonical bytes are accumulated in a
/// reusable scratch buffer and flushed to the hasher in large chunks, so the
/// hashing path never materializes the whole formatted output as a `String`.
struct HashSink {
    hasher: Sha256,
    buf: Vec<u8>,
}

impl HashSink {
    fn new() -> Self {
        Self {
            hasher: Sha256::new(),
            buf: Vec::with_capacity(HASH_BUFFER_CAPACITY),
        }
    }

    fn flush_buf(&mut self) {
        if !self.buf.is_empty() {
            self.hasher.update(&self.buf);
            self.buf.clear();
        }
    }

    #[inline]
    fn push_bytes(&mut self, bytes: &[u8]) {
        if bytes.len() >= HASH_DIRECT_THRESHOLD {
            self.flush_buf();
            self.hasher.update(bytes);
            return;
        }
        if self.buf.len().saturating_add(bytes.len()) > self.buf.capacity() {
            self.flush_buf();
        }
        self.buf.extend_from_slice(bytes);
    }

    #[inline]
    fn push_str(&mut self, s: &str) {
        self.push_bytes(s.as_bytes());
    }

    #[inline]
    fn push_byte(&mut self, b: u8) {
        if self.buf.len() >= self.buf.capacity() {
            self.flush_buf();
        }
        self.buf.push(b);
    }

    fn finish(mut self) -> String {
        self.flush_buf();
        hex::encode(self.hasher.finalize())
    }
}

/// One entry of an object being streamed in canonical (sorted) order.
///
/// `Generated` stands for the root `meta.generated` entry, whose value is
/// always [`CANONICAL_GENERATED`] in a hash projection regardless of the
/// authored value (or its absence).  Representing it without a `&Value`
/// keeps the per-depth scratch buffers reusable at a single lifetime.
#[derive(Clone, Copy)]
enum HashEntry<'a> {
    Real(&'a str, &'a Value, u64),
    Generated(u64),
}

impl HashEntry<'_> {
    fn key(&self) -> &str {
        match self {
            HashEntry::Real(k, _, _) => k,
            HashEntry::Generated(_) => "generated",
        }
    }

    fn packed(&self) -> u64 {
        match self {
            HashEntry::Real(_, _, packed) => *packed,
            HashEntry::Generated(packed) => *packed,
        }
    }
}

fn write_indent_hash(depth: usize, sink: &mut HashSink) {
    const SPACES: &str = "                                ";
    let mut remaining = depth.saturating_mul(2);
    while remaining >= SPACES.len() {
        sink.push_str(SPACES);
        remaining -= SPACES.len();
    }
    if remaining > 0 {
        if let Some(chunk) = SPACES.get(..remaining) {
            sink.push_str(chunk);
        }
    }
}

fn write_json_string_hash(s: &str, sink: &mut HashSink) {
    const HEX: &[u8; 16] = b"0123456789abcdef";

    sink.push_byte(b'"');
    // Single pass: copy unescaped chunks verbatim, escape specials inline.
    // (A separate "needs escaping?" pre-scan would re-read every byte.)
    let mut start = 0usize;
    for (i, &b) in s.as_bytes().iter().enumerate() {
        let esc = match b {
            b'"' => "\\\"",
            b'\\' => "\\\\",
            0x08 => "\\b",
            0x0C => "\\f",
            b'\n' => "\\n",
            b'\r' => "\\r",
            b'\t' => "\\t",
            0x00..=0x1F => {
                if start < i {
                    if let Some(chunk) = s.get(start..i) {
                        sink.push_str(chunk);
                    }
                }
                let hi = HEX.get(usize::from(b >> 4)).copied().unwrap_or(b'0');
                let lo = HEX.get(usize::from(b & 0x0F)).copied().unwrap_or(b'0');
                sink.push_str("\\u00");
                sink.push_byte(hi);
                sink.push_byte(lo);
                start = i + 1;
                continue;
            }
            _ => continue,
        };
        if start < i {
            if let Some(chunk) = s.get(start..i) {
                sink.push_str(chunk);
            }
        }
        sink.push_str(esc);
        start = i + 1;
    }
    if start < s.len() {
        if let Some(tail) = s.get(start..) {
            sink.push_str(tail);
        }
    }
    sink.push_byte(b'"');
}

#[inline]
fn push_u64_decimal(sink: &mut HashSink, mut n: u64) {
    if n == 0 {
        sink.push_byte(b'0');
        return;
    }
    let mut buf = [0u8; 20];
    let mut i = buf.len();
    while n > 0 {
        i -= 1;
        buf[i] = b'0' + ((n % 10) as u8);
        n /= 10;
    }
    if let Some(chunk) = buf.get(i..) {
        sink.push_bytes(chunk);
    }
}

#[inline]
fn push_i64_decimal(sink: &mut HashSink, n: i64) {
    if n < 0 {
        sink.push_byte(b'-');
        push_u64_decimal(sink, n.unsigned_abs());
    } else {
        push_u64_decimal(sink, n as u64);
    }
}

fn write_json_number_hash(n: &Number, sink: &mut HashSink, ryu_buf: &mut ryu_js::Buffer) {
    if let Some(u) = n.as_u64() {
        if u <= MAX_SAFE_INTEGER_U64 {
            push_u64_decimal(sink, u);
        } else {
            sink.push_str(ryu_buf.format_finite(u as f64));
        }
    } else if let Some(i) = n.as_i64() {
        if (-MAX_SAFE_INTEGER_I64..=MAX_SAFE_INTEGER_I64).contains(&i) {
            push_i64_decimal(sink, i);
        } else {
            sink.push_str(ryu_buf.format_finite(i as f64));
        }
    } else if let Some(f) = n.as_f64() {
        if f.is_finite() {
            sink.push_str(ryu_buf.format_finite(f));
        } else {
            sink.push_str("null");
        }
    } else {
        sink.push_str("null");
    }
}

struct HashWriteState<'a> {
    sink: HashSink,
    ryu_buf: ryu_js::Buffer,
    scratch: Vec<Vec<HashEntry<'a>>>,
}

/// Streams `value` in canonical form into `state.sink`, sorting object keys on
/// the fly (UTF-16 code-unit order) without cloning or reordering the AST.
///
/// `suffixes` are the remaining drop-path suffixes applying at this node;
/// they mirror [`drop_at`] semantics exactly: a terminal `Field(k)` suffix
/// removes that object entry, longer suffixes propagate to matching fields,
/// and a leading `ArrayWildcard` propagates to every array element.  When
/// `meta_enabled` is set, the root object's `meta` child (when an object)
/// gets the hash-projection treatment from [`apply_projection`] with
/// `strip_hash = true`: `datasetHash` is omitted and `generated` is always
/// emitted as [`CANONICAL_GENERATED`] (inserted when absent, and even when a
/// drop path named it, since canonicalisation runs after drops).
///
/// `state.scratch` holds one reusable entry buffer per nesting depth so
/// sorting small objects does not allocate per object.
fn write_hash_value<'a>(
    value: &'a Value,
    depth: usize,
    suffixes: &[&[DropSegment]],
    is_root_meta: bool,
    meta_enabled: bool,
    state: &mut HashWriteState<'a>,
) {
    match value {
        Value::Null => state.sink.push_str("null"),
        Value::Bool(b) => state.sink.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => write_json_number_hash(n, &mut state.sink, &mut state.ryu_buf),
        Value::String(s) => write_json_string_hash(s, &mut state.sink),
        Value::Array(items) => {
            if items.is_empty() {
                state.sink.push_str("[]");
                return;
            }
            let mut elem_suffixes: Vec<&[DropSegment]> = Vec::new();
            for suffix in suffixes {
                if suffix.len() > 1 && matches!(suffix.first(), Some(DropSegment::ArrayWildcard)) {
                    elem_suffixes.push(&suffix[1..]);
                }
            }
            state.sink.push_str("[\n");
            let child_depth = depth.saturating_add(1);
            for (idx, item) in items.iter().enumerate() {
                if idx > 0 {
                    state.sink.push_str(",\n");
                }
                write_indent_hash(child_depth, &mut state.sink);
                write_hash_value(
                    item,
                    child_depth,
                    &elem_suffixes,
                    false,
                    meta_enabled,
                    state,
                );
            }
            state.sink.push_byte(b'\n');
            write_indent_hash(depth, &mut state.sink);
            state.sink.push_byte(b']');
        }
        Value::Object(map) => {
            if state.scratch.len() <= depth {
                state.scratch.resize_with(depth.saturating_add(1), Vec::new);
            }
            let mut entries = std::mem::take(&mut state.scratch[depth]);
            entries.clear();
            for (k, v) in map.iter() {
                let key = k.as_str();
                if is_root_meta {
                    if key == "datasetHash" {
                        continue;
                    }
                    if key == "generated" {
                        entries.push(HashEntry::Generated(packed_sort_key("generated")));
                        continue;
                    }
                }
                let dropped = suffixes.iter().any(|suffix| {
                    suffix.len() == 1
                        && matches!(suffix.first(), Some(DropSegment::Field(f)) if f.as_str() == key)
                });
                if dropped {
                    continue;
                }
                entries.push(HashEntry::Real(key, v, packed_sort_key(key)));
            }
            if is_root_meta && !map.contains_key("generated") {
                entries.push(HashEntry::Generated(packed_sort_key("generated")));
            }
            entries.sort_unstable_by(|a, b| {
                let (pa, pb) = (a.packed(), b.packed());
                if pa != pb && (pa | pb) & 0x8080_8080_8080_8080 == 0 {
                    pa.cmp(&pb)
                } else {
                    cmp_utf16(a.key(), b.key())
                }
            });
            if entries.is_empty() {
                entries.clear();
                state.scratch[depth] = entries;
                state.sink.push_str("{}");
                return;
            }
            state.sink.push_str("{\n");
            let child_depth = depth.saturating_add(1);
            for (idx, entry) in entries.iter().enumerate() {
                if idx > 0 {
                    state.sink.push_str(",\n");
                }
                write_indent_hash(child_depth, &mut state.sink);
                match entry {
                    HashEntry::Generated(_) => {
                        write_json_string_hash("generated", &mut state.sink);
                        state.sink.push_str(": ");
                        write_json_string_hash(CANONICAL_GENERATED, &mut state.sink);
                    }
                    HashEntry::Real(key, child, _) => {
                        write_json_string_hash(key, &mut state.sink);
                        state.sink.push_str(": ");
                        let mut child_suffixes: Vec<&[DropSegment]> = Vec::new();
                        for suffix in suffixes {
                            if let Some(DropSegment::Field(field)) = suffix.first() {
                                if field.as_str() == *key && suffix.len() > 1 {
                                    child_suffixes.push(&suffix[1..]);
                                }
                            }
                        }
                        let child_is_root_meta = meta_enabled
                            && depth == 0
                            && *key == "meta"
                            && matches!(child, Value::Object(_));
                        write_hash_value(
                            child,
                            child_depth,
                            &child_suffixes,
                            child_is_root_meta,
                            meta_enabled,
                            state,
                        );
                    }
                }
            }
            state.sink.push_byte(b'\n');
            write_indent_hash(depth, &mut state.sink);
            state.sink.push_byte(b'}');
            entries.clear();
            state.scratch[depth] = entries;
        }
    }
}

/// Computes the lowercase 64-character SHA-256 hex digest of the canonical projection
/// of `dataset` (with `meta.datasetHash` excluded).
///
/// The input is never cloned or mutated: drop paths are honoured during the
/// streaming traversal and the formatted output goes straight into the
/// hasher through a bounded buffer.
pub fn hash(dataset: &Value, drops: &[&str]) -> Result<String, CanonicalError> {
    let parsed_drops = parse_drop_paths(drops)?;
    let suffixes: Vec<&[DropSegment]> = parsed_drops.iter().map(|p| p.segments()).collect();
    let mut state = HashWriteState {
        sink: HashSink::new(),
        ryu_buf: ryu_js::Buffer::new(),
        scratch: Vec::new(),
    };
    write_hash_value(dataset, 0, &suffixes, false, true, &mut state);
    state.sink.push_byte(b'\n');
    Ok(state.sink.finish())
}

const MAX_JSON_DEPTH: usize = 128;

/// A decoded JSON string: a borrowed input slice when the token contained no
/// escapes, otherwise the decoded owned string.
enum DecodedKey<'a> {
    Slice(&'a str),
    Owned(String),
}

impl DecodedKey<'_> {
    fn as_str(&self) -> &str {
        match self {
            DecodedKey::Slice(s) => s,
            DecodedKey::Owned(s) => s.as_str(),
        }
    }
}

/// One kept object entry of the direct parser, referencing the formatted
/// key/value segments already appended to the output buffer.
struct DirectEntry<'a> {
    key: DecodedKey<'a>,
    packed_key: u64,
    key_range: (usize, usize),
    value_range: (usize, usize),
    order: u32,
    generated: bool,
}

fn cmp_direct_entries(a: &DirectEntry<'_>, b: &DirectEntry<'_>) -> Ordering {
    // Packed order equals UTF-16 code-unit order when the first eight bytes
    // of both keys are ASCII (no high bits set); astral characters can
    // otherwise order differently in UTF-8 bytes vs UTF-16 code units.
    if a.packed_key != b.packed_key && (a.packed_key | b.packed_key) & 0x8080_8080_8080_8080 == 0 {
        return a.packed_key.cmp(&b.packed_key);
    }
    // Packed keys collided (shared eight-byte prefix or exact duplicates):
    // fall back to the full UTF-16 code-unit comparison.
    let ord = cmp_utf16(a.key.as_str(), b.key.as_str());
    ord.then_with(|| a.order.cmp(&b.order))
}

fn append_indent_bytes(out: &mut Vec<u8>, depth: usize) {
    const SPACES: &[u8] = b"                                ";
    let mut remaining = depth.saturating_mul(2);
    while remaining >= SPACES.len() {
        out.extend_from_slice(SPACES);
        remaining -= SPACES.len();
    }
    if remaining > 0 {
        if let Some(chunk) = SPACES.get(..remaining) {
            out.extend_from_slice(chunk);
        }
    }
}

/// Appends `prefix` followed by `depth` two-space indent levels as a single
/// buffer extend (the common case fits in the stack scratch).
fn append_separator_indent(out: &mut Vec<u8>, prefix: &[u8], depth: usize) {
    let indent_len = depth.saturating_mul(2);
    let total = prefix.len().saturating_add(indent_len);
    if total <= 128 {
        let mut buf = [0u8; 128];
        if let Some(dst) = buf.get_mut(..prefix.len()) {
            dst.copy_from_slice(prefix);
        }
        let mut i = prefix.len();
        while i < total {
            if let Some(slot) = buf.get_mut(i) {
                *slot = b' ';
            }
            i += 1;
        }
        if let Some(chunk) = buf.get(..total) {
            out.extend_from_slice(chunk);
        }
    } else {
        out.extend_from_slice(prefix);
        append_indent_bytes(out, depth);
    }
}

fn append_escaped_json_string(out: &mut Vec<u8>, s: &str) {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    out.push(b'"');
    let mut start = 0usize;
    for (i, &b) in s.as_bytes().iter().enumerate() {
        let esc: &[u8] = match b {
            b'"' => b"\\\"",
            b'\\' => b"\\\\",
            0x08 => b"\\b",
            0x0C => b"\\f",
            b'\n' => b"\\n",
            b'\r' => b"\\r",
            b'\t' => b"\\t",
            0x00..=0x1F => {
                if start < i {
                    if let Some(chunk) = s.get(start..i) {
                        out.extend_from_slice(chunk.as_bytes());
                    }
                }
                out.extend_from_slice(b"\\u00");
                out.push(HEX.get(usize::from(b >> 4)).copied().unwrap_or(b'0'));
                out.push(HEX.get(usize::from(b & 0x0F)).copied().unwrap_or(b'0'));
                start = i + 1;
                continue;
            }
            _ => continue,
        };
        if start < i {
            if let Some(chunk) = s.get(start..i) {
                out.extend_from_slice(chunk.as_bytes());
            }
        }
        out.extend_from_slice(esc);
        start = i + 1;
    }
    if start < s.len() {
        if let Some(tail) = s.get(start..) {
            out.extend_from_slice(tail.as_bytes());
        }
    }
    out.push(b'"');
}

fn append_formatted_string(
    out: &mut Vec<u8>,
    token: &DecodedKey<'_>,
    token_range: Option<(usize, usize)>,
    src_bytes: &[u8],
) {
    match token {
        // No escapes in the source token: its raw token bytes (quotes
        // included) are already in canonical escaped form, so the whole
        // token range can be copied verbatim in a single extend.
        DecodedKey::Slice(_) => {
            let copied = token_range.and_then(|(start, end)| src_bytes.get(start..end));
            match copied {
                Some(chunk) => out.extend_from_slice(chunk),
                None => match token {
                    DecodedKey::Slice(s) => {
                        out.push(b'"');
                        out.extend_from_slice(s.as_bytes());
                        out.push(b'"');
                    }
                    DecodedKey::Owned(s) => append_escaped_json_string(out, s),
                },
            }
        }
        DecodedKey::Owned(s) => append_escaped_json_string(out, s),
    }
}

/// Packs the first eight bytes of `s` big-endian into a `u64` (zero padded),
/// giving a one-integer lexicographic comparison for most key pairs.  Equal
/// packed values fall back to the full UTF-16 comparison.
fn packed_sort_key(s: &str) -> u64 {
    let bytes = s.as_bytes();
    let n = bytes.len().min(8);
    let mut arr = [0u8; 8];
    if let Some(chunk) = bytes.get(..n) {
        arr[..n].copy_from_slice(chunk);
    }
    u64::from_be_bytes(arr)
}

/// SWAR test: does this 8-byte word contain `"`, `\`, or a control byte
/// (`< 0x20`)?  Exact (no false positives/negatives) for all byte values.
#[inline]
fn swar_string_has_special(word: u64) -> bool {
    #[inline]
    fn has_zero_byte(v: u64) -> bool {
        v.wrapping_sub(0x0101_0101_0101_0101) & !v & 0x8080_8080_8080_8080 != 0
    }
    let quote = has_zero_byte(word ^ 0x2222_2222_2222_2222);
    let backslash = has_zero_byte(word ^ 0x5C5C_5C5C_5C5C_5C5C);
    let control = word.wrapping_sub(0x2020_2020_2020_2020) & !word & 0x8080_8080_8080_8080 != 0;
    quote || backslash || control
}

fn append_u64_decimal(out: &mut Vec<u8>, mut n: u64) {
    if n == 0 {
        out.push(b'0');
        return;
    }
    let mut buf = [0u8; 20];
    let mut i = buf.len();
    while n > 0 {
        i -= 1;
        buf[i] = b'0' + ((n % 10) as u8);
        n /= 10;
    }
    if let Some(chunk) = buf.get(i..) {
        out.extend_from_slice(chunk);
    }
}

fn append_json_number(out: &mut Vec<u8>, n: &Number, ryu_buf: &mut ryu_js::Buffer) {
    if let Some(u) = n.as_u64() {
        if u <= MAX_SAFE_INTEGER_U64 {
            append_u64_decimal(out, u);
        } else {
            out.extend_from_slice(ryu_buf.format_finite(u as f64).as_bytes());
        }
    } else if let Some(i) = n.as_i64() {
        if (-MAX_SAFE_INTEGER_I64..=MAX_SAFE_INTEGER_I64).contains(&i) {
            if i < 0 {
                out.push(b'-');
                append_u64_decimal(out, i.unsigned_abs());
            } else {
                append_u64_decimal(out, i as u64);
            }
        } else {
            out.extend_from_slice(ryu_buf.format_finite(i as f64).as_bytes());
        }
    } else if let Some(f) = n.as_f64() {
        if f.is_finite() {
            out.extend_from_slice(ryu_buf.format_finite(f).as_bytes());
        } else {
            out.extend_from_slice(b"null");
        }
    } else {
        out.extend_from_slice(b"null");
    }
}

/// Single-pass canonicalising JSON parser for [`hash_json_str_direct`].
///
/// Instead of materialising a `Value` tree, it appends the canonical
/// formatted rendering of each value directly to `out`.  Arrays are emitted
/// in order as they are parsed; objects buffer their entries' formatted
/// segments in `out`, sort the entry descriptors by decoded key, and then
/// rewrite the object's segment in sorted order through the reusable
/// `assembly` buffer.  Drop paths and the root-`meta` hash rules are folded
/// into the parse (dropped entry segments are truncated away), mirroring
/// [`drop_at`] + [`with_canonical_meta`] + [`strip_dataset_hash`] semantics.
struct DirectParser<'a> {
    src: &'a str,
    bytes: &'a [u8],
    pos: usize,
    out: Vec<u8>,
    assembly: Vec<u8>,
    scratch: Vec<Vec<DirectEntry<'a>>>,
    ryu_buf: ryu_js::Buffer,
}

impl<'a> DirectParser<'a> {
    fn new(src: &'a str) -> Self {
        let capacity = src.len().saturating_add(src.len() / 8).saturating_add(64);
        Self {
            src,
            bytes: src.as_bytes(),
            pos: 0,
            out: Vec::with_capacity(capacity),
            assembly: Vec::new(),
            scratch: Vec::new(),
            ryu_buf: ryu_js::Buffer::new(),
        }
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn bump(&mut self) -> Option<u8> {
        let b = self.peek()?;
        self.pos += 1;
        Some(b)
    }

    fn skip_ws(&mut self) {
        if let Some(rest) = self.bytes.get(self.pos..) {
            let n = rest
                .iter()
                .take_while(|&&b| matches!(b, b' ' | b'\t' | b'\n' | b'\r'))
                .count();
            self.pos = self.pos.saturating_add(n);
        }
    }

    fn err(&self, message: &str) -> CanonicalError {
        CanonicalError::InvalidJson {
            message: format!("{message} at byte {}", self.pos),
        }
    }

    fn expect_bytes(&mut self, literal: &[u8]) -> Result<(), CanonicalError> {
        let end = self.pos.saturating_add(literal.len());
        if self.bytes.get(self.pos..end) == Some(literal) {
            self.pos = end;
            Ok(())
        } else {
            Err(self.err("unexpected token"))
        }
    }

    fn parse_hex4(&mut self) -> Result<u16, CanonicalError> {
        let mut val = 0u16;
        for _ in 0..4 {
            let Some(b) = self.bump() else {
                return Err(self.err("EOF while parsing \\u escape"));
            };
            let digit = match b {
                b'0'..=b'9' => b - b'0',
                b'a'..=b'f' => b - b'a' + 10,
                b'A'..=b'F' => b - b'A' + 10,
                _ => return Err(self.err("invalid hex digit in \\u escape")),
            };
            val = (val << 4) | u16::from(digit);
        }
        Ok(val)
    }

    fn parse_escape(&mut self, buf: &mut String) -> Result<(), CanonicalError> {
        let Some(esc) = self.bump() else {
            return Err(self.err("EOF while parsing string escape"));
        };
        match esc {
            b'"' => buf.push('"'),
            b'\\' => buf.push('\\'),
            b'/' => buf.push('/'),
            b'b' => buf.push('\u{0008}'),
            b'f' => buf.push('\u{000C}'),
            b'n' => buf.push('\n'),
            b'r' => buf.push('\r'),
            b't' => buf.push('\t'),
            b'u' => {
                let code = self.parse_hex4()?;
                if (0xD800..=0xDBFF).contains(&code) {
                    if self.bump() != Some(b'\\') || self.bump() != Some(b'u') {
                        return Err(self.err("lone high surrogate in string"));
                    }
                    let low = self.parse_hex4()?;
                    if !(0xDC00..=0xDFFF).contains(&low) {
                        return Err(self.err("invalid low surrogate in string"));
                    }
                    let cp =
                        0x10000 + ((u32::from(code) - 0xD800) << 10) + (u32::from(low) - 0xDC00);
                    let ch = char::from_u32(cp)
                        .ok_or_else(|| self.err("invalid Unicode surrogate pair"))?;
                    buf.push(ch);
                } else if (0xDC00..=0xDFFF).contains(&code) {
                    return Err(self.err("lone low surrogate in string"));
                } else {
                    let ch = char::from_u32(u32::from(code))
                        .ok_or_else(|| self.err("invalid Unicode code point"))?;
                    buf.push(ch);
                }
            }
            _ => return Err(self.err("invalid escape sequence in string")),
        }
        Ok(())
    }

    fn parse_string_token(
        &mut self,
    ) -> Result<(DecodedKey<'a>, Option<(usize, usize)>), CanonicalError> {
        let token_start = self.pos;
        if self.bump() != Some(b'"') {
            return Err(self.err("expected '\"'"));
        }
        let src = self.src;
        let bytes = self.bytes;
        let mut out: Option<String> = None;
        let mut chunk_start = self.pos;
        let mut pos = self.pos;
        // Bytes consumed since the last escape (or the opening quote).  The
        // first few bytes of each segment are scanned bytewise (most keys
        // and short strings end there); longer runs use the SWAR fast path.
        let mut segment_bytes = 0usize;
        loop {
            if pos >= bytes.len() {
                self.pos = pos;
                return Err(self.err("EOF while parsing a string"));
            }
            if segment_bytes >= 8 && pos + 8 <= bytes.len() {
                let mut arr = [0u8; 8];
                if let Some(chunk) = bytes.get(pos..pos + 8) {
                    arr.copy_from_slice(chunk);
                }
                if !swar_string_has_special(u64::from_le_bytes(arr)) {
                    pos += 8;
                    segment_bytes += 8;
                    continue;
                }
            }
            let Some(&b) = bytes.get(pos) else {
                self.pos = pos;
                return Err(self.err("EOF while parsing a string"));
            };
            match b {
                b'"' => {
                    let tail = src
                        .get(chunk_start..pos)
                        .ok_or_else(|| self.err("invalid UTF-8 boundary in string"))?;
                    self.pos = pos + 1;
                    return Ok(match out {
                        Some(mut s) => {
                            s.push_str(tail);
                            (DecodedKey::Owned(s), None)
                        }
                        None => (DecodedKey::Slice(tail), Some((token_start, pos + 1))),
                    });
                }
                0x00..=0x1F => {
                    self.pos = pos;
                    return Err(self.err("control character while parsing a string"));
                }
                b'\\' => {
                    let head = src
                        .get(chunk_start..pos)
                        .ok_or_else(|| self.err("invalid UTF-8 boundary in string"))?;
                    let buf = out.get_or_insert_with(|| String::with_capacity(head.len() + 16));
                    buf.push_str(head);
                    self.pos = pos + 1;
                    self.parse_escape(buf)?;
                    pos = self.pos;
                    chunk_start = pos;
                    segment_bytes = 0;
                }
                _ => {
                    pos += 1;
                    segment_bytes += 1;
                }
            }
        }
    }

    fn parse_number_token(&mut self) -> Result<(Number, Option<(usize, usize)>), CanonicalError> {
        let start = self.pos;
        let negative = if self.peek() == Some(b'-') {
            self.pos += 1;
            true
        } else {
            false
        };

        let mut magnitude: u64 = 0;
        let mut magnitude_overflow = false;
        match self.peek() {
            Some(b'0') => {
                self.pos += 1;
                if matches!(self.peek(), Some(b'0'..=b'9')) {
                    return Err(self.err("leading zero in number"));
                }
            }
            Some(b'1'..=b'9') => {
                while matches!(self.peek(), Some(b'0'..=b'9')) {
                    let digit = self.peek().unwrap_or(b'0').wrapping_sub(b'0');
                    if !magnitude_overflow {
                        match magnitude
                            .checked_mul(10)
                            .and_then(|m| m.checked_add(u64::from(digit)))
                        {
                            Some(v) => magnitude = v,
                            None => magnitude_overflow = true,
                        }
                    }
                    self.pos += 1;
                }
            }
            _ => return Err(self.err("expected digit in number")),
        }

        let mut is_float = false;
        if self.peek() == Some(b'.') {
            is_float = true;
            self.pos += 1;
            if !matches!(self.peek(), Some(b'0'..=b'9')) {
                return Err(self.err("expected digit after decimal point"));
            }
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }

        if matches!(self.peek(), Some(b'e' | b'E')) {
            is_float = true;
            self.pos += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.pos += 1;
            }
            if !matches!(self.peek(), Some(b'0'..=b'9')) {
                return Err(self.err("expected digit in exponent"));
            }
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }

        let raw = self
            .src
            .get(start..self.pos)
            .ok_or_else(|| self.err("invalid UTF-8 boundary in number"))?;

        // Safe integers are already in canonical decimal form: the caller
        // can copy the raw token range verbatim instead of reformatting.
        if !is_float && !magnitude_overflow && raw != "-0" && magnitude <= MAX_SAFE_INTEGER_U64 {
            let num = if negative {
                Number::from(-(magnitude as i64))
            } else {
                Number::from(magnitude)
            };
            return Ok((num, Some((start, self.pos))));
        }

        if !is_float && raw != "-0" {
            if negative {
                if let Ok(i) = raw.parse::<i64>() {
                    return Ok((Number::from(i), None));
                }
            } else if let Ok(u) = raw.parse::<u64>() {
                return Ok((Number::from(u), None));
            }
        }

        // std `f64` parsing is Eisel-Lemire single-rounding, matching V8.
        let f: f64 = raw.parse().map_err(|_| self.err("invalid float literal"))?;
        let num = Number::from_f64(f).ok_or_else(|| self.err("number out of f64 range"))?;
        Ok((num, None))
    }

    fn parse_value_direct(
        &mut self,
        depth: usize,
        suffixes: &[&[DropSegment]],
        is_root_meta: bool,
        meta_enabled: bool,
    ) -> Result<(), CanonicalError> {
        if depth > MAX_JSON_DEPTH {
            return Err(self.err("recursion limit exceeded"));
        }
        self.skip_ws();
        let Some(b) = self.peek() else {
            return Err(self.err("unexpected EOF while parsing JSON"));
        };
        match b {
            b'n' => {
                self.expect_bytes(b"null")?;
                self.out.extend_from_slice(b"null");
            }
            b't' => {
                self.expect_bytes(b"true")?;
                self.out.extend_from_slice(b"true");
            }
            b'f' => {
                self.expect_bytes(b"false")?;
                self.out.extend_from_slice(b"false");
            }
            b'"' => {
                let (token, token_range) = self.parse_string_token()?;
                let bytes = self.bytes;
                append_formatted_string(&mut self.out, &token, token_range, bytes);
            }
            b'[' => self.parse_array_direct(depth, suffixes, meta_enabled)?,
            b'{' => self.parse_object_direct(depth, suffixes, is_root_meta, meta_enabled)?,
            b'-' | b'0'..=b'9' => {
                let (num, raw_range) = self.parse_number_token()?;
                let bytes = self.bytes;
                let copied = raw_range.and_then(|(s, e)| bytes.get(s..e));
                match copied {
                    Some(chunk) => self.out.extend_from_slice(chunk),
                    None => append_json_number(&mut self.out, &num, &mut self.ryu_buf),
                }
            }
            _ => return Err(self.err("expected JSON value")),
        }
        Ok(())
    }

    fn parse_array_direct(
        &mut self,
        depth: usize,
        suffixes: &[&[DropSegment]],
        meta_enabled: bool,
    ) -> Result<(), CanonicalError> {
        self.pos += 1; // consume '['
        self.skip_ws();
        if self.peek() == Some(b']') {
            self.pos += 1;
            self.out.extend_from_slice(b"[]");
            return Ok(());
        }
        let mut elem_suffixes: Vec<&[DropSegment]> = Vec::new();
        for suffix in suffixes {
            if suffix.len() > 1 && matches!(suffix.first(), Some(DropSegment::ArrayWildcard)) {
                elem_suffixes.push(&suffix[1..]);
            }
        }
        let child_depth = depth.saturating_add(1);
        let mut idx = 0usize;
        loop {
            if idx == 0 {
                append_separator_indent(&mut self.out, b"[\n", child_depth);
            } else {
                append_separator_indent(&mut self.out, b",\n", child_depth);
            }
            self.parse_value_direct(child_depth, &elem_suffixes, false, meta_enabled)?;
            idx += 1;
            self.skip_ws();
            match self.bump() {
                Some(b',') => {}
                Some(b']') => break,
                _ => return Err(self.err("expected ',' or ']' in array")),
            }
        }
        append_separator_indent(&mut self.out, b"\n", depth);
        self.out.push(b']');
        Ok(())
    }

    fn parse_object_direct(
        &mut self,
        depth: usize,
        suffixes: &[&[DropSegment]],
        is_root_meta: bool,
        meta_enabled: bool,
    ) -> Result<(), CanonicalError> {
        self.pos += 1; // consume '{'
        self.skip_ws();
        let object_start = self.out.len();
        if self.scratch.len() <= depth {
            self.scratch.resize_with(depth.saturating_add(1), Vec::new);
        }
        let mut entries = std::mem::take(&mut self.scratch[depth]);
        entries.clear();
        let child_depth = depth.saturating_add(1);
        let mut saw_generated = false;
        let mut order = 0u32;

        if self.peek() == Some(b'}') {
            self.pos += 1;
        } else {
            loop {
                self.skip_ws();
                if self.peek() != Some(b'"') {
                    return Err(self.err("expected string key in object"));
                }
                let entry_start = self.out.len();
                let (key, key_token_range) = self.parse_string_token()?;
                let (keep, is_generated_meta, packed_key, child_suffixes, child_is_root_meta) = {
                    let key_str = key.as_str();
                    let generated = is_root_meta && key_str == "generated";
                    let dataset_hash = is_root_meta && key_str == "datasetHash";
                    let dropped = !generated
                        && !suffixes.is_empty()
                        && suffixes.iter().any(|suffix| {
                            suffix.len() == 1
                                && matches!(suffix.first(), Some(DropSegment::Field(f)) if f.as_str() == key_str)
                        });
                    let keep = !generated && !dataset_hash && !dropped;
                    let mut child_suffixes: Vec<&[DropSegment]> = Vec::new();
                    if keep && !suffixes.is_empty() {
                        for suffix in suffixes {
                            if let Some(DropSegment::Field(field)) = suffix.first() {
                                if field.as_str() == key_str && suffix.len() > 1 {
                                    child_suffixes.push(&suffix[1..]);
                                }
                            }
                        }
                    }
                    let candidate = keep && meta_enabled && depth == 0 && key_str == "meta";
                    (
                        keep,
                        generated,
                        packed_sort_key(key_str),
                        child_suffixes,
                        candidate,
                    )
                };
                self.skip_ws();
                if self.bump() != Some(b':') {
                    return Err(self.err("expected ':' after object key"));
                }
                // Kept keys are not copied into `out` during the parse:
                // slice keys are copied straight from the input token
                // range at assembly time, owned keys are re-escaped there.
                let mut key_range = (0usize, 0usize);
                if keep && matches!(key, DecodedKey::Slice(_)) {
                    key_range = key_token_range.unwrap_or((0, 0));
                }
                let value_start = self.out.len();
                self.parse_value_direct(
                    child_depth,
                    &child_suffixes,
                    child_is_root_meta,
                    meta_enabled,
                )?;
                let value_range = (value_start, self.out.len());
                if is_generated_meta {
                    saw_generated = true;
                    self.out.truncate(entry_start);
                    entries.push(DirectEntry {
                        key: DecodedKey::Slice("generated"),
                        packed_key: packed_sort_key("generated"),
                        key_range: (0, 0),
                        value_range: (0, 0),
                        order,
                        generated: true,
                    });
                } else if keep {
                    entries.push(DirectEntry {
                        key,
                        packed_key,
                        key_range,
                        value_range,
                        order,
                        generated: false,
                    });
                } else {
                    self.out.truncate(entry_start);
                }
                order = order.saturating_add(1);
                self.skip_ws();
                match self.bump() {
                    Some(b',') => {}
                    Some(b'}') => break,
                    _ => return Err(self.err("expected ',' or '}' in object")),
                }
            }
        }

        if is_root_meta && !saw_generated {
            entries.push(DirectEntry {
                key: DecodedKey::Slice("generated"),
                packed_key: packed_sort_key("generated"),
                key_range: (0, 0),
                value_range: (0, 0),
                order,
                generated: true,
            });
        }

        entries.sort_unstable_by(cmp_direct_entries);

        // Duplicate keys (last wins, per `JSON.parse`): after sorting by
        // (key, input order) duplicates are adjacent; keep the last of each run.
        let has_duplicate = entries.windows(2).any(|pair| {
            matches!(
                (pair.first(), pair.get(1)),
                (Some(a), Some(b)) if a.key.as_str() == b.key.as_str()
            )
        });
        if has_duplicate {
            let mut deduped: Vec<DirectEntry<'a>> = Vec::new();
            for entry in entries.into_iter() {
                let duplicate = matches!(
                    deduped.last(),
                    Some(last) if last.key.as_str() == entry.key.as_str()
                );
                if duplicate {
                    if let Some(last) = deduped.last_mut() {
                        *last = entry;
                    }
                } else {
                    deduped.push(entry);
                }
            }
            entries = deduped;
        }

        self.assembly.clear();
        {
            let src_bytes = self.bytes;
            let assembly = &mut self.assembly;
            let out = &self.out;
            if entries.is_empty() {
                assembly.extend_from_slice(b"{}");
            } else {
                for (idx, entry) in entries.iter().enumerate() {
                    if idx == 0 {
                        append_separator_indent(assembly, b"{\n", child_depth);
                    } else {
                        append_separator_indent(assembly, b",\n", child_depth);
                    }
                    if entry.generated {
                        assembly.extend_from_slice(b"\"generated\": ");
                        assembly.extend_from_slice(b"\"");
                        assembly.extend_from_slice(CANONICAL_GENERATED.as_bytes());
                        assembly.push(b'"');
                    } else {
                        match &entry.key {
                            DecodedKey::Slice(_) => {
                                if let Some(chunk) =
                                    src_bytes.get(entry.key_range.0..entry.key_range.1)
                                {
                                    assembly.extend_from_slice(chunk);
                                }
                            }
                            DecodedKey::Owned(s) => append_escaped_json_string(assembly, s),
                        }
                        assembly.extend_from_slice(b": ");
                        if let Some(chunk) = out.get(entry.value_range.0..entry.value_range.1) {
                            assembly.extend_from_slice(chunk);
                        }
                    }
                }
                append_separator_indent(assembly, b"\n", depth);
                assembly.push(b'}');
            }
        }
        self.out.truncate(object_start);
        self.out.extend_from_slice(&self.assembly);
        entries.clear();
        self.scratch[depth] = entries;
        Ok(())
    }

    fn parse_root_direct(&mut self, suffixes: &[&[DropSegment]]) -> Result<(), CanonicalError> {
        self.skip_ws();
        self.parse_value_direct(0, suffixes, false, true)?;
        self.skip_ws();
        if self.pos < self.bytes.len() {
            return Err(self.err("trailing characters after JSON value"));
        }
        Ok(())
    }
}

/// AST-free fast path for [`hash_json_str`]: canonicalise in a single pass
/// and SHA-256 the resulting buffer in one shot.
fn hash_json_str_direct(json: &str, drops: &[&str]) -> Result<String, CanonicalError> {
    let parsed_drops = parse_drop_paths(drops)?;
    let suffixes: Vec<&[DropSegment]> = parsed_drops.iter().map(|p| p.segments()).collect();
    let mut parser = DirectParser::new(json);
    parser.parse_root_direct(&suffixes)?;
    parser.out.push(b'\n');
    Ok(hex::encode(Sha256::digest(&parser.out)))
}

fn parse_json_str(json: &str) -> Result<Value, CanonicalError> {
    // `serde_json` is built with `float_roundtrip` (workspace `Cargo.toml`),
    // which parses floats with a single correct rounding (Eisel-Lemire via
    // lexical), matching V8 `JSON.parse` bit-for-bit on the live dataset.
    serde_json::from_str(json).map_err(|e| CanonicalError::InvalidJson {
        message: e.to_string(),
    })
}

/// Parses `json` and returns its canonical projected JSON string
/// (retaining `meta.datasetHash`), formatted identically to
/// `JSON.stringify(project(JSON.parse(json), { drop }), null, 2) + '\n'`.
pub fn project_json_str(json: &str, drops: &[&str]) -> Result<String, CanonicalError> {
    let mut value = parse_json_str(json)?;
    let parsed_drops = parse_drop_paths(drops)?;
    apply_projection(&mut value, &parsed_drops, false);
    Ok(canonical_json_bytes(&value))
}

/// Parses `json` and computes the lowercase 64-character SHA-256 hex digest of its
/// canonical projection (with `meta.datasetHash` excluded).
///
/// The fast path ([`hash_json_str_direct`]) canonicalises and hashes in a
/// single AST-free pass: building a `serde_json::Value` tree for the live
/// dataset costs more on its own (hundreds of thousands of string/`IndexMap`
/// allocations) than the entire target budget for this operation.  If the
/// direct parser rejects an input, the `serde_json` path below re-parses it
/// and either produces the digest (for inputs the direct parser is stricter
/// about) or surfaces the canonical `InvalidJson`/drop-path error with the
/// original error precedence (JSON first, then drop paths).
pub fn hash_json_str(json: &str, drops: &[&str]) -> Result<String, CanonicalError> {
    match hash_json_str_direct(json, drops) {
        Ok(digest) => Ok(digest),
        Err(_) => hash_json_str_via_value(json, drops),
    }
}

/// `serde_json`-based fallback for [`hash_json_str`]: parse into a `Value`,
/// mutate drops/`meta` in place, then stream sorted output into the hasher.
fn hash_json_str_via_value(json: &str, drops: &[&str]) -> Result<String, CanonicalError> {
    let mut value = parse_json_str(json)?;
    let parsed_drops = parse_drop_paths(drops)?;
    for path in &parsed_drops {
        drop_at(&mut value, path.segments());
    }
    with_canonical_meta(&mut value);
    strip_dataset_hash(&mut value);
    let mut state = HashWriteState {
        sink: HashSink::new(),
        ryu_buf: ryu_js::Buffer::new(),
        scratch: Vec::new(),
    };
    write_hash_value(&value, 0, &[], false, false, &mut state);
    state.sink.push_byte(b'\n');
    Ok(state.sink.finish())
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;
    use serde_json::json;
    use std::path::Path;
    use std::time::Instant;

    const DROPS: [&str; 4] = [
        "people[].timeline",
        "institutions[].timeline",
        "meta.shippedKB",
        "meta.datasetKB",
    ];

    fn fixture() -> Value {
        json!({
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
        })
    }

    #[test]
    fn canonical_ts_fixture_exact_hashes_and_projection() {
        let base = fixture();
        let base_hash = hash(&base, &DROPS).unwrap();
        assert_eq!(
            base_hash,
            "6f871500a91f180c28af75b6c47b2da5be99ccd675993b03b23aa49dc605f90d"
        );
        assert_eq!(base_hash.len(), 64);
        assert!(base_hash
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')));

        // 1. Key order is not meaning.
        let mut reordered_meta = Map::new();
        reordered_meta.insert("datasetKB".into(), json!(233));
        reordered_meta.insert("datasetHash".into(), json!("not-the-real-one"));
        reordered_meta.insert("shippedKB".into(), json!(412));
        reordered_meta.insert("jurisdiction".into(), json!("Ruritania"));
        reordered_meta.insert("generated".into(), json!("2026-11-12T03:04:05.000Z"));
        let mut reordered_root = Map::new();
        reordered_root.insert("institutions".into(), base["institutions"].clone());
        reordered_root.insert("people".into(), base["people"].clone());
        reordered_root.insert("meta".into(), Value::Object(reordered_meta));
        assert_eq!(
            hash(&Value::Object(reordered_root), &DROPS).unwrap(),
            base_hash
        );

        // 2. Array order is meaning; dropped arrays are still dropped.
        let mut reordered_people = fixture();
        reordered_people["people"].as_array_mut().unwrap().reverse();
        assert_ne!(hash(&reordered_people, &DROPS).unwrap(), base_hash);

        let mut reordered_timeline = fixture();
        reordered_timeline["people"][0]["timeline"] = json!([{ "from": 1961, "to": 1956 }]);
        assert_eq!(hash(&reordered_timeline, &DROPS).unwrap(), base_hash);

        // 3. Build timestamp does not change hash; projection carries fixed timestamp.
        let mut later = fixture();
        later["meta"]["generated"] = json!("2027-01-01T00:00:00.000Z");
        assert_eq!(hash(&later, &DROPS).unwrap(), base_hash);
        let projected = project(&base, &DROPS).unwrap();
        assert_eq!(projected["meta"]["generated"], CANONICAL_GENERATED);
        assert_eq!(projected["meta"]["datasetHash"], "not-the-real-one");

        // 4. Dropped paths do not change hash.
        let mut changed_dropped = fixture();
        changed_dropped["people"][0]["timeline"] = json!([{ "from": 1900, "to": 1999 }]);
        changed_dropped["institutions"][0]["timeline"] = json!([]);
        changed_dropped["meta"]["shippedKB"] = json!(9999);
        changed_dropped["meta"]["datasetKB"] = json!(1);
        assert_eq!(hash(&changed_dropped, &DROPS).unwrap(), base_hash);

        // 5. Non-dropped authored fields change hash.
        let mut changed_tagline = fixture();
        changed_tagline["people"][0]["tagline"] = json!("A different sentence entirely");
        assert_ne!(hash(&changed_tagline, &DROPS).unwrap(), base_hash);

        let mut changed_meta = fixture();
        changed_meta["meta"]["jurisdiction"] = json!("Elsewhere");
        assert_ne!(hash(&changed_meta, &DROPS).unwrap(), base_hash);

        // 6. Two calls agree; meta.datasetHash does not change hash.
        assert_eq!(hash(&fixture(), &DROPS).unwrap(), base_hash);
        let mut changed_self_hash = fixture();
        changed_self_hash["meta"]["datasetHash"] = json!("aaaaaaaaaaaaaaaa");
        assert_eq!(hash(&changed_self_hash, &DROPS).unwrap(), base_hash);

        // 7. project does not mutate input.
        let input = fixture();
        let _ = project(&input, &DROPS).unwrap();
        assert_eq!(input["meta"]["generated"], "2026-11-12T03:04:05.000Z");
        assert_eq!(input["meta"]["shippedKB"], 412);
        assert_eq!(input["people"][0]["timeline"].as_array().unwrap().len(), 1);

        // 8. Without drops, hash differs and timeline/sizes survive.
        let no_drops_hash = hash(&base, &[]).unwrap();
        assert_eq!(
            no_drops_hash,
            "243a4c9336592e05d0fae34c67f1735fd1c89c0d70e47e4287b7569b764949a6"
        );
        assert_ne!(no_drops_hash, base_hash);
        let projected_full = project(&base, &[]).unwrap();
        assert!(projected_full["people"][0]["timeline"].is_array());
        assert_eq!(projected_full["meta"]["shippedKB"], 412);

        // 9. Path naming nothing drops nothing.
        let short = json!({ "meta": { "generated": "x" }, "people": [{ "id": "a" }] });
        assert_eq!(
            hash(&short, &["people[].timeline", "meta.absent"]).unwrap(),
            hash(&short, &[]).unwrap()
        );
    }

    #[test]
    fn drop_path_errors_match_ts_messages_exactly() {
        let short = json!({ "meta": { "generated": "x" } });

        let err_empty = hash(&short, &[""]).unwrap_err();
        assert_eq!(err_empty, CanonicalError::EmptyDropPath);
        assert_eq!(
            err_empty.to_string(),
            "canonical: a drop path must be a non-empty string"
        );

        let err_ws = parse_drop_path("   \t\n\u{FEFF} ").unwrap_err();
        assert_eq!(err_ws, CanonicalError::EmptyDropPath);

        let err_seg = hash(&short, &["meta..x"]).unwrap_err();
        assert_eq!(
            err_seg,
            CanonicalError::EmptySegment {
                path: "meta..x".into()
            }
        );
        assert_eq!(
            err_seg.to_string(),
            "canonical: drop path \"meta..x\" has an empty segment"
        );

        assert_eq!(
            parse_drop_path(".meta").unwrap_err().to_string(),
            "canonical: drop path \".meta\" has an empty segment"
        );
        assert_eq!(
            parse_drop_path("meta.").unwrap_err().to_string(),
            "canonical: drop path \"meta.\" has an empty segment"
        );

        let err_arr = hash(&short, &["[].x"]).unwrap_err();
        assert_eq!(
            err_arr,
            CanonicalError::EmptyArrayName {
                path: "[].x".into()
            }
        );
        assert_eq!(
            err_arr.to_string(),
            "canonical: drop path \"[].x\" has an empty array name"
        );

        assert_eq!(
            parse_drop_path("people.[]").unwrap_err().to_string(),
            "canonical: drop path \"people.[]\" has an empty array name"
        );
    }

    #[test]
    fn parse_drop_path_and_edge_drop_cases() {
        let parsed = parse_drop_path("people[].timeline").unwrap();
        assert_eq!(
            parsed.segments(),
            &[
                DropSegment::Field("people".into()),
                DropSegment::ArrayWildcard,
                DropSegment::Field("timeline".into()),
            ]
        );
        assert!(!parsed.is_empty());

        // Trailing [] wildcard visits elements then finishes without deleting elements.
        let val = json!({ "meta": {}, "people": [{ "id": 1 }, { "id": 2 }] });
        let projected = project(&val, &["people[]"]).unwrap();
        assert_eq!(projected["people"].as_array().unwrap().len(), 2);

        // Non-object meta (array, null, primitive) and non-object root are left untouched.
        assert_eq!(
            project(&json!({ "meta": null }), &[]).unwrap(),
            json!({ "meta": null })
        );
        assert_eq!(
            project(&json!({ "meta": [1, 2] }), &[]).unwrap(),
            json!({ "meta": [1, 2] })
        );
        assert_eq!(
            project(&json!({ "meta": "x" }), &[]).unwrap(),
            json!({ "meta": "x" })
        );
        assert_eq!(
            project(&json!([{"b": 1, "a": 2}]), &[]).unwrap(),
            json!([{"a": 2, "b": 1}])
        );
        assert_eq!(
            canonical_json_bytes(&json!([{"b": 1, "a": 2}])),
            "[\n  {\n    \"b\": 1,\n    \"a\": 2\n  }\n]\n"
        );

        // meta: {} receives generated = CANONICAL_GENERATED.
        let with_empty_meta = project(&json!({ "meta": {} }), &[]).unwrap();
        assert_eq!(with_empty_meta["meta"]["generated"], CANONICAL_GENERATED);
    }

    #[test]
    fn ecmascript_json_stringify_parity_floats_strings_utf16_and_json_str() {
        let mut root = Map::new();
        let mut meta = Map::new();
        meta.insert("generated".into(), json!("x"));
        meta.insert("datasetHash".into(), json!("ignored"));
        meta.insert(
            "floats".into(),
            Value::Array(vec![
                json!(0.0),
                Value::Number(Number::from_f64(-0.0).unwrap()),
                json!(1.0),
                json!(-1.0),
                json!(0.55),
                json!(1e20_f64),
                json!(1e21_f64),
                json!(-1e21_f64),
                json!(1e-6_f64),
                json!(1e-7_f64),
                json!(2.225_073_858_507_201_4e-308_f64),
                json!(5e-324_f64),
                json!(f64::MAX),
            ]),
        );
        meta.insert(
            "strings".into(),
            json!([
                "", "\"", "\\", "\u{0008}", "\u{000c}", "\n", "\r", "\t", "\u{0000}", "\u{001b}",
                "/", "\u{007f}", "\u{0080}", "\u{2028}", "😀"
            ]),
        );
        meta.insert("emptyObj".into(), json!({}));
        meta.insert("emptyArr".into(), json!([]));

        root.insert("meta".into(), Value::Object(meta));
        root.insert("\u{FFFF}".into(), json!(1));
        root.insert("\u{E000}".into(), json!(2));
        root.insert("😀".into(), json!(3));
        root.insert("𐀀".into(), json!(4));
        root.insert("a".into(), json!(5));
        root.insert("".into(), json!(6));

        let val = Value::Object(root);
        let projected = project(&val, &[]).unwrap();
        let keys: Vec<&str> = projected
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        // UTF-16 code-unit order places surrogate pairs (U+10000, U+1F600) before U+E000 / U+FFFF.
        assert_eq!(
            keys,
            vec!["", "a", "meta", "𐀀", "😀", "\u{E000}", "\u{FFFF}"]
        );

        let formatted = canonical_json_bytes(&projected);
        let expected_projected = concat!(
            "{\n",
            "  \"\": 6,\n",
            "  \"a\": 5,\n",
            "  \"meta\": {\n",
            "    \"datasetHash\": \"ignored\",\n",
            "    \"emptyArr\": [],\n",
            "    \"emptyObj\": {},\n",
            "    \"floats\": [\n",
            "      0,\n",
            "      0,\n",
            "      1,\n",
            "      -1,\n",
            "      0.55,\n",
            "      100000000000000000000,\n",
            "      1e+21,\n",
            "      -1e+21,\n",
            "      0.000001,\n",
            "      1e-7,\n",
            "      2.2250738585072014e-308,\n",
            "      5e-324,\n",
            "      1.7976931348623157e+308\n",
            "    ],\n",
            "    \"generated\": \"1970-01-01T00:00:00.000Z\",\n",
            "    \"strings\": [\n",
            "      \"\",\n",
            "      \"\\\"\",\n",
            "      \"\\\\\",\n",
            "      \"\\b\",\n",
            "      \"\\f\",\n",
            "      \"\\n\",\n",
            "      \"\\r\",\n",
            "      \"\\t\",\n",
            "      \"\\u0000\",\n",
            "      \"\\u001b\",\n",
            "      \"/\",\n",
            "      \"\u{007f}\",\n",
            "      \"\u{0080}\",\n",
            "      \"\u{2028}\",\n",
            "      \"😀\"\n",
            "    ]\n",
            "  },\n",
            "  \"𐀀\": 4,\n",
            "  \"😀\": 3,\n",
            "  \"\u{E000}\": 2,\n",
            "  \"\u{FFFF}\": 1\n",
            "}\n",
        );
        assert_eq!(formatted, expected_projected);
        assert_eq!(
            hash(&val, &[]).unwrap(),
            "b230068fe065565774de61db6931f3925d6224beb5a2170801458273f9b87fa7"
        );
        // The direct (AST-free) string path must order astral keys by
        // UTF-16 code units exactly like the `Value` path.
        assert_eq!(
            hash_json_str(&serde_json::to_string(&val).unwrap(), &[]).unwrap(),
            "b230068fe065565774de61db6931f3925d6224beb5a2170801458273f9b87fa7"
        );

        // Large integers above MAX_SAFE_INTEGER follow JS f64 precision.
        let big_ints = json!([
            9_007_199_254_740_991_u64,
            9_007_199_254_740_992_u64,
            9_007_199_254_740_993_u64,
            9_007_199_254_740_995_u64,
            u64::MAX,
            i64::MIN,
        ]);
        assert_eq!(
            canonical_json_bytes(&big_ints),
            concat!(
                "[\n",
                "  9007199254740991,\n",
                "  9007199254740992,\n",
                "  9007199254740992,\n",
                "  9007199254740996,\n",
                "  18446744073709552000,\n",
                "  -9223372036854776000\n",
                "]\n"
            )
        );

        // JSON-str entrypoints match Value entrypoints, handle exact IEEE-754 float parsing,
        // and surface InvalidJson on malformed input.
        let json_input = serde_json::to_string(&fixture()).unwrap();
        assert_eq!(
            hash_json_str(&json_input, &DROPS).unwrap(),
            "6f871500a91f180c28af75b6c47b2da5be99ccd675993b03b23aa49dc605f90d"
        );
        // Direct-parser edge cases must agree with the `Value` path:
        // empty/`datasetHash`-only/non-string `meta`, duplicate keys
        // (last wins), and `meta.generated` resurrection after a drop.
        assert_eq!(
            hash_json_str(r#"{"meta":{}}"#, &[]).unwrap(),
            hash(&json!({ "meta": {} }), &[]).unwrap()
        );
        assert_eq!(
            hash_json_str(r#"{"meta":{"datasetHash":"x"}}"#, &[]).unwrap(),
            hash(&json!({ "meta": { "datasetHash": "x" } }), &[]).unwrap()
        );
        assert_eq!(
            hash_json_str(r#"{"meta":{"generated":123}}"#, &[]).unwrap(),
            hash(&json!({ "meta": { "generated": 123 } }), &[]).unwrap()
        );
        assert_eq!(
            hash_json_str(r#"{"a":1,"a":2}"#, &[]).unwrap(),
            hash(&json!({ "a": 2 }), &[]).unwrap()
        );
        assert_eq!(
            hash_json_str(r#"{"meta":{"generated":"x","a":1}}"#, &["meta.generated"]).unwrap(),
            hash(
                &json!({ "meta": { "generated": "x", "a": 1 } }),
                &["meta.generated"]
            )
            .unwrap()
        );
        assert_eq!(
            hash_json_str(r#"{"meta":{"a":1},"b":2}"#, &["meta"]).unwrap(),
            hash(&json!({ "meta": { "a": 1 }, "b": 2 }), &["meta"]).unwrap()
        );

        let projected_str = project_json_str(&json_input, &DROPS).unwrap();
        assert_eq!(
            projected_str,
            canonical_json_bytes(&project(&fixture(), &DROPS).unwrap())
        );

        // Exact IEEE-754 single-rounding parity on 16+ digit decimals (would drift under
        // serde_json without `float_roundtrip`).
        let tricky_floats_json =
            r#"{"a":0.9856465225158627,"b":1.8891558348220703,"c":10.138469646878443,"d":-0}"#;
        assert_eq!(
            project_json_str(tricky_floats_json, &[]).unwrap(),
            "{\n  \"a\": 0.9856465225158627,\n  \"b\": 1.8891558348220703,\n  \"c\": 10.138469646878443,\n  \"d\": 0\n}\n"
        );

        // Surrogate pairs, escaped slashes, and out-of-i64 integers in JSON strings.
        let escape_json = r#"{"s":"\/ \uD83D\uDE00 \u00e9","big":18446744073709551616}"#;
        assert_eq!(
            project_json_str(escape_json, &[]).unwrap(),
            "{\n  \"big\": 18446744073709552000,\n  \"s\": \"/ 😀 é\"\n}\n"
        );

        for bad in [
            "",
            "{not valid json",
            "{} extra",
            "{\"a\":01}",
            "{\"a\":1.}",
            "{\"a\":1e}",
            "{\"a\":1,}",
            "[1,]",
            "{\"a\":\"\\uD83D\"}",
            "{\"a\":\"\\uDC00\"}",
            "{\"a\":\"\n\"}",
        ] {
            assert!(
                matches!(
                    hash_json_str(bad, &[]),
                    Err(CanonicalError::InvalidJson { .. })
                ),
                "expected InvalidJson for {bad:?}"
            );
            assert!(
                matches!(
                    project_json_str(bad, &[]),
                    Err(CanonicalError::InvalidJson { .. })
                ),
                "expected InvalidJson for {bad:?}"
            );
        }
        let deep = "[".repeat(130) + &"]".repeat(130);
        assert!(matches!(
            hash_json_str(&deep, &[]),
            Err(CanonicalError::InvalidJson { .. })
        ));
    }

    #[test]
    fn live_corpus_dataset_canonical_hash_parity() {
        let Some(corpus_dir) = std::env::var_os("DEEPEPISTEME_CORPUS_DIR") else {
            return;
        };
        let path = Path::new(&corpus_dir).join("static/dataset.json");
        if !path.exists() {
            eprintln!(
                "skipping live corpus test: {} not present",
                path.display()
            );
            return;
        }

        let json = std::fs::read_to_string(&path).expect("read dataset.json");
        let parsed = parse_json_str(&json).expect("parse dataset.json");
        let embedded_hash = parsed["meta"]["datasetHash"]
            .as_str()
            .expect("dataset.json meta.datasetHash must be a string");

        let started = Instant::now();
        let computed = hash_json_str(&json, &DROPS).expect("hash_json_str");
        let elapsed = started.elapsed();

        eprintln!(
            "live corpus static/dataset.json ({:.2} MB): computed={} embedded={} elapsed={:.2?}",
            json.len() as f64 / (1024.0 * 1024.0),
            computed,
            embedded_hash,
            elapsed
        );

        assert_eq!(embedded_hash.len(), 64);
        assert!(embedded_hash
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')));
        assert_eq!(computed, embedded_hash);
    }

    fn arb_json_value(depth: u32) -> impl Strategy<Value = Value> {
        let leaf = prop_oneof![
            Just(Value::Null),
            any::<bool>().prop_map(Value::Bool),
            (-1_000_000_i64..=1_000_000_i64).prop_map(|n| json!(n)),
            prop::num::f64::NORMAL.prop_map(|f| {
                // Keep finite f64s and canonicalize -0.0 in Value::Number construction.
                Number::from_f64(f).map_or(Value::Null, Value::Number)
            }),
            "\\PC{0,16}".prop_map(Value::String),
        ];

        leaf.prop_recursive(depth, 32, 6, |inner| {
            prop_oneof![
                prop::collection::vec(inner.clone(), 0..6).prop_map(Value::Array),
                prop::collection::vec(("\\PC{0,12}", inner), 0..6).prop_map(|pairs| {
                    let mut map = Map::new();
                    for (k, v) in pairs {
                        map.insert(k, v);
                    }
                    Value::Object(map)
                }),
            ]
        })
    }

    fn reverse_object_keys(value: &Value) -> Value {
        match value {
            Value::Array(items) => Value::Array(items.iter().map(reverse_object_keys).collect()),
            Value::Object(map) => {
                let mut entries: Vec<(String, Value)> = map
                    .iter()
                    .map(|(k, v)| (k.clone(), reverse_object_keys(v)))
                    .collect();
                entries.reverse();
                let mut reversed = Map::with_capacity(entries.len());
                for (k, v) in entries {
                    reversed.insert(k, v);
                }
                Value::Object(reversed)
            }
            other => other.clone(),
        }
    }

    proptest! {
        #[test]
        fn prop_key_order_invariance(val in arb_json_value(3)) {
            let reversed = reverse_object_keys(&val);
            let h1 = hash(&val, &DROPS).unwrap();
            let h2 = hash(&reversed, &DROPS).unwrap();
            prop_assert_eq!(h1, h2);

            let p1 = canonical_json_bytes(&project(&val, &DROPS).unwrap());
            let p2 = canonical_json_bytes(&project(&reversed, &DROPS).unwrap());
            prop_assert_eq!(p1, p2);
        }

        #[test]
        fn prop_float_edge_cases_and_roundtrip(f in prop::num::f64::ANY.prop_filter("finite", |x| x.is_finite())) {
            let formatted = canonical_json_bytes(&Value::Number(Number::from_f64(f).unwrap()));
            let trimmed = formatted.trim_end_matches('\n');
            if f == 0.0 {
                prop_assert_eq!(trimmed, "0");
            }
            let reparsed: f64 = trimmed.parse().unwrap();
            prop_assert_eq!(reparsed, if f == 0.0 { 0.0 } else { f });
        }

        #[test]
        fn prop_explicit_float_parity_cases(idx in 0usize..6) {
            let cases = [
                (0.0_f64, "0\n"),
                (-0.0_f64, "0\n"),
                (1.0_f64, "1\n"),
                (1e21_f64, "1e+21\n"),
                (1e-7_f64, "1e-7\n"),
                (0.55_f64, "0.55\n"),
            ];
            let (num, expected) = cases[idx];
            let formatted = canonical_json_bytes(&Value::Number(Number::from_f64(num).unwrap()));
            prop_assert_eq!(formatted, expected);
        }

        #[test]
        fn prop_array_order_sensitivity(
            a in "\\PC{1,12}",
            b in "\\PC{1,12}",
        ) {
            prop_assume!(a != b);
            let v1 = json!({ "meta": { "generated": "now" }, "items": [a, b] });
            let v2 = json!({ "meta": { "generated": "now" }, "items": [b, a] });
            prop_assert_ne!(hash(&v1, &[]).unwrap(), hash(&v2, &[]).unwrap());
        }
    }
}
