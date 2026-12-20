/**
 * test/alignment.ts: alignment contracts, default slots, verdicts, span
 * checks, V34/V35 rules and the slots CLI command.
 */

import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { createEngine, type Deployment } from '../src/engine.ts';
import { ruritania } from '../examples/ruritania/deployment.ts';
import { NO_EXCEPTIONS } from '../src/kernel/exceptions.ts';
import {
  ALIGNMENT_VERDICTS,
  AlignmentRecordSchema,
  AlignmentSlotSchema,
  AlignmentSpanSchema,
  AlignmentVerdictSchema,
  SlotAlignmentResultSchema,
  checkAlignmentSpan,
  defaultSlotsForKind,
  deriveRecordVerdict,
  type AlignmentRecord,
  type AlignmentSpan,
  type AlignmentVerdict,
  type SlotAlignmentResult
} from '../src/kernel/alignment.ts';
import { V34, V35, type RuleContext } from '../src/kernel/rules.ts';

let failures = 0;
let passes = 0;

function assert(name: string, cond: boolean, detail = '') {
  if (cond) {
    passes++;
    console.log(`  ✓ ${name}`);
  } else {
    failures++;
    console.error(`  ✗ ${name}${detail ? `: ${detail}` : ''}`);
  }
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(ROOT, 'bin', 'deepepisteme.js');

function runCli(args: readonly string[]) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd: ROOT, encoding: 'utf8' });
}

const engine = createEngine(ruritania);
const HASH = 'a'.repeat(64);

function validRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'align-1',
    record: { kind: 'event', id: 'ev-cabinet-reshuffle-2024' },
    sourceId: 'herald-ruritania-2024-03-10',
    captureHash: HASH,
    datasetHash: 'b'.repeat(64),
    modelId: 'model-a',
    rubricHash: 'c'.repeat(64),
    evaluatedAt: '2026-06-01T12:34:56Z',
    verdict: 'supported',
    slots: [
      {
        slot: 'date',
        verdict: 'supported',
        span: { quote: '2024-03-10', startByte: 0, endByte: 10, page: 1, pageEnd: 1, startLine: 1, endLine: 1 },
        probability: 0.9,
        confidence: 0.8
      }
    ],
    ...overrides
  };
}

// ---------------------------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------------------------

