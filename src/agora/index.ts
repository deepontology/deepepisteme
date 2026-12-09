/**
 * agora/index.ts: the optional Agora layer, as one barrel.
 *
 * Register and governance only. A deployment opts in by importing this
 * surface; nothing in the engine imports it, so a deployment that never
 * opens community proposals carries none of it.
 */

export * from './register.ts';
export * from './governance.ts';
