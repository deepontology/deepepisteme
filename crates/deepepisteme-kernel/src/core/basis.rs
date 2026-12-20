//! kernel/basis: the grade ladder and how a basis is derived from it.
//!
//! Basis answers "what KIND of claim is this?", not "how strong is it?".
//! A reasoned inference and a thinly-sourced report are both weak, but weak in
//! completely different ways. Collapsing them is how a project quietly becomes
//! a rumour mill.
//!
//!   documented       An official record states this.
//!   reported         Credible publications report it; attributed, not verified.
//!   inferred         Nobody states this directly; reasoned from structure.
//!   unsubstantiated  Circulates without reliable evidence. Kept, not deleted.
//!
//! Aeneas-friendly: pure value types and `const fn`s only, no allocation,
//! no indexing, no panics.

use serde::{Deserialize, Serialize};

/// Confidence grade. Serialises as `"A"`, `"B"`, `"C"` or `"D"`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum Confidence {
    A,
    B,
    C,
    D,
}

impl Confidence {
    /// The serde / JSON spelling of the grade.
    pub const fn as_str(self) -> &'static str {
        match self {
            Confidence::A => "A",
            Confidence::B => "B",
            Confidence::C => "C",
            Confidence::D => "D",
        }
    }
}

/// The kind of claim. Declaration order is ascending strength
/// (`Unsubstantiated` = 0 .. `Documented` = 3), so the derived
/// `PartialOrd`/`Ord` agree with [`basis_strength`].
///
/// Serialises lowercase: `"unsubstantiated"`, `"inferred"`, `"reported"`,
/// `"documented"`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Basis {
    Unsubstantiated,
    Inferred,
    Reported,
    Documented,
}

impl Basis {
    /// The serde / JSON spelling of the basis.
    pub const fn as_str(self) -> &'static str {
        match self {
            Basis::Unsubstantiated => "unsubstantiated",
            Basis::Inferred => "inferred",
            Basis::Reported => "reported",
            Basis::Documented => "documented",
        }
    }
}

/// Where a claim sits in the research pipeline. `unflagged`, the absence of
/// an editorial check, is the default on every claim kind. It moves the
/// basis exactly as `verified` does: the missing check is not a weaker kind
/// of claim.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Verification {
    Unflagged,
    Verified,
    NeedsPrimarySource,
    Disputed,
}

impl Verification {
    /// The serde / JSON spelling of the verification state.
    pub const fn as_str(self) -> &'static str {
        match self {
            Verification::Unflagged => "unflagged",
            Verification::Verified => "verified",
            Verification::NeedsPrimarySource => "needs-primary-source",
            Verification::Disputed => "disputed",
        }
    }
}

/// Strength of a basis kind: unsubstantiated 0, inferred 1, reported 2,
/// documented 3. Mirrors `BASIS_STRENGTH` in `src/kernel/basis.ts`.
pub const fn basis_strength(b: Basis) -> u8 {
    match b {
        Basis::Unsubstantiated => 0,
        Basis::Inferred => 1,
        Basis::Reported => 2,
        Basis::Documented => 3,
    }
}

/// True when `authored` claims more epistemic standing than `derived`.
pub const fn is_basis_upgrade(authored: Basis, derived: Basis) -> bool {
    basis_strength(authored) > basis_strength(derived)
}