{
  assert(
    'ALIGNMENT_VERDICTS: the five verdicts in order',
    ALIGNMENT_VERDICTS.join(',') === 'supported,partly,contradicted,not-stated,unreadable',
    ALIGNMENT_VERDICTS.join(',')
  );
  assert(
    'AlignmentVerdictSchema: options are the five verdicts',
    AlignmentVerdictSchema.options.join(',') === ALIGNMENT_VERDICTS.join(',')
  );

  assert('AlignmentSlotSchema: valid slot accepted', AlignmentSlotSchema.safeParse({ slot: 'date', sentence: 'Event date is 2024.', value: '2024' }).success);
  assert('AlignmentSlotSchema: missing field rejected', !AlignmentSlotSchema.safeParse({ slot: 'date', sentence: 'x' }).success);
  assert('AlignmentSlotSchema: extra field rejected', !AlignmentSlotSchema.safeParse({ slot: 'date', sentence: 'x', value: '2024', extra: 1 }).success);

  assert('AlignmentSpanSchema: valid span accepted', AlignmentSpanSchema.safeParse({ quote: 'x', startByte: 0, endByte: 0 }).success);
  assert('AlignmentSpanSchema: page and line range accepted', AlignmentSpanSchema.safeParse({ quote: 'x', startByte: 1, endByte: 4, page: 2, pageEnd: 3, startLine: 4, endLine: 6 }).success);
  assert('AlignmentSpanSchema: negative start rejected', !AlignmentSpanSchema.safeParse({ quote: 'x', startByte: -1, endByte: 2 }).success);
  assert('AlignmentSpanSchema: end before start rejected', !AlignmentSpanSchema.safeParse({ quote: 'x', startByte: 5, endByte: 4 }).success);
  assert('AlignmentSpanSchema: fractional byte rejected', !AlignmentSpanSchema.safeParse({ quote: 'x', startByte: 0.5, endByte: 2 }).success);
  assert('AlignmentSpanSchema: page zero rejected', !AlignmentSpanSchema.safeParse({ quote: 'x', startByte: 0, endByte: 1, page: 0 }).success);
  assert('AlignmentSpanSchema: pageEnd before page rejected', !AlignmentSpanSchema.safeParse({ quote: 'x', startByte: 0, endByte: 1, page: 3, pageEnd: 2 }).success);
  assert('AlignmentSpanSchema: startLine zero rejected', !AlignmentSpanSchema.safeParse({ quote: 'x', startByte: 0, endByte: 1, startLine: 0 }).success);
  assert('AlignmentSpanSchema: endLine before startLine rejected', !AlignmentSpanSchema.safeParse({ quote: 'x', startByte: 0, endByte: 1, startLine: 4, endLine: 3 }).success);
  assert('AlignmentSpanSchema: extra field rejected', !AlignmentSpanSchema.safeParse({ quote: 'x', startByte: 0, endByte: 1, extra: true }).success);

  assert(
    'SlotAlignmentResultSchema: valid result accepted',
    SlotAlignmentResultSchema.safeParse({ slot: 'date', verdict: 'supported', span: { quote: 'x', startByte: 0, endByte: 1 }, probability: 0, confidence: 1, flag: 'note' }).success
  );
  assert('SlotAlignmentResultSchema: probability above one rejected', !SlotAlignmentResultSchema.safeParse({ slot: 'date', verdict: 'supported', probability: 1.1 }).success);
  assert('SlotAlignmentResultSchema: probability below zero rejected', !SlotAlignmentResultSchema.safeParse({ slot: 'date', verdict: 'supported', probability: -0.1 }).success);
  assert('SlotAlignmentResultSchema: confidence above one rejected', !SlotAlignmentResultSchema.safeParse({ slot: 'date', verdict: 'supported', confidence: 1.1 }).success);
  assert('SlotAlignmentResultSchema: unknown verdict rejected', !SlotAlignmentResultSchema.safeParse({ slot: 'date', verdict: 'maybe' }).success);
  assert('SlotAlignmentResultSchema: extra field rejected', !SlotAlignmentResultSchema.safeParse({ slot: 'date', verdict: 'supported', extra: 1 }).success);

  assert('AlignmentRecordSchema: valid record accepted', AlignmentRecordSchema.safeParse(validRecord()).success);
  assert(
    'AlignmentRecordSchema: optional fields accepted',
    AlignmentRecordSchema.safeParse(
      validRecord({
        modelFamily: 'family-a',
        disagreement: true,
        policyRoute: 'desk'
      })
    ).success
  );
  for (const route of ['auto-accept', 'desk', 'reject']) {
    assert(`AlignmentRecordSchema: policyRoute ${route} accepted`, AlignmentRecordSchema.safeParse(validRecord({ policyRoute: route })).success);
  }
  assert('AlignmentRecordSchema: unknown policyRoute rejected', !AlignmentRecordSchema.safeParse(validRecord({ policyRoute: 'escalate' })).success);
  assert('AlignmentRecordSchema: missing sourceId rejected', !AlignmentRecordSchema.safeParse(validRecord({ sourceId: undefined })).success);
  assert('AlignmentRecordSchema: short captureHash rejected', !AlignmentRecordSchema.safeParse(validRecord({ captureHash: 'abc' })).success);
  assert('AlignmentRecordSchema: uppercase captureHash rejected', !AlignmentRecordSchema.safeParse(validRecord({ captureHash: 'A'.repeat(64) })).success);
  assert('AlignmentRecordSchema: non-hex datasetHash rejected', !AlignmentRecordSchema.safeParse(validRecord({ datasetHash: 'z'.repeat(64) })).success);
  assert('AlignmentRecordSchema: short rubricHash rejected', !AlignmentRecordSchema.safeParse(validRecord({ rubricHash: 'abcd' })).success);
  assert('AlignmentRecordSchema: non-UTC evaluatedAt rejected', !AlignmentRecordSchema.safeParse(validRecord({ evaluatedAt: '2026-06-01T12:34:56+01:00' })).success);
  assert('AlignmentRecordSchema: evaluatedAt without time rejected', !AlignmentRecordSchema.safeParse(validRecord({ evaluatedAt: '2026-06-01' })).success);
  assert('AlignmentRecordSchema: fractional evaluatedAt accepted', AlignmentRecordSchema.safeParse(validRecord({ evaluatedAt: '2026-06-01T12:34:56.789Z' })).success);
  assert('AlignmentRecordSchema: extra top-level field rejected', !AlignmentRecordSchema.safeParse(validRecord({ extra: true })).success);
  assert('AlignmentRecordSchema: extra record field rejected', !AlignmentRecordSchema.safeParse(validRecord({ record: { kind: 'event', id: 'ev-1', extra: 1 } })).success);
  assert('AlignmentRecordSchema: slots must be a list', !AlignmentRecordSchema.safeParse(validRecord({ slots: {} })).success);
}

// ---------------------------------------------------------------------------------------------
// Default slots and engine.slots
// ---------------------------------------------------------------------------------------------

