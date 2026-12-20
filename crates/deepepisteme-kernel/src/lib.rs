#![forbid(unsafe_code)]

//! DeepEpisteme core epistemic kernel.
//!
//! Pure, deterministic, zero-unsafe implementation of the DeepEpisteme kernel:
//! basis ladder, fuzzy interval algebra, exception register, claim envelope,
//! evidence validation, kernel rules (V12, V25, V27, V33), double-encoding
//! detector, independent-origin counter, and ECMAScript-parity canonical SHA-256.

pub mod canonical;
pub mod core;
pub mod encoding;
pub mod evidence;
pub mod exceptions;
pub mod kinds;
pub mod origins;
pub mod pipeline;
pub mod review;
pub mod translation;

#[cfg(kani)]
mod kani_proofs;

pub fn kernel_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_is_non_empty() {
        assert!(!kernel_version().is_empty());
    }
}