/// Derive the implied basis from confidence and verification, unless an
/// explicit (authored) basis is supplied, which always wins.
///
/// Mirrors `deriveBasis` in `src/kernel/basis.ts` exactly.
pub const fn derive_basis(
    confidence: Confidence,
    verification: Verification,
    explicit: Option<Basis>,
) -> Basis {
    match explicit {
        Some(basis) => basis,
        None => {
            if matches!(confidence, Confidence::A) {
                Basis::Documented
            } else if matches!(confidence, Confidence::D) {
                Basis::Unsubstantiated
            } else if matches!(confidence, Confidence::C)
                && matches!(verification, Verification::NeedsPrimarySource)
            {
                Basis::Inferred
            } else {
                Basis::Reported
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    const LADDER: [Basis; 4] = [
        Basis::Unsubstantiated,
        Basis::Inferred,
        Basis::Reported,
        Basis::Documented,
    ];

    fn confidence_strategy() -> impl Strategy<Value = Confidence> {
        prop_oneof![
            Just(Confidence::A),
            Just(Confidence::B),
            Just(Confidence::C),
            Just(Confidence::D)
        ]
    }

    fn verification_strategy() -> impl Strategy<Value = Verification> {
        prop_oneof![
            Just(Verification::Unflagged),
            Just(Verification::Verified),
            Just(Verification::NeedsPrimarySource),
            Just(Verification::Disputed)
        ]
    }

    fn basis_strategy() -> impl Strategy<Value = Basis> {
        prop_oneof![
            Just(Basis::Unsubstantiated),
            Just(Basis::Inferred),
            Just(Basis::Reported),
            Just(Basis::Documented)
        ]
    }

    fn explicit_strategy() -> impl Strategy<Value = Option<Basis>> {
        prop_oneof![Just(None), basis_strategy().prop_map(Some)]
    }

    #[test]
    fn basis_strength_values() {
        assert_eq!(basis_strength(Basis::Unsubstantiated), 0);
        assert_eq!(basis_strength(Basis::Inferred), 1);
        assert_eq!(basis_strength(Basis::Reported), 2);
        assert_eq!(basis_strength(Basis::Documented), 3);
    }

    #[test]
    fn basis_ladder_is_strictly_increasing() {
        for pair in LADDER.windows(2) {
            let lower = pair.first().copied().unwrap_or(Basis::Unsubstantiated);
            let higher = pair.get(1).copied().unwrap_or(Basis::Documented);
            assert!(lower < higher, "{lower:?} must be below {higher:?}");
            assert!(basis_strength(lower) < basis_strength(higher));
            assert_eq!(basis_strength(higher), basis_strength(lower) + 1);
        }
        assert!(Basis::Unsubstantiated < Basis::Documented);
    }

    #[test]
    fn is_basis_upgrade_table() {
        // Only a strictly stronger authored basis is an upgrade.
        assert!(is_basis_upgrade(Basis::Documented, Basis::Reported));
        assert!(is_basis_upgrade(Basis::Documented, Basis::Inferred));
        assert!(is_basis_upgrade(Basis::Documented, Basis::Unsubstantiated));
        assert!(is_basis_upgrade(Basis::Reported, Basis::Inferred));
        assert!(is_basis_upgrade(Basis::Reported, Basis::Unsubstantiated));
        assert!(is_basis_upgrade(Basis::Inferred, Basis::Unsubstantiated));
        // Equal or weaker is never an upgrade.
        for basis in LADDER {
            assert!(!is_basis_upgrade(basis, basis), "equal {basis:?}");
        }
        assert!(!is_basis_upgrade(Basis::Reported, Basis::Documented));
        assert!(!is_basis_upgrade(Basis::Inferred, Basis::Reported));
        assert!(!is_basis_upgrade(Basis::Unsubstantiated, Basis::Inferred));
        assert!(!is_basis_upgrade(Basis::Unsubstantiated, Basis::Documented));
    }

    #[test]
    fn derive_basis_documented_failure_cases() {
        // The full TS table, written out case by case.
        use Confidence::*;
        use Verification::*;
        // Explicit always wins, whatever the grade says.
        assert_eq!(
            derive_basis(D, Disputed, Some(Basis::Documented)),
            Basis::Documented
        );
        assert_eq!(
            derive_basis(A, Verified, Some(Basis::Unsubstantiated)),
            Basis::Unsubstantiated
        );
        // Grade A is documented regardless of verification.
        assert_eq!(derive_basis(A, Unflagged, None), Basis::Documented);
        assert_eq!(derive_basis(A, Verified, None), Basis::Documented);
        assert_eq!(derive_basis(A, NeedsPrimarySource, None), Basis::Documented);
        assert_eq!(derive_basis(A, Disputed, None), Basis::Documented);
        // Grade D is unsubstantiated regardless of verification.
        assert_eq!(derive_basis(D, Unflagged, None), Basis::Unsubstantiated);
        assert_eq!(derive_basis(D, Verified, None), Basis::Unsubstantiated);
        assert_eq!(
            derive_basis(D, NeedsPrimarySource, None),
            Basis::Unsubstantiated
        );
        assert_eq!(derive_basis(D, Disputed, None), Basis::Unsubstantiated);
        // Grade C + needs-primary-source is inferred; other C is reported.
        assert_eq!(derive_basis(C, NeedsPrimarySource, None), Basis::Inferred);
        assert_eq!(derive_basis(C, Unflagged, None), Basis::Reported);
        assert_eq!(derive_basis(C, Verified, None), Basis::Reported);
        assert_eq!(derive_basis(C, Disputed, None), Basis::Reported);
        // Grade B is reported, including with needs-primary-source.
        assert_eq!(derive_basis(B, Unflagged, None), Basis::Reported);
        assert_eq!(derive_basis(B, Verified, None), Basis::Reported);
        assert_eq!(derive_basis(B, NeedsPrimarySource, None), Basis::Reported);
        assert_eq!(derive_basis(B, Disputed, None), Basis::Reported);
    }

    #[test]
    fn serde_spellings_are_exact() {
        assert_eq!(
            serde_json::to_string(&Confidence::A).unwrap_or_default(),
            "\"A\""
        );
        assert_eq!(
            serde_json::to_string(&Confidence::B).unwrap_or_default(),
            "\"B\""
        );
        assert_eq!(
            serde_json::to_string(&Confidence::C).unwrap_or_default(),
            "\"C\""
        );
        assert_eq!(
            serde_json::to_string(&Confidence::D).unwrap_or_default(),
            "\"D\""
        );

        assert_eq!(
            serde_json::to_string(&Basis::Unsubstantiated).unwrap_or_default(),
            "\"unsubstantiated\""
        );
        assert_eq!(
            serde_json::to_string(&Basis::Inferred).unwrap_or_default(),
            "\"inferred\""
        );
        assert_eq!(
            serde_json::to_string(&Basis::Reported).unwrap_or_default(),
            "\"reported\""
        );
        assert_eq!(
            serde_json::to_string(&Basis::Documented).unwrap_or_default(),
            "\"documented\""
        );

        assert_eq!(
            serde_json::to_string(&Verification::Unflagged).unwrap_or_default(),
            "\"unflagged\""
        );
        assert_eq!(
            serde_json::to_string(&Verification::Verified).unwrap_or_default(),
            "\"verified\""
        );
        assert_eq!(
            serde_json::to_string(&Verification::NeedsPrimarySource).unwrap_or_default(),
            "\"needs-primary-source\""
        );
        assert_eq!(
            serde_json::to_string(&Verification::Disputed).unwrap_or_default(),
            "\"disputed\""
        );

        // And the spellings parse back, rejecting anything else.
        assert_eq!(
            serde_json::from_str::<Basis>("\"documented\"").ok(),
            Some(Basis::Documented)
        );
        assert_eq!(
            serde_json::from_str::<Verification>("\"needs-primary-source\"").ok(),
            Some(Verification::NeedsPrimarySource)
        );
        assert_eq!(
            serde_json::from_str::<Confidence>("\"A\"").ok(),
            Some(Confidence::A)
        );
        assert!(serde_json::from_str::<Basis>("\"Documented\"").is_err());
        assert!(serde_json::from_str::<Basis>("\"needs-primary-source\"").is_err());
        assert!(serde_json::from_str::<Verification>("\"needs_primary_source\"").is_err());
        assert!(serde_json::from_str::<Confidence>("\"a\"").is_err());
    }

    #[test]
    fn as_str_matches_serde_spellings() {
        assert_eq!(Confidence::A.as_str(), "A");
        assert_eq!(Confidence::D.as_str(), "D");
        assert_eq!(Basis::Unsubstantiated.as_str(), "unsubstantiated");
        assert_eq!(Basis::Documented.as_str(), "documented");
        assert_eq!(
            Verification::NeedsPrimarySource.as_str(),
            "needs-primary-source"
        );
        assert_eq!(Verification::Unflagged.as_str(), "unflagged");
    }

    proptest! {
        /// Ladder monotonicity: strength order and `Ord` order agree, and
        /// both are strict along the ladder.
        #[test]
        fn prop_basis_ladder_monotonic(
            a in basis_strategy(),
            b in basis_strategy(),
        ) {
            prop_assert_eq!(basis_strength(a) < basis_strength(b), a < b);
            prop_assert_eq!(basis_strength(a) == basis_strength(b), a == b);
            prop_assert_eq!(basis_strength(a), match a {
                Basis::Unsubstantiated => 0,
                Basis::Inferred => 1,
                Basis::Reported => 2,
                Basis::Documented => 3,
            });
        }

        #[test]
        fn prop_is_basis_upgrade_iff_strictly_stronger(
            authored in basis_strategy(),
            derived in basis_strategy(),
        ) {
            prop_assert_eq!(
                is_basis_upgrade(authored, derived),
                basis_strength(authored) > basis_strength(derived)
            );
            prop_assert_eq!(is_basis_upgrade(authored, derived), authored > derived);
            prop_assert_eq!(is_basis_upgrade(authored, derived), !is_basis_upgrade(derived, authored) && authored != derived);
        }

        #[test]
        fn prop_derive_basis_matches_ts_rules(
            confidence in confidence_strategy(),
            verification in verification_strategy(),
            explicit in explicit_strategy(),
        ) {
            let derived = derive_basis(confidence, verification, explicit);
            match explicit {
                Some(basis) => prop_assert_eq!(derived, basis),
                None => {
                    let expected = match confidence {
                        Confidence::A => Basis::Documented,
                        Confidence::D => Basis::Unsubstantiated,
                        Confidence::C if verification == Verification::NeedsPrimarySource => Basis::Inferred,
                        _ => Basis::Reported,
                    };
                    prop_assert_eq!(derived, expected);
                }
            }
            // A derived basis (no explicit) is never an upgrade over itself.
            prop_assert!(!is_basis_upgrade(
                derived,
                derive_basis(confidence, verification, None)
            ) || explicit.is_some());
        }

        #[test]
        fn prop_basis_serde_round_trip(basis in basis_strategy()) {
            let json = serde_json::to_string(&basis).unwrap_or_default();
            prop_assert_eq!(serde_json::from_str::<Basis>(&json).ok(), Some(basis));
            prop_assert_eq!(json, format!("\"{}\"", basis.as_str()));
        }
    }
}