{
  assert('defaultSlotsForKind: unknown kind returns no slots', defaultSlotsForKind('unknown-kind', { anything: 'x' }).length === 0);
  assert('engine.slots: unknown kind returns no slots', engine.slots('unknown-kind', { anything: 'x' }).length === 0);

  const position = {
    id: 'pos-1',
    holder: '  elena-varn  ',
    role: 'role-infra-minister.',
    constituency: { id: 'const-north', name_en: '  North Province  ' },
    institution: 'ministry-infrastructure',
    start: '2022-03-15',
    end: '2024-03-10',
    acting: true,
    attributed_to: 'The Herald'
  };
  const positionSlots = defaultSlotsForKind('position', position);
  assert(
    'position slots: order and values are exact',
    JSON.stringify(positionSlots) ===
      JSON.stringify([
        { slot: 'holder', sentence: 'Holder is elena-varn.', value: 'elena-varn' },
        { slot: 'role', sentence: 'Role is role-infra-minister.', value: 'role-infra-minister.' },
        { slot: 'constituency', sentence: 'Constituency is North Province.', value: 'North Province' },
        { slot: 'institution', sentence: 'Institution is ministry-infrastructure.', value: 'ministry-infrastructure' },
        { slot: 'start', sentence: 'Start date is 2022-03-15.', value: '2022-03-15' },
        { slot: 'end', sentence: 'End date is 2024-03-10.', value: '2024-03-10' },
        { slot: 'acting', sentence: 'Appointment is acting.', value: 'true' },
        { slot: 'attribution', sentence: 'Claim is attributed to The Herald.', value: 'The Herald' }
      ]),
    JSON.stringify(positionSlots)
  );
  assert(
    'engine.slots: position matches the default slots',
    JSON.stringify(engine.slots('position', position)) === JSON.stringify(positionSlots)
  );
  assert(
    'engine.slots: position is deterministic',
    JSON.stringify(engine.slots('position', position)) === JSON.stringify(engine.slots('position', position))
  );
  assert(
    'position slots: blank strings are omitted and constituency falls back to id',
    JSON.stringify(
      defaultSlotsForKind('position', {
        holder: '   ',
        role: '',
        constituency: { id: 'const-south', name_en: '  ' },
        institution: '  ',
        acting: false,
        attributed_to: ''
      })
    ) === JSON.stringify([{ slot: 'constituency', sentence: 'Constituency is const-south.', value: 'const-south' }])
  );

  const relationship = {
    from: '  elena-varn  ',
    to: 'marco-tell.',
    type: 'appointment',
    subtype: 'delegated',
    description: 'Varn appointed Tell.',
    start: '2021',
    end: '2024',
    finance: { amount: 400000, currency: 'EUR', year: 2024 },
    equity: { pct: 51 },
    attributed_to: 'The Herald'
  };
  const relationshipSlots = defaultSlotsForKind('relationship', relationship);
  assert(
    'relationship slots: order and values are exact',
    JSON.stringify(relationshipSlots) ===
      JSON.stringify([
        { slot: 'parties', sentence: 'Relationship connects elena-varn and marco-tell.', value: 'elena-varn -> marco-tell.' },
        { slot: 'predicate', sentence: 'Relationship type is appointment.', value: 'appointment' },
        { slot: 'subtype', sentence: 'Relationship qualifier is delegated.', value: 'delegated' },
        { slot: 'description', sentence: 'Description: Varn appointed Tell.', value: 'Varn appointed Tell.' },
        { slot: 'start', sentence: 'Start date is 2021.', value: '2021' },
        { slot: 'end', sentence: 'End date is 2024.', value: '2024' },
        { slot: 'value', sentence: 'Finance amount is 400000.', value: '400000' },
        { slot: 'currency', sentence: 'Finance currency is EUR.', value: 'EUR' },
        { slot: 'date', sentence: 'Finance year is 2024.', value: '2024' },
        { slot: 'equity', sentence: 'Equity stake is 51%.', value: '51%' },
        { slot: 'attribution', sentence: 'Claim is attributed to The Herald.', value: 'The Herald' }
      ]),
    JSON.stringify(relationshipSlots)
  );
  assert(
    'relationship slots: parties omitted unless both ends are non-blank',
    defaultSlotsForKind('relationship', { from: 'a', to: '  ' }).every((slot) => slot.slot !== 'parties')
  );

  const eventRecord = {
    date: '2024-03-10',
    date_end: '2024-03-11',
    title_en: 'A cabinet reshuffle.',
    category: 'political',
    summary: 'The portfolio moved hands.',
    actors: ['  elena-varn ', 'marco-tell', ' '],
    institutions: ['ministry-infrastructure'],
    attributed_to: 'The Herald'
  };
  const eventSlots = defaultSlotsForKind('event', eventRecord);
  assert(
    'event slots: order and values are exact',
    JSON.stringify(eventSlots) ===
      JSON.stringify([
        { slot: 'date', sentence: 'Event date is 2024-03-10.', value: '2024-03-10' },
        { slot: 'end', sentence: 'Event end date is 2024-03-11.', value: '2024-03-11' },
        { slot: 'title', sentence: 'Event title is A cabinet reshuffle.', value: 'A cabinet reshuffle.' },
        { slot: 'category', sentence: 'Event category is political.', value: 'political' },
        { slot: 'claim', sentence: 'Event summary: The portfolio moved hands.', value: 'The portfolio moved hands.' },
        { slot: 'parties', sentence: 'Actors involved: elena-varn, marco-tell.', value: 'elena-varn, marco-tell' },
        { slot: 'institution', sentence: 'Institutions involved: ministry-infrastructure.', value: 'ministry-infrastructure' },
        { slot: 'attribution', sentence: 'Claim is attributed to The Herald.', value: 'The Herald' }
      ]),
    JSON.stringify(eventSlots)
  );

  const contract = {
    title_en: 'Rail concession award',
    institution: 'ministry-infrastructure',
    kind: 'concession',
    status: 'signed',
    winner: 'ruritania-railways',
    award: { value: '400000000', currency: 'EUR', year: 2024 },
    start: '2024-06-01',
    end: '2030-06-01',
    attributed_to: 'The Herald'
  };
  const contractSlots = defaultSlotsForKind('contract', contract);
  assert(
    'contract slots: order and values are exact',
    JSON.stringify(contractSlots) ===
      JSON.stringify([
        { slot: 'title', sentence: 'Contract title is Rail concession award.', value: 'Rail concession award' },
        { slot: 'institution', sentence: 'Buying institution is ministry-infrastructure.', value: 'ministry-infrastructure' },
        { slot: 'kind', sentence: 'Contract kind is concession.', value: 'concession' },
        { slot: 'status', sentence: 'Contract status is signed.', value: 'signed' },
        { slot: 'parties', sentence: 'Contract winner is ruritania-railways.', value: 'ruritania-railways' },
        { slot: 'value', sentence: 'Award value is 400000000.', value: '400000000' },
        { slot: 'currency', sentence: 'Award currency is EUR.', value: 'EUR' },
        { slot: 'date', sentence: 'Award year is 2024.', value: '2024' },
        { slot: 'start', sentence: 'Start date is 2024-06-01.', value: '2024-06-01' },
        { slot: 'end', sentence: 'End date is 2030-06-01.', value: '2030-06-01' },
        { slot: 'attribution', sentence: 'Claim is attributed to The Herald.', value: 'The Herald' }
      ]),
    JSON.stringify(contractSlots)
  );

  const person = {
    name_en: 'Elena Varn',
    birth: '1970-01-01',
    death: '?',
    birthplace: 'Rivertown',
    nationality: ['TN', 'FR'],
    tagline: 'Minister of Infrastructure (2022-2024)',
    summary: 'Career civil servant.',
    attributed_to: 'The Herald'
  };
  const personSlots = defaultSlotsForKind('person', person);
  assert(
    'person slots: order and values are exact',
    JSON.stringify(personSlots) ===
      JSON.stringify([
        { slot: 'name', sentence: 'Person name is Elena Varn.', value: 'Elena Varn' },
        { slot: 'start', sentence: 'Date of birth is 1970-01-01.', value: '1970-01-01' },
        { slot: 'end', sentence: 'Date of death is ?.', value: '?' },
        { slot: 'birthplace', sentence: 'Place of birth is Rivertown.', value: 'Rivertown' },
        { slot: 'nationality', sentence: 'Nationality: TN, FR.', value: 'TN, FR' },
        { slot: 'role', sentence: 'Identification: Minister of Infrastructure (2022-2024).', value: 'Minister of Infrastructure (2022-2024)' },
        { slot: 'claim', sentence: 'Summary: Career civil servant.', value: 'Career civil servant.' },
        { slot: 'attribution', sentence: 'Claim is attributed to The Herald.', value: 'The Herald' }
      ]),
    JSON.stringify(personSlots)
  );

  const worldClaim = {
    entity: 'ministry-infrastructure',
    claim: 'A circulating account holds that a neighbour owns the railway.',
    assessment: 'The register records no foreign stake.',
    attributed_to: 'A regional newsletter'
  };
  const worldClaimSlots = defaultSlotsForKind('world-claim', worldClaim);
  assert(
    'world-claim slots: order and values are exact',
    JSON.stringify(worldClaimSlots) ===
      JSON.stringify([
        { slot: 'institution', sentence: 'Subject entity is ministry-infrastructure.', value: 'ministry-infrastructure' },
        { slot: 'claim', sentence: 'Claim: A circulating account holds that a neighbour owns the railway.', value: 'A circulating account holds that a neighbour owns the railway.' },
        { slot: 'assessment', sentence: 'Assessment: The register records no foreign stake.', value: 'The register records no foreign stake.' },
        { slot: 'attribution', sentence: 'Claim is attributed to A regional newsletter.', value: 'A regional newsletter' }
      ]),
    JSON.stringify(worldClaimSlots)
  );
  assert(
    'world-claim slots: null entity is omitted',
    defaultSlotsForKind('world-claim', { entity: null, claim: 'A claim.' }).every((slot) => slot.slot !== 'institution')
  );

  const customDeployment: Deployment = {
    name: 'Widget Ledger',
    time: ruritania.time,
    sourceLanguages: ['en'],
    atlas: { include: false },
    extraKinds: [
      {
        kind: 'widget',
        file: 'widgets.yaml',
        schema: z.strictObject({ id: z.string(), label: z.string().optional() }),
        bearsClaims: false,
        layer: 'deployment',
        slots: (record) => [
          { slot: 'label', sentence: `Label is ${String(record.label ?? '')}.`, value: String(record.label ?? '') }
        ]
      }
    ]
  };
  const customEngine = createEngine(customDeployment);
  const customSlots = customEngine.slots('widget', { id: 'w-1', label: 'Gear' });
  assert(
    'custom slots hook wins over defaults',
    JSON.stringify(customSlots) === JSON.stringify([{ slot: 'label', sentence: 'Label is Gear.', value: 'Gear' }])
  );
  assert('custom kind without hook has no default slots', defaultSlotsForKind('widget', { id: 'w-1', label: 'Gear' }).length === 0);
}

