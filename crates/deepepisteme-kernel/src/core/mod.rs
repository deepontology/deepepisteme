//! Aeneas-compatible pure epistemic core modules.
//!
//! Keep functions here pure, panic-free, zero-unsafe, with no interior
//! mutability or dynamic dispatch so both Kani and future Aeneas -> Lean 4
//! verification apply cleanly.

pub mod alignment;
pub mod basis;
pub mod envelope;
pub mod rules;
pub mod time;
