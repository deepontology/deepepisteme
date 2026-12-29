/**
 * atlas/rules: the rules about a map of power, in register order.
 *
 * One file per rule or small family; each family lands in its own pull
 * request, and the order here is the order findings are reported in.
 */

import type { Rule } from '../../kernel/rules.ts';
import { V1 } from './ownership-sum.ts';
import { V7 } from './board-overlap.ts';
import { V31 } from './horizon.ts';
import { V32 } from './vacancy-overlap.ts';
import { V22 } from './interval-trims.ts';
import { V9 } from './unmoored-influence.ts';
import { V3 } from './company-registration.ts';
import { V4 } from './contract-award.ts';
import { V10 } from './place-geography.ts';
import { V16 } from './relationship-duplicates.ts';
import { V17 } from './event-rupture.ts';
import { V8 } from './event-causal.ts';
import { V11 } from './event-orphan.ts';
import { V37 } from './referential-integrity.ts';
import {
  DEFAULT_DIRECTION_ENDPOINTS,
  V14,
  type DirectionEndpointRule,
  type EndpointKind
} from './edge-direction.ts';

export const ATLAS_RULES: readonly Rule[] = Object.freeze([
  V4,
  V10,
  V16,
  V17,
  V8,
  V3,
  V11,
  V1,
  V7,
  V31,
  V32,
  V22,
  V9,
  V37,
  V14
]);

export { V1, V3, V4, V7, V8, V9, V10, V11, V14, V16, V17, V22, V31, V32, V37, DEFAULT_DIRECTION_ENDPOINTS };
export type { DirectionEndpointRule, EndpointKind };