// ---------------------------------------------------------------------------------------------
// deriveRecordVerdict
// ---------------------------------------------------------------------------------------------

{
  const slots = (...verdicts: AlignmentVerdict[]): Pick<SlotAlignmentResult, 'verdict'>[] =>
    verdicts.map((verdict) => ({ verdict }));

  assert('verdict: zero slots is unreadable', deriveRecordVerdict([]) === 'unreadable');
  assert('verdict: all unreadable is unreadable', deriveRecordVerdict(slots('unreadable', 'unreadable')) === 'unreadable');
  assert('verdict: any contradicted dominates', deriveRecordVerdict(slots('supported', 'contradicted', 'partly')) === 'contradicted');
  assert('verdict: contradicted with unreadable is contradicted', deriveRecordVerdict(slots('unreadable', 'contradicted')) === 'contradicted');
  assert('verdict: single contradicted is contradicted', deriveRecordVerdict(slots('contradicted')) === 'contradicted');
  assert('verdict: all supported is supported', deriveRecordVerdict(slots('supported', 'supported')) === 'supported');
  assert('verdict: single supported is supported', deriveRecordVerdict(slots('supported')) === 'supported');
  assert('verdict: single partly is partly', deriveRecordVerdict(slots('partly')) === 'partly');
  assert('verdict: supported and partly is partly', deriveRecordVerdict(slots('supported', 'partly')) === 'partly');
  assert('verdict: supported and not-stated is partly', deriveRecordVerdict(slots('supported', 'not-stated')) === 'partly');
  assert('verdict: partly and unreadable is partly', deriveRecordVerdict(slots('partly', 'unreadable')) === 'partly');
  assert('verdict: unreadable and supported is partly', deriveRecordVerdict(slots('unreadable', 'supported')) === 'partly');
  assert('verdict: all not-stated is not-stated', deriveRecordVerdict(slots('not-stated', 'not-stated')) === 'not-stated');
  assert('verdict: not-stated with unreadable is not-stated', deriveRecordVerdict(slots('unreadable', 'not-stated')) === 'not-stated');
}

