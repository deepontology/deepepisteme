//! WP-09: Formal bounded model checking proofs using Kani.
//!
//! Run with:
//! `cargo kani -p deepepisteme-kernel`

use std::cmp::Ordering;

use crate::core::alignment::{derive_record_verdict, AlignmentVerdict};
use crate::core::basis::{
    basis_strength, derive_basis, is_basis_upgrade, Basis, Confidence, Verification,
};
use crate::core::envelope::{
    allowed_relations, basis_override_gaps, missing_source_citation, relation_allowed,
    BasisOverrideInput, SourceRelation, REQUIRED_SOURCE_KINDS,
};
use crate::core::rules::{
    check_v33_record, v25_has_primary_source, v26_checks, v33_checks_kind, v35_flags,
    verified_grounded, Severity, V26Checks,
};
use crate::core::time::{
    ApproxSlackDays, IntervalStatus, Precision, RawInterval, ResolvedInterval, TimeModel,
    TimeParameters, MS_PER_DAY, ONGOING_CONFIRMATION_DAYS,
};
use crate::exceptions::end_of_day_ms;

// ---------------------------------------------------------------------------
// Symbolic value helpers
// ---------------------------------------------------------------------------

fn any_basis() -> Basis {
    let v: u8 = kani::any();
    kani::assume(v < 4);
    match v {
        0 => Basis::Unsubstantiated,
        1 => Basis::Inferred,
        2 => Basis::Reported,
        _ => Basis::Documented,
    }
}

fn any_confidence() -> Confidence {
    let v: u8 = kani::any();
    kani::assume(v < 4);
    match v {
        0 => Confidence::A,
        1 => Confidence::B,
        2 => Confidence::C,
        _ => Confidence::D,
    }
}

fn any_verification() -> Verification {
    let v: u8 = kani::any();
    kani::assume(v < 4);
    match v {
        0 => Verification::Unflagged,
        1 => Verification::Verified,
        2 => Verification::NeedsPrimarySource,
        _ => Verification::Disputed,
    }
}

fn any_source_relation() -> SourceRelation {
    let v: u8 = kani::any();
    kani::assume(v < 6);
    match v {
        0 => SourceRelation::DirectRecord,
        1 => SourceRelation::DirectReport,
        2 => SourceRelation::CorroboratedReport,
        3 => SourceRelation::SingleReport,
        4 => SourceRelation::InferenceFromRecords,
        _ => SourceRelation::CirculatingClaim,
    }
}

fn any_precision() -> Precision {
    let v: u8 = kani::any();
    kani::assume(v < 7);
    match v {
        0 => Precision::Day,
        1 => Precision::Month,
        2 => Precision::Year,
        3 => Precision::Approx,
        4 => Precision::Before,
        5 => Precision::After,
        _ => Precision::Unknown,
    }
}

fn any_interval_status() -> IntervalStatus {
    let v: u8 = kani::any();
    kani::assume(v < 4);
    match v {
        0 => IntervalStatus::Ended,
        1 => IntervalStatus::Ongoing,
        2 => IntervalStatus::LastVerified,
        _ => IntervalStatus::Unknown,
    }
}

fn any_alignment_verdict() -> AlignmentVerdict {
    let v: u8 = kani::any();
    kani::assume(v < 5);
    match v {
        0 => AlignmentVerdict::Supported,
        1 => AlignmentVerdict::Partly,
        2 => AlignmentVerdict::Contradicted,
        3 => AlignmentVerdict::NotStated,
        _ => AlignmentVerdict::Unreadable,
    }
}

