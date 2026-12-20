//! kernel/translation: the translation ladder.
//!
//! Prose in a second language has a provenance: machine, model-reviewed,
//! machine-reviewed, human. The ladder is kernel; which languages a deployment
//! translates into is deployment data and lives on the deployment.

use serde::{Deserialize, Serialize};

/// How a translation was produced, weakest provenance first as declared.
/// Serialises kebab-case: `"machine"`, `"model-reviewed"`,
/// `"machine-reviewed"`, `"human"`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TranslatedBy {
    Machine,
    ModelReviewed,
    MachineReviewed,
    Human,
}

impl TranslatedBy {
    /// The serde / JSON spelling of the provenance.
    pub const fn as_str(self) -> &'static str {
        match self {
            TranslatedBy::Machine => "machine",
            TranslatedBy::ModelReviewed => "model-reviewed",
            TranslatedBy::MachineReviewed => "machine-reviewed",
            TranslatedBy::Human => "human",
        }
    }
}

/// The same ladder as a list, for code that ranks or filters rather than
/// validates. Mirrors `TRANSLATION_TIERS` in `src/kernel/translation.ts`.
pub const TRANSLATION_TIERS: [TranslatedBy; 4] = [
    TranslatedBy::Machine,
    TranslatedBy::ModelReviewed,
    TranslatedBy::MachineReviewed,
    TranslatedBy::Human,
];

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    fn translated_by_strategy() -> impl Strategy<Value = TranslatedBy> {
        prop_oneof![
            Just(TranslatedBy::Machine),
            Just(TranslatedBy::ModelReviewed),
            Just(TranslatedBy::MachineReviewed),
            Just(TranslatedBy::Human),
        ]
    }

    #[test]
    fn translation_tiers_order() {
        assert_eq!(
            TRANSLATION_TIERS,
            [
                TranslatedBy::Machine,
                TranslatedBy::ModelReviewed,
                TranslatedBy::MachineReviewed,
                TranslatedBy::Human,
            ]
        );
        assert_eq!(TRANSLATION_TIERS.len(), 4);
    }

    #[test]
    fn serde_spellings_are_exact() {
        assert_eq!(
            serde_json::to_string(&TranslatedBy::Machine).unwrap_or_default(),
            "\"machine\""
        );
        assert_eq!(
            serde_json::to_string(&TranslatedBy::ModelReviewed).unwrap_or_default(),
            "\"model-reviewed\""
        );
        assert_eq!(
            serde_json::to_string(&TranslatedBy::MachineReviewed).unwrap_or_default(),
            "\"machine-reviewed\""
        );
        assert_eq!(
            serde_json::to_string(&TranslatedBy::Human).unwrap_or_default(),
            "\"human\""
        );

        assert_eq!(
            serde_json::from_str::<TranslatedBy>("\"machine\"").ok(),
            Some(TranslatedBy::Machine)
        );
        assert_eq!(
            serde_json::from_str::<TranslatedBy>("\"model-reviewed\"").ok(),
            Some(TranslatedBy::ModelReviewed)
        );
        assert_eq!(
            serde_json::from_str::<TranslatedBy>("\"machine-reviewed\"").ok(),
            Some(TranslatedBy::MachineReviewed)
        );
        assert_eq!(
            serde_json::from_str::<TranslatedBy>("\"human\"").ok(),
            Some(TranslatedBy::Human)
        );
        assert!(serde_json::from_str::<TranslatedBy>("\"model_reviewed\"").is_err());
        assert!(serde_json::from_str::<TranslatedBy>("\"Machine\"").is_err());
        assert!(serde_json::from_str::<TranslatedBy>("\"automatic\"").is_err());
    }

    #[test]
    fn tier_order_is_ascending_trust() {
        assert!(TranslatedBy::Machine < TranslatedBy::ModelReviewed);
        assert!(TranslatedBy::ModelReviewed < TranslatedBy::MachineReviewed);
        assert!(TranslatedBy::MachineReviewed < TranslatedBy::Human);
    }

    proptest! {
        #[test]
        fn prop_translation_serde_round_trip(tier in translated_by_strategy()) {
            let json = serde_json::to_string(&tier).unwrap_or_default();
            prop_assert_eq!(serde_json::from_str::<TranslatedBy>(&json).ok(), Some(tier));
            prop_assert_eq!(json, format!("\"{}\"", tier.as_str()));
            // Every tier appears in TRANSLATION_TIERS exactly once.
            prop_assert!(TRANSLATION_TIERS.contains(&tier));
        }

        #[test]
        fn prop_translation_tier_index_matches_ord(
            a in translated_by_strategy(),
            b in translated_by_strategy(),
        ) {
            let index = |t: TranslatedBy| {
                TRANSLATION_TIERS.iter().position(|x| *x == t).unwrap_or(usize::MAX)
            };
            prop_assert_eq!(a < b, index(a) < index(b));
            prop_assert_eq!(a == b, index(a) == index(b));
        }
    }
}