// ---------------------------------------------------------------------------------------------
// checkAlignmentSpan and engine.checkAlignment
// ---------------------------------------------------------------------------------------------

{
  const encoder = new TextEncoder();
  const ascii = 'The minister resigned at noon.';
  const resignStart = ascii.indexOf('resigned');
  const resignEnd = resignStart + 'resigned'.length;

  const exact = checkAlignmentSpan(
    {
      slots: [
        {
          slot: 'verb',
          span: { quote: 'resigned', startByte: resignStart, endByte: resignEnd }
        }
      ]
    },
    ascii
  );
  assert('span: exact ASCII range matches string capture', exact.ok && exact.issues.length === 0, JSON.stringify(exact));
  assert(
    'span: exact ASCII range matches byte capture',
    engine.checkAlignment(
      { slots: [{ slot: 'verb', span: { quote: 'resigned', startByte: resignStart, endByte: resignEnd } }] },
      encoder.encode(ascii)
    ).ok
  );

  const french = 'Le café est fermé.';
  const frenchStart = encoder.encode('Le ').length;
  const frenchEnd = frenchStart + encoder.encode('café').length;
  const frenchCheck = checkAlignmentSpan(
    { slots: [{ slot: 'drink', span: { quote: 'café', startByte: frenchStart, endByte: frenchEnd } }] },
    french
  );
  assert('span: multi-byte UTF-8 range matches', frenchCheck.ok, JSON.stringify(frenchCheck));
  const frenchBuffer = engine.checkAlignment(
    { slots: [{ slot: 'drink', span: { quote: 'café', startByte: frenchStart, endByte: frenchEnd } }] },
    Buffer.from(french, 'utf8')
  );
  assert('span: Buffer capture is accepted as Uint8Array', frenchBuffer.ok && Buffer.isBuffer(Buffer.from(french, 'utf8')));

  const arabic = 'تونس مدينة قديمة على البحر المتوسط، أسسها الفينيقيون.';
  const arabicStart = encoder.encode('تونس ').length;
  const arabicEnd = arabicStart + encoder.encode('مدينة').length;
  const arabicExact = checkAlignmentSpan(
    { slots: [{ slot: 'city', span: { quote: 'مدينة', startByte: arabicStart, endByte: arabicEnd } }] },
    arabic
  );
  assert('span: multi-byte Arabic range matches', arabicExact.ok, JSON.stringify(arabicExact));
  const arabicSearch = checkAlignmentSpan(
    { slots: [{ slot: 'city', span: { quote: 'الفينيقيون' } }] },
    arabic
  );
  assert('span: Arabic quote search without byte range matches', arabicSearch.ok, JSON.stringify(arabicSearch));

  const singleCharEdit = checkAlignmentSpan(
    { slots: [{ slot: 'verb', span: { quote: 'resigned!', startByte: resignStart, endByte: resignEnd } }] },
    ascii
  );
  assert(
    'span: a single-character difference is a span mismatch',
    !singleCharEdit.ok &&
      singleCharEdit.issues.length === 1 &&
      singleCharEdit.issues[0]?.code === 'span-mismatch' &&
      singleCharEdit.issues[0]?.message ===
        `slot "verb": quoted span does not match capture bytes at [${resignStart}, ${resignEnd})`,
    JSON.stringify(singleCharEdit)
  );

  const shifted = checkAlignmentSpan(
    { slots: [{ slot: 'verb', span: { quote: 'resigned', startByte: resignStart + 1, endByte: resignEnd + 1 } }] },
    ascii
  );
  assert('span: shifted range is a span mismatch', !shifted.ok && shifted.issues[0]?.code === 'span-mismatch');

  const searchMatch = checkAlignmentSpan(
    { slots: [{ slot: 'verb', span: { quote: 'resigned' } }] },
    ascii
  );
  assert('span: omitted byte range searches and matches', searchMatch.ok && searchMatch.issues.length === 0);
  const searchMiss = checkAlignmentSpan(
    { slots: [{ slot: 'verb', span: { quote: 'appointed' } }] },
    ascii
  );
  assert(
    'span: omitted byte range search miss is quote-not-found',
    !searchMiss.ok &&
      searchMiss.issues.length === 1 &&
      searchMiss.issues[0]?.code === 'quote-not-found' &&
      searchMiss.issues[0]?.message === 'slot "verb": quoted span not found in capture bytes',
    JSON.stringify(searchMiss)
  );
  assert(
    'span: search in empty capture misses',
    !checkAlignmentSpan({ slots: [{ slot: 'x', span: { quote: 'any' } }] }, '').ok
  );

  const emptyQuote = checkAlignmentSpan(
    { slots: [{ slot: 'claim', span: { quote: '', startByte: 0, endByte: 0 } }] },
    ascii
  );
  assert(
    'span: empty quote is missing-quote',
    !emptyQuote.ok &&
      emptyQuote.issues[0]?.code === 'missing-quote' &&
      emptyQuote.issues[0]?.message === 'slot "claim": span quote must be non-empty',
    JSON.stringify(emptyQuote)
  );

  const bytes = encoder.encode(ascii);
  const outOfBounds = checkAlignmentSpan(
    { slots: [{ slot: 'verb', span: { quote: 'noon', startByte: bytes.length - 2, endByte: bytes.length + 5 } }] },
    bytes
  );
  assert(
    'span: range past capture length is out-of-bounds',
    !outOfBounds.ok &&
      outOfBounds.issues[0]?.code === 'out-of-bounds' &&
      outOfBounds.issues[0]?.message ===
        `slot "verb": byte range [${bytes.length - 2}, ${bytes.length + 5}) exceeds capture length ${bytes.length}`,
    JSON.stringify(outOfBounds)
  );

  const invalidRanges: Array<{ name: string; startByte?: number; endByte?: number; label: string }> = [
    { name: 'negative start', startByte: -1, endByte: 2, label: '[-1, 2)' },
    { name: 'end before start', startByte: 5, endByte: 4, label: '[5, 4)' },
    { name: 'fractional start', startByte: 1.5, endByte: 3, label: '[1.5, 3)' },
    { name: 'missing end', startByte: 1, label: '[1, undefined)' },
    { name: 'missing start', endByte: 2, label: '[undefined, 2)' }
  ];
  for (const range of invalidRanges) {
    const span: { quote: string; startByte?: number; endByte?: number } = { quote: 'x' };
    if ('startByte' in range) span.startByte = range.startByte;
    if ('endByte' in range) span.endByte = range.endByte;
    const result = checkAlignmentSpan({ slots: [{ slot: 's', span }] }, ascii);
    assert(
      `span: ${range.name} is invalid-range`,
      !result.ok &&
        result.issues[0]?.code === 'invalid-range' &&
        result.issues[0]?.message === `slot "s": invalid byte range ${range.label}`,
      JSON.stringify(result)
    );
  }

  const multiple = checkAlignmentSpan(
    {
      slots: [
        { slot: 'skip' },
        { slot: 'one', span: { quote: 'resigned' } },
        { slot: 'two', span: { quote: 'absent' } },
        { slot: 'three', span: { quote: '' } }
      ]
    },
    ascii
  );
  assert(
    'span: slots without spans are skipped and issues keep slot order',
    !multiple.ok &&
      multiple.issues.length === 2 &&
      multiple.issues[0]?.slot === 'two' &&
      multiple.issues[0]?.code === 'quote-not-found' &&
      multiple.issues[1]?.slot === 'three' &&
      multiple.issues[1]?.code === 'missing-quote',
    JSON.stringify(multiple)
  );
}