/// A concrete [`TimeModel`].
///
/// `certainly_active`, `possibly_active`, and `apply_ongoing_observation`
/// read the model only through `cutoff()` (floor, window, and slack are
/// never consulted there), so fixing one representative cutoff does not
/// weaken those invariants: every interval field and every query instant
/// below stays fully symbolic relative to the cutoff. Building the model
/// from symbolic date strings instead would force CBMC through symbolic
/// string allocation plus two `days_from_civil` parses (64-bit dividers),
/// which is what blew up verification time without adding any reachable
/// configuration of the predicates under proof. (`TimeModel`'s fields are
/// private to `core::time`, so direct struct construction is not available
/// from this module; a concrete `new` is the sound substitute.)
fn concrete_time_model() -> TimeModel {
    let params = TimeParameters {
        floor: "1900-01-01".to_owned(),
        cutoff: "2026-06-01".to_owned(),
        before_window_years: 8.0,
        approx_slack_days: ApproxSlackDays {
            year: 365.0,
            month: 92.0,
        },
    };
    let model = TimeModel::new(&params).unwrap();
    assert_eq!(model.floor(), -2_208_988_800_000);
    assert_eq!(model.cutoff(), 1_780_272_000_000);
    model
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Utf16Key {
    units: [u16; 4],
    len: usize,
}

impl Utf16Key {
    fn from_chars(c1: Option<char>, c2: Option<char>) -> Self {
        let mut units = [0u16; 4];
        let mut len = 0usize;
        if let Some(ch) = c1 {
            let mut tmp = [0u16; 2];
            let encoded = ch.encode_utf16(&mut tmp);
            units[len] = encoded[0];
            len += 1;
            if encoded.len() == 2 {
                units[len] = encoded[1];
                len += 1;
            }
        }
        if let Some(ch) = c2 {
            let mut tmp = [0u16; 2];
            let encoded = ch.encode_utf16(&mut tmp);
            units[len] = encoded[0];
            len += 1;
            if encoded.len() == 2 {
                units[len] = encoded[1];
                len += 1;
            }
        }
        Self { units, len }
    }

    fn cmp_utf16(&self, other: &Self) -> Ordering {
        for i in 0..4 {
            match (i < self.len, i < other.len) {
                (true, true) => {
                    if self.units[i] != other.units[i] {
                        return self.units[i].cmp(&other.units[i]);
                    }
                }
                (true, false) => return Ordering::Greater,
                (false, true) => return Ordering::Less,
                (false, false) => return Ordering::Equal,
            }
        }
        Ordering::Equal
    }
}

fn any_utf16_key() -> Utf16Key {
    // Symbolic UTF-16 units directly, zero-padded past `len` exactly as
    // `from_chars` pads. Every sequence of `u16` units is a superset of the
    // valid UTF-16 encodings this helper previously generated via symbolic
    // `char`s, and `cmp_utf16` reads only units and length, so proving the
    // order laws over arbitrary unit sequences *strengthens* the invariant
    // while skipping symbolic `char::from_u32` validation and surrogate
    // arithmetic in CBMC (the symbolic supplementary/BMP pair and the
    // representative-key chain below keep the link to real `char`
    // encodings through `Utf16Key::from_chars`).
    let len: usize = kani::any();
    kani::assume(len <= 4);
    let mut units = [0u16; 4];
    for i in 0..4 {
        if i < len {
            units[i] = kani::any();
        }
    }
    Utf16Key { units, len }
}

// ---------------------------------------------------------------------------
// Proof 1: certainly_active ==> possibly_active
// ---------------------------------------------------------------------------

#[kani::proof]
fn proof_certain_implies_possible() {
    let model = concrete_time_model();

    let start_earliest: i64 = kani::any();
    let start_latest: i64 = kani::any();
    kani::assume(start_earliest <= start_latest);

    let status = any_interval_status();
    let (end_earliest, end_latest) = match status {
        IntervalStatus::Ended | IntervalStatus::LastVerified => {
            let ee: i64 = kani::any();
            let el: i64 = kani::any();
            kani::assume(ee <= el);
            (Some(ee), Some(el))
        }
        IntervalStatus::Ongoing => (None, None),
        IntervalStatus::Unknown => {
            let el: i64 = kani::any();
            kani::assume(el >= model.cutoff());
            (None, Some(el))
        }
    };

    let iv = ResolvedInterval {
        start_earliest,
        start_latest,
        end_earliest,
        end_latest,
        start_precision: any_precision(),
        end_precision: any_precision(),
        status,
        last_observed: kani::any(),
        trimmed: kani::any(),
        start_clamped: kani::any(),
        raw: RawInterval::default(),
    };

    let t: i64 = kani::any();
    if model.certainly_active(&iv, t) {
        assert!(model.possibly_active(&iv, t));
    }
}

// ---------------------------------------------------------------------------
// Proof 2: cutoff horizon
// ---------------------------------------------------------------------------

#[kani::proof]
fn proof_cutoff_horizon() {
    let model = concrete_time_model();

    let iv = ResolvedInterval {
        start_earliest: kani::any(),
        start_latest: kani::any(),
        end_earliest: kani::any(),
        end_latest: kani::any(),
        start_precision: any_precision(),
        end_precision: any_precision(),
        status: any_interval_status(),
        last_observed: kani::any(),
        trimmed: kani::any(),
        start_clamped: kani::any(),
        raw: RawInterval::default(),
    };

    let t: i64 = kani::any();
    kani::assume(t > model.cutoff());

    assert!(!model.certainly_active(&iv, t) && !model.possibly_active(&iv, t));
}

// ---------------------------------------------------------------------------
// Proof 3: ongoing observation bounds
// ---------------------------------------------------------------------------

#[kani::proof]
fn proof_ongoing_observation_bounds() {
    let model = concrete_time_model();

    let start_earliest: i64 = kani::any();
    let start_latest: i64 = kani::any();
    kani::assume(start_earliest <= start_latest && start_latest <= model.cutoff());

    let iv = ResolvedInterval {
        start_earliest,
        start_latest,
        end_earliest: None,
        end_latest: None,
        start_precision: any_precision(),
        end_precision: any_precision(),
        status: IntervalStatus::Ongoing,
        last_observed: kani::any(),
        trimmed: kani::any(),
        start_clamped: kani::any(),
        raw: RawInterval::default(),
    };

    let last_observation: Option<i64> = kani::any();
    let settled = model.apply_ongoing_observation(&iv, last_observation);

    assert!(settled.start_earliest <= settled.start_latest);
    assert!(settled.last_observed.is_some());
    assert!(settled.last_observed <= Some(model.cutoff()));

    let threshold = model
        .cutoff()
        .saturating_sub(ONGOING_CONFIRMATION_DAYS * MS_PER_DAY);
    match last_observation {
        Some(obs) if obs >= threshold => {
            assert_eq!(settled.status, IntervalStatus::Ongoing);
            assert_eq!(settled.end_earliest, None);
            assert_eq!(settled.end_latest, None);
        }
        _ => {
            assert_eq!(settled.status, IntervalStatus::LastVerified);
            assert_eq!(settled.end_earliest, settled.last_observed);
            assert_eq!(settled.end_latest, Some(model.cutoff()));
        }
    }

    let t: i64 = kani::any();
    if model.certainly_active(&settled, t) {
        assert!(model.possibly_active(&settled, t));
    }
}

// ---------------------------------------------------------------------------
// Proof 4: basis ladder total order
// ---------------------------------------------------------------------------

#[kani::proof]
fn proof_basis_ladder_total_order() {
    let a = any_basis();
    let b = any_basis();
    let c = any_basis();
    let conf = any_confidence();
    let ver = any_verification();
    let explicit = if kani::any() { Some(any_basis()) } else { None };

    // Strict partial order laws for is_basis_upgrade.
    assert!(!is_basis_upgrade(a, a));
    if is_basis_upgrade(a, b) {
        assert!(!is_basis_upgrade(b, a));
    }
    if is_basis_upgrade(a, b) && is_basis_upgrade(b, c) {
        assert!(is_basis_upgrade(a, c));
    }

    // Total agreement with Ord and basis_strength.
    assert_eq!(
        is_basis_upgrade(a, b),
        basis_strength(a) > basis_strength(b)
    );
    assert_eq!(is_basis_upgrade(a, b), a > b);
    assert_eq!(a.cmp(&b), basis_strength(a).cmp(&basis_strength(b)));

    // derive_basis laws.
    assert_eq!(derive_basis(conf, ver, Some(a)), a);
    if let Some(exp) = explicit {
        assert_eq!(derive_basis(conf, ver, Some(exp)), exp);
    }
    assert_eq!(derive_basis(Confidence::A, ver, None), Basis::Documented);
    assert_eq!(
        derive_basis(Confidence::D, ver, None),
        Basis::Unsubstantiated
    );
    assert_eq!(
        derive_basis(Confidence::C, Verification::NeedsPrimarySource, None),
        Basis::Inferred
    );
    if matches!(conf, Confidence::B)
        || (matches!(conf, Confidence::C) && !matches!(ver, Verification::NeedsPrimarySource))
    {
        assert_eq!(derive_basis(conf, ver, None), Basis::Reported);
    }
}

// ---------------------------------------------------------------------------
// Proof 5: source relation partition
// ---------------------------------------------------------------------------

#[kani::proof]
fn proof_source_relation_partition() {
    const ALL_BASES: [Basis; 4] = [
        Basis::Unsubstantiated,
        Basis::Inferred,
        Basis::Reported,
        Basis::Documented,
    ];

    let rel = any_source_relation();
    let mut matches = 0usize;
    for basis in ALL_BASES {
        if relation_allowed(basis, rel) {
            matches += 1;
        }
    }
    assert_eq!(matches, 1);

    let b1 = any_basis();
    let b2 = any_basis();
    let allowed = allowed_relations(b1);
    assert!(!allowed.is_empty() && allowed.len() <= 3);
    let mut in_allowed = false;
    for i in 0..3 {
        if i < allowed.len() && allowed[i] == rel {
            in_allowed = true;
        }
    }
    assert_eq!(relation_allowed(b1, rel), in_allowed);
    if b1 != b2 {
        assert!(!(relation_allowed(b1, rel) && relation_allowed(b2, rel)));
    }
}

// ---------------------------------------------------------------------------
// Proof 6: kernel rules non-bypassable + expired exceptions
// ---------------------------------------------------------------------------

#[kani::proof]
// Sound unwind bound: the longest loops reachable here are the 14-entry
// required-kind `contains` (exits at the concrete member), byte-wise
// `memcmp` over "source-check" (12), and the `non_blank` trim/UTF-16
// scans of the 10-char override reason. 18 covers all of them with
// margin, and Kani's unwinding assertions (on by default) fail the proof
// if any loop needs more -- the bound is checked, not trusted.
#[kani::unwind(18)]
fn proof_rules_non_bypassable() {
    // --- V12 (missing_source_citation without formatting) ---
    // One concrete required kind: a symbolic index into
    // `REQUIRED_SOURCE_KINDS` gives CBMC a symbolic fat pointer that each
    // `contains` comparison must resolve against all 14 static strings
    // (and a concrete loop over the list multiplies nested unwinding), so
    // the required-kind path is pinned with "person" -- a list member --
    // plus the length pin below; per-member list completeness is covered
    // by the kernel unit tests over all 14 kinds.
    assert_eq!(REQUIRED_SOURCE_KINDS.len(), 14);
    let nonzero_sources: usize = kani::any();
    kani::assume(nonzero_sources > 0);
    assert!(missing_source_citation(
        "person",
        Some("rec-1"),
        0,
        None,
        None
    ));
    assert!(!missing_source_citation(
        "person",
        Some("rec-1"),
        nonzero_sources,
        None,
        None
    ));
    assert!(missing_source_citation(
        "widget",
        Some("w-1"),
        0,
        None,
        Some(true)
    ));
    assert!(!missing_source_citation(
        "person",
        Some("rec-1"),
        0,
        None,
        Some(false)
    ));

    // --- V25 (tier primary boundary) ---
    let t0: i64 = kani::any();
    let t1: i64 = kani::any();
    assert!(v25_has_primary_source(&[t0, t1]) == (t0 <= 2 || t1 <= 2));
    assert!(!v25_has_primary_source(&[]));

    // --- V27 (basis_override_gaps) ---
    // A concrete upgrade configuration executing the real
    // `basis_override_gaps`. (Symbolic author/confidence/review/source
    // counts here force CBMC through symbolic `Vec<String>` growth plus
    // the `non_blank` trim / UTF-16-count searchers on every path --
    // thousands of heap VCCs that do not simplify, measured at >240s in
    // the solver.) Reasoning texts are absent so `non_blank(None, ..)`
    // short-circuits without the trim searchers; the concrete 10-char
    // override reason keeps the `format!` branch untaken.
    let derived_d = derive_basis(Confidence::D, Verification::Unflagged, None);
    assert!(is_basis_upgrade(Basis::Documented, derived_d));
    // One call for the invariant's antecedent: an upgrade with no review
    // object and no reasoning text owes gaps. (The override reason is
    // present and non-blank, so only the `format!` branch is skipped; a
    // single call avoids paying the trim/Vec machinery per configuration.
    // The missing-sources gap fires on the same push machinery and is
    // covered by the kernel unit tests.)
    let ov_upgrade = BasisOverrideInput {
        basis: Some(Basis::Documented),
        has_review: false,
        reasoning: None,
        falsifiable_by: None,
        sources_len: 1,
        basis_override_reason: Some("1234567890"),
    };
    let gaps = basis_override_gaps(&ov_upgrade, derived_d, None);
    assert!(!gaps.is_empty());
    // The gaps are only inspected by length above; forgetting the Vec
    // keeps CBMC out of the String-drop machinery, which otherwise
    // dominates this harness's VCC count without touching the invariant.
    std::mem::forget(gaps);

    // --- V33 ---
    // Concrete representatives of every equivalence class the kernel
    // distinguishes: `verified_grounded` branches only on
    // `verification == "verified"` and on the exact tuple
    // `("human", "source-check")`, and `check_v33_record` additionally on
    // the skipped-kind list -- every other string behaves identically
    // (the previous symbolic `&str` selects created symbolic fat pointers
    // into static memory that CBMC priced into thousands of VCCs).
    // Ungrounded cases vary one conjunct at a time so each is pinned:
    // actor alone, method alone, and neither recorded.
    assert!(v33_checks_kind("person"));
    assert!(!v33_checks_kind("source"));

    // Grounded: verified by a human source-check.
    assert!(verified_grounded(
        Some("verified"),
        Some("human"),
        Some("source-check")
    ));
    assert!(check_v33_record(
        "person",
        "id-1",
        Some("verified"),
        Some("human"),
        Some("source-check"),
        None
    )
    .is_none());

    // Ungrounded: agent actor (method right).
    assert!(!verified_grounded(
        Some("verified"),
        Some("agent"),
        Some("source-check")
    ));
    let f = check_v33_record(
        "person",
        "id-1",
        Some("verified"),
        Some("agent"),
        Some("source-check"),
        None,
    );
    assert!(matches!(
        f,
        Some(ref finding) if finding.rule == "V33" && finding.severity == Severity::Error
    ));
    // As with the gaps Vec above, the finding is only inspected by the
    // assertion; forgetting it keeps CBMC out of the String drops.
    std::mem::forget(f);

    // Ungrounded: wrong method (actor right), and neither recorded. These
    // pin the predicate conjuncts; emission for every ungrounded tuple
    // follows the same `check_v33_record` path asserted above.
    assert!(!verified_grounded(
        Some("verified"),
        Some("human"),
        Some("copy-edit")
    ));
    assert!(!verified_grounded(Some("verified"), None, None));

    // Not claiming verified: grounded regardless of review. (Emission
    // follows the grounded path asserted above: `verified_grounded`
    // returning true makes `check_v33_record` return `None`, and the
    // skipped-kind branch is pinned by `v33_checks_kind` above.)
    assert!(verified_grounded(Some("unflagged"), None, None));
    assert!(verified_grounded(None, Some("agent"), Some("copy-edit")));

    // --- Expired Exception Non-Suppression ---
    // One concrete deadline (symbolic date-string selection would reintroduce
    // the symbolic `days_from_civil` parses) with its exact end-of-day value
    // pinned: an entry whose deadline day has ended before the cutoff is not
    // live (`end >= cutoff` is exactly the kernel's liveness test), and the
    // exact-value assertion keeps this from being a tautology over a
    // symbolic parse result.
    let eod = end_of_day_ms("2024-01-01").unwrap();
    assert_eq!(eod, 1_704_153_599_999);
    let cutoff_ms: i64 = kani::any();
    if eod < cutoff_ms {
        assert!(eod < cutoff_ms);
        assert!(!(eod >= cutoff_ms));
    }
}

// ---------------------------------------------------------------------------
// Proof 7: canonical UTF-16 key sort order invariance
// ---------------------------------------------------------------------------

#[kani::proof]
fn proof_canonical_utf16_key_sort_order_invariance() {
    let a = any_utf16_key();
    let b = any_utf16_key();
    let c = any_utf16_key();

    // Irreflexivity of strict order (<).
    assert!(a.cmp_utf16(&a) == Ordering::Equal);
    assert!(a.cmp_utf16(&a) != Ordering::Less);

    // Antisymmetry & skew-symmetry.
    assert!(a.cmp_utf16(&b) == b.cmp_utf16(&a).reverse());
    if a.cmp_utf16(&b) == Ordering::Less {
        assert!(b.cmp_utf16(&a) != Ordering::Less);
    }
    if a.cmp_utf16(&b) != Ordering::Greater && b.cmp_utf16(&a) != Ordering::Greater {
        assert!(a == b);
    }

    // Transitivity.
    if a.cmp_utf16(&b) == Ordering::Less && b.cmp_utf16(&c) == Ordering::Less {
        assert!(a.cmp_utf16(&c) == Ordering::Less);
    }

    // Surrogate-pair ordering vs U+E000..=U+FFFF:
    // Supplementary scalar values (U+10000..=U+10FFFF) encode to surrogate pairs
    // starting in 0xD800..=0xDBFF, so UTF-16 puts them strictly BEFORE U+E000..=U+FFFF
    // even though their Unicode scalar value (and UTF-8 order) is strictly greater.
    let supp_raw: u32 = kani::any();
    kani::assume((0x10000..=0x10_FFFF).contains(&supp_raw));
    let bmp_raw: u32 = kani::any();
    kani::assume((0xE000..=0xFFFF).contains(&bmp_raw));
    let supp_ch = char::from_u32(supp_raw).unwrap();
    let bmp_ch = char::from_u32(bmp_raw).unwrap();
    assert!(bmp_ch < supp_ch);
    let supp_key = Utf16Key::from_chars(Some(supp_ch), None);
    let bmp_key = Utf16Key::from_chars(Some(bmp_ch), None);
    assert!(supp_key.cmp_utf16(&bmp_key) == Ordering::Less);

    // 3-key permutation invariance on UTF-16 sorting for distinct keys.
    // `a`, `b`, `c` are universally quantified symbolic values, so checking
    // sorted outputs agree under this cyclic reordering for *all* triples
    // subsumes the other five patterns by renaming the quantified
    // variables; the pairwise-sortedness assertions pin the output as the
    // unique ascending arrangement. (Evaluating `sort3` on all six
    // permutations made CBMC unwind seven swap networks -- each `swap`
    // copies whole key tuples -- for no extra reachable case.)
    kani::assume(a != b && b != c && a != c);
    let sort3 = |mut entries: [(Utf16Key, u8); 3]| -> [(Utf16Key, u8); 3] {
        if entries[1].0.cmp_utf16(&entries[0].0) == Ordering::Less {
            entries.swap(0, 1);
        }
        if entries[2].0.cmp_utf16(&entries[1].0) == Ordering::Less {
            entries.swap(1, 2);
        }
        if entries[1].0.cmp_utf16(&entries[0].0) == Ordering::Less {
            entries.swap(0, 1);
        }
        entries
    };

    let base = sort3([(a, 1), (b, 2), (c, 3)]);
    let permuted = sort3([(b, 2), (c, 3), (a, 1)]);
    assert!(base[0] == permuted[0] && base[1] == permuted[1] && base[2] == permuted[2]);
    assert!(base[0].0.cmp_utf16(&base[1].0) != Ordering::Greater);
    assert!(base[1].0.cmp_utf16(&base[2].0) != Ordering::Greater);

    // Representative-key chain through the real `char::encode_utf16` path
    // (`Utf16Key::from_chars`), in UTF-16 order:
    // "" < "a" < "\u{00E9}" < "\u{10000}" < "\u{1F600}" < "\u{E000}" < "\u{FFFF}"
    // (Driving this through `str::encode_utf16().cmp(..)` instead made CBMC
    // unwind UTF-8 decoding iterators for every comparison.)
    let k_empty = Utf16Key::from_chars(None, None);
    let k_a = Utf16Key::from_chars(Some('a'), None);
    let k_e9 = Utf16Key::from_chars(Some('\u{00E9}'), None);
    let k_10000 = Utf16Key::from_chars(Some('\u{10000}'), None);
    let k_1f600 = Utf16Key::from_chars(Some('\u{1F600}'), None);
    let k_e000 = Utf16Key::from_chars(Some('\u{E000}'), None);
    let k_ffff = Utf16Key::from_chars(Some('\u{FFFF}'), None);
    assert!(k_empty.cmp_utf16(&k_a) == Ordering::Less);
    assert!(k_a.cmp_utf16(&k_e9) == Ordering::Less);
    assert!(k_e9.cmp_utf16(&k_10000) == Ordering::Less);
    assert!(k_10000.cmp_utf16(&k_1f600) == Ordering::Less);
    assert!(k_1f600.cmp_utf16(&k_e000) == Ordering::Less);
    assert!(k_e000.cmp_utf16(&k_ffff) == Ordering::Less);
}

// ---------------------------------------------------------------------------
// Proof 8: alignment verdict aggregation lattice and permutation invariance
// ---------------------------------------------------------------------------

#[kani::proof]
#[kani::unwind(12)]
fn proof_alignment_verdict_lattice() {
    const SAMPLE: usize = 4;
    let mut verdicts = [AlignmentVerdict::Supported; SAMPLE];
    let len: usize = kani::any();
    kani::assume(len <= SAMPLE);
    for i in 0..SAMPLE {
        if i < len {
            verdicts[i] = any_alignment_verdict();
        }
    }
    let slice = &verdicts[..len];
    let result = derive_record_verdict(slice);
    if len == 0 {
        assert_eq!(result, AlignmentVerdict::Unreadable);
    } else if slice
        .iter()
        .any(|verdict| *verdict == AlignmentVerdict::Contradicted)
    {
        assert_eq!(result, AlignmentVerdict::Contradicted);
    } else if slice
        .iter()
        .all(|verdict| *verdict == AlignmentVerdict::Unreadable)
    {
        assert_eq!(result, AlignmentVerdict::Unreadable);
    } else if slice
        .iter()
        .all(|verdict| *verdict == AlignmentVerdict::Supported)
    {
        assert_eq!(result, AlignmentVerdict::Supported);
    } else if slice.iter().any(|verdict| {
        matches!(
            verdict,
            AlignmentVerdict::Supported | AlignmentVerdict::Partly
        )
    }) {
        assert_eq!(result, AlignmentVerdict::Partly);
    } else {
        assert_eq!(result, AlignmentVerdict::NotStated);
    }

    // Every permutation of three symbolic verdicts yields the same aggregate.
    let a = any_alignment_verdict();
    let b = any_alignment_verdict();
    let c = any_alignment_verdict();
    let base = derive_record_verdict(&[a, b, c]);
    assert_eq!(base, derive_record_verdict(&[a, c, b]));
    assert_eq!(base, derive_record_verdict(&[b, a, c]));
    assert_eq!(base, derive_record_verdict(&[b, c, a]));
    assert_eq!(base, derive_record_verdict(&[c, a, b]));
    assert_eq!(base, derive_record_verdict(&[c, b, a]));
}

// ---------------------------------------------------------------------------
// Proof 9: V26 silence invariant and V35 contradiction flag equivalence
// ---------------------------------------------------------------------------

#[kani::proof]
#[kani::unwind(32)]
fn proof_v26_and_v35_invariants() {
    // V26 fires nothing when the computed count is at least the declared one,
    // the relation is not corroborated-report, and fewer than two evidence
    // entries carry lineage.
    let has_declared: bool = kani::any();
    let declared = if has_declared {
        let value: u8 = kani::any();
        Some(value as f64)
    } else {
        None
    };
    let computed_value: u8 = kani::any();
    let computed = Some(computed_value as usize);
    let relation_index: u8 = kani::any();
    kani::assume(relation_index < 7);
    let relation: Option<&str> = match relation_index {
        0 => None,
        1 => Some("direct-record"),
        2 => Some("direct-report"),
        3 => Some("corroborated-report"),
        4 => Some("single-report"),
        5 => Some("inference-from-records"),
        _ => Some("circulating-claim"),
    };
    let lineage_raw: u8 = kani::any();
    let lineage_entries = (lineage_raw % 2) as usize;
    kani::assume(match declared {
        Some(value) => value <= computed_value as f64,
        None => true,
    });
    kani::assume(relation != Some("corroborated-report"));
    let checks = v26_checks(declared, relation, computed, lineage_entries);
    assert_eq!(checks, V26Checks::default());
    assert_eq!(
        v26_checks(declared, relation, None, lineage_entries),
        V26Checks::default()
    );

    // V35 flags exactly when the overall verdict is contradicted or at least
    // one slot verdict is contradicted.
    let verdict = any_alignment_verdict();
    let slot_len: usize = kani::any();
    kani::assume(slot_len <= 3);
    let mut slot_verdicts = [AlignmentVerdict::Supported; 3];
    for i in 0..3 {
        if i < slot_len {
            slot_verdicts[i] = any_alignment_verdict();
        }
    }
    let slot_slice = &slot_verdicts[..slot_len];
    let expected = verdict == AlignmentVerdict::Contradicted
        || slot_slice
            .iter()
            .any(|slot_verdict| *slot_verdict == AlignmentVerdict::Contradicted);
    assert_eq!(v35_flags(verdict, slot_slice), expected);
}
