/**
 * agora/index.ts: the optional Agora layer, as one barrel.
 *
 * Register and governance only. A deployment opts in by importing this
 * surface; nothing in the engine imports it, so a deployment that never
 * opens community proposals carries none of it. The star re-exports cover
 * the full register surface (including TERMINAL_PROPOSAL_STATES,
 * isTerminalStatus, sweepLapsedProposals and buildCorrectionsIndex) and
 * the governance surface.
 */

export * from './register.ts';
export * from './governance.ts';
export * from './agent-intake.ts';