// ---------------------------------------------------------------------------------------------
// V34 and V35
// ---------------------------------------------------------------------------------------------

function baseContext(overrides: Partial<RuleContext> = {}): RuleContext {
  return {
    records: {},
    exceptions: NO_EXCEPTIONS,
    claimKinds: new Set<string>(),
    registries: new Set<string>(),
    ...overrides
  };
}

function alignmentWith(overrides: Partial<AlignmentRecord> = {}): AlignmentRecord {
  return {
    id: 'align-1',
    record: { kind: 'event', id: 'ev-1' },
    sourceId: 'src-1',
    captureHash: HASH,
    datasetHash: 'b'.repeat(64),
    modelId: 'model-a',
    rubricHash: 'c'.repeat(64),
    evaluatedAt: '2026-06-01T12:34:56Z',
    verdict: 'supported',
    slots: [{ slot: 'date', verdict: 'supported' }],
    ...overrides
  };
}

{
  const empty = baseContext();
  assert('V34: no alignments produces no findings', V34.run(empty).length === 0);
  assert('V34: empty alignments produces no findings', V34.run(baseContext({ alignments: [] })).length === 0);

  const noSpans = V34.run(baseContext({ alignments: [alignmentWith()] }));
  assert('V34: alignment without spans produces no findings', noSpans.length === 0, JSON.stringify(noSpans));

  const span: AlignmentSpan = { quote: 'hello', startByte: 0, endByte: 5 };
  const withSpan = alignmentWith({
    slots: [{ slot: 'greeting', verdict: 'supported', span }]
  });
  const missingCapture = V34.run(baseContext({ alignments: [withSpan] }));
  assert(
    'V34: missing capture warns with the exact sentence',
    missingCapture.length === 1 &&
      missingCapture[0]?.rule === 'V34' &&
      missingCapture[0]?.severity === 'warning' &&
      missingCapture[0]?.record?.kind === 'event' &&
      missingCapture[0]?.record?.id === 'ev-1' &&
      missingCapture[0]?.message === `alignment align-1: capture ${HASH} not provided for span verification (V34)`,
    JSON.stringify(missingCapture)
  );

  const validCapture = V34.run(
    baseContext({ alignments: [withSpan], captures: new Map([[HASH, new TextEncoder().encode('hello world')]]) })
  );
  assert('V34: valid span against provided capture has no finding', validCapture.length === 0, JSON.stringify(validCapture));

  const tampered = alignmentWith({
    slots: [{ slot: 'greeting', verdict: 'supported', span: { quote: 'hallo', startByte: 0, endByte: 5 } }]
  });
  const tamperedFindings = V34.run(
    baseContext({ alignments: [tampered], captures: new Map([[HASH, new TextEncoder().encode('hello world')]]) })
  );
  assert(
    'V34: tampered span warns with the issue sentence',
    tamperedFindings.length === 1 &&
      tamperedFindings[0]?.message ===
        'alignment align-1 slot "greeting": quoted span does not match capture bytes at [0, 5) (V34)',
    JSON.stringify(tamperedFindings)
  );

  const flagged = alignmentWith({
    slots: [{ slot: 'missing', verdict: 'not-stated', flag: 'span-not-found' }]
  });
  const flagFindings = V34.run(baseContext({ alignments: [flagged] }));
  assert(
    'V34: span-not-found flag without span warns',
    flagFindings.length === 1 &&
      flagFindings[0]?.message === `alignment align-1 slot "missing": flagged span-not-found (V34)`,
    JSON.stringify(flagFindings)
  );
  const flaggedWithSpan = alignmentWith({
    slots: [{ slot: 'missing', verdict: 'supported', flag: 'span-not-found', span }]
  });
  assert(
    'V34: span-not-found flag beside a span is left to the span check',
    V34.run(baseContext({ alignments: [flaggedWithSpan] })).length === 1 &&
      V34.run(baseContext({ alignments: [flaggedWithSpan] }))[0]?.message.includes('capture') === true
  );
  const mixed = alignmentWith({
    slots: [
      { slot: 'greeting', verdict: 'supported', span },
      { slot: 'missing', verdict: 'not-stated', flag: 'span-not-found' }
    ]
  });
  const mixedFindings = V34.run(baseContext({ alignments: [mixed] }));
  assert(
    'V34: a missing capture and a flagged slot each warn',
    mixedFindings.length === 2 &&
      mixedFindings.every((finding) => finding.rule === 'V34' && finding.severity === 'warning'),
    JSON.stringify(mixedFindings)
  );

  assert('V35: no alignments produces no findings', V35.run(empty).length === 0);
  assert('V35: empty alignments produces no findings', V35.run(baseContext({ alignments: [] })).length === 0);
  assert(
    'V35: supported alignment produces no finding',
    V35.run(baseContext({ alignments: [alignmentWith()] })).length === 0
  );
  assert(
    'V35: partly and not-stated alignments produce no finding',
    V35.run(
      baseContext({
        alignments: [
          alignmentWith({ id: 'align-partly', verdict: 'partly', slots: [{ slot: 'a', verdict: 'partly' }] }),
          alignmentWith({ id: 'align-none', verdict: 'not-stated', slots: [{ slot: 'b', verdict: 'not-stated' }] })
        ]
      })
    ).length === 0
  );

  const contradictedSlot = alignmentWith({
    verdict: 'partly',
    slots: [
      { slot: 'date', verdict: 'supported' },
      { slot: 'holder', verdict: 'contradicted' },
      { slot: 'role', verdict: 'contradicted' }
    ]
  });
  const slotFindings = V35.run(baseContext({ alignments: [contradictedSlot] }));
  assert(
    'V35: contradicted slots warn naming every slot',
    slotFindings.length === 1 &&
      slotFindings[0]?.rule === 'V35' &&
      slotFindings[0]?.severity === 'warning' &&
      slotFindings[0]?.record?.kind === 'event' &&
      slotFindings[0]?.record?.id === 'ev-1' &&
      slotFindings[0]?.message ===
        'alignment align-1 (src-1) contradicts record on slot(s) holder, role; flagged for human review (V35)',
    JSON.stringify(slotFindings)
  );

  const contradictedVerdict = alignmentWith({
    id: 'align-2',
    verdict: 'contradicted',
    slots: [{ slot: 'date', verdict: 'not-stated' }]
  });
  const verdictFindings = V35.run(baseContext({ alignments: [contradictedVerdict] }));
  assert(
    'V35: contradicted verdict without contradicted slot warns',
    verdictFindings.length === 1 &&
      verdictFindings[0]?.message ===
        'alignment align-2 (src-1) has verdict "contradicted"; flagged for human review (V35)',
    JSON.stringify(verdictFindings)
  );

  const both = alignmentWith({
    id: 'align-3',
    verdict: 'contradicted',
    slots: [{ slot: 'holder', verdict: 'contradicted' }]
  });
  assert(
    'V35: contradicted slots take precedence over the overall verdict branch',
    V35.run(baseContext({ alignments: [both] })).length === 1
  );

  const resolved = engine.resolve(engine.parse({}).records);
  const throughEngine = engine.validate(resolved, {
    only: ['V34', 'V35'],
    alignments: [
      alignmentWith({
        slots: [
          { slot: 'greeting', verdict: 'contradicted', span: { quote: 'hallo', startByte: 0, endByte: 5 } },
          { slot: 'missing', verdict: 'not-stated', flag: 'span-not-found' }
        ]
      })
    ],
    captures: new Map([[HASH, new TextEncoder().encode('hello world')]])
  });
  const rulesSeen = new Set(throughEngine.map((finding) => finding.rule));
  assert(
    'engine.validate passes alignments and captures through to V34 and V35',
    throughEngine.length === 3 && rulesSeen.has('V34') && rulesSeen.has('V35'),
    JSON.stringify(throughEngine)
  );
  assert(
    'engine.validate with only V34 leaves V35 findings out',
    engine
      .validate(resolved, {
        only: ['V34'],
        alignments: [alignmentWith({ slots: [{ slot: 'x', verdict: 'contradicted' }] })]
      })
      .every((finding) => finding.rule === 'V34')
  );
}

// ---------------------------------------------------------------------------------------------
// CLI slots
// ---------------------------------------------------------------------------------------------

{
  const jsonRun = runCli(['slots', 'examples/ruritania', 'position:pos-varn-minister-2022']);
  assert('CLI slots: JSON output exits 0', jsonRun.status === 0, `${jsonRun.status} ${jsonRun.stderr}`);
  let parsed: { record?: { kind?: string; id?: string }; slots?: Array<{ slot: string; sentence: string; value: string }> } = {};
  try {
    parsed = JSON.parse(jsonRun.stdout) as typeof parsed;
  } catch {
    parsed = {};
  }
  assert(
    'CLI slots: JSON names the record',
    parsed.record?.kind === 'position' && parsed.record?.id === 'pos-varn-minister-2022',
    jsonRun.stdout
  );
  assert(
    'CLI slots: JSON carries the record slots in order',
    Array.isArray(parsed.slots) &&
      parsed.slots.map((slot) => slot.slot).join(',') === 'holder,role,start,end' &&
      parsed.slots[0]?.sentence === 'Holder is elena-varn.' &&
      parsed.slots[0]?.value === 'elena-varn',
    JSON.stringify(parsed.slots)
  );

  const textRun = runCli(['slots', 'examples/ruritania', 'event:ev-cabinet-reshuffle-2024', '--format', 'text']);
  assert('CLI slots: text output exits 0', textRun.status === 0, `${textRun.status} ${textRun.stderr}`);
  assert(
    'CLI slots: text output is readable and carries slots',
    textRun.stdout.includes('event:ev-cabinet-reshuffle-2024') &&
      textRun.stdout.includes('Event title is Cabinet reshuffle at the Ministry of Infrastructure.') &&
      textRun.stdout.includes('Actors involved: elena-varn, marco-tell.'),
    textRun.stdout
  );

  const explicitJson = runCli(['slots', 'examples/ruritania', 'person:elena-varn', '--format', 'json']);
  assert('CLI slots: explicit --format json exits 0', explicitJson.status === 0, explicitJson.stderr);

  const malformedTargets = ['position', ':pos-varn-minister-2022', 'position:', 'position:a:b'];
  for (const target of malformedTargets) {
    const run = runCli(['slots', 'examples/ruritania', target]);
    assert(`CLI slots: malformed target "${target}" exits 2`, run.status === 2, `${run.status} ${run.stderr}`);
  }
  const badFormat = runCli(['slots', 'examples/ruritania', 'position:pos-varn-minister-2022', '--format', 'xml']);
  assert('CLI slots: unknown format exits 2', badFormat.status === 2, `${badFormat.status} ${badFormat.stderr}`);
  const unknownKind = runCli(['slots', 'examples/ruritania', 'nope:pos-varn-minister-2022']);
  assert('CLI slots: unknown kind exits 2', unknownKind.status === 2, `${unknownKind.status} ${unknownKind.stderr}`);
  const missingRecord = runCli(['slots', 'examples/ruritania', 'position:pos-does-not-exist']);
  assert('CLI slots: missing record exits 1', missingRecord.status === 1, `${missingRecord.status} ${missingRecord.stderr}`);
  const missingDeployment = runCli(['slots', 'examples/not-a-deployment', 'position:pos-varn-minister-2022']);
  assert('CLI slots: missing deployment exits 2', missingDeployment.status === 2, `${missingDeployment.status} ${missingDeployment.stderr}`);
}

console.log(`\n  ${passes} passed, ${failures} failed\n`);
if (failures) process.exit(1);
