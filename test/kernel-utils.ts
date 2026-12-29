/**
 * test/kernel-utils.ts: the pure kernel utilities ported from deeptunisia.
 *
 * Covers the double-encoding detector, independent-origin counting, the
 * source-exception schema, and rule V33 with its verifiedGrounded predicate.
 * Each block carries the fixture that proves the behaviour, in the style of
 * test/rules.ts.
 */

import { BASIS_STRENGTH, meetsBasis, type BasisValue } from '../src/kernel/basis.ts';
import { NO_EXCEPTIONS, SourceExceptionSchema, type ConvertedExceptions } from '../src/kernel/exceptions.ts';
import { hasDoubleEncoding } from '../src/kernel/encoding.ts';
import {
  ORIGIN_CLASS,
  ORIGIN_RULES,
  countOrigins,
  normalisePublisher,
  originHost,
  originOf,
  restsOn,
  type OriginRule
} from '../src/kernel/origins.ts';
import { KERNEL_RULES, V12, V33, verifiedGrounded, type RuleContext } from '../src/kernel/rules.ts';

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

// ---------------------------------------------------------------------------------------------
// hasDoubleEncoding
// ---------------------------------------------------------------------------------------------

{
  assert('encoding: clean English passes', hasDoubleEncoding('The quick brown fox jumps over the lazy dog.').found === false);
  assert(
    'encoding: clean French passes',
    hasDoubleEncoding('Créé à Âme, âgé de dix ans, il a résumé la situation.').found === false
  );
  assert(
    'encoding: clean Arabic passes',
    hasDoubleEncoding('تونس مدينة قديمة على البحر المتوسط، أسسها الفينيقيون.').found === false
  );
  assert(
    'encoding: single accented characters pass',
    hasDoubleEncoding('déjà vu, piñata, façade, naïve').found === false
  );

  // UTF-8 bytes for "é" (0xC3 0xA9) read as cp1252 are Ã© (U+00C3 U+00A9).
  const mojibake = hasDoubleEncoding('Le caf\u00c3\u00a9 est ferm\u00c3\u00a9.');
  assert('encoding: double-encoded mojibake is found', mojibake.found === true, JSON.stringify(mojibake));
  assert(
    'encoding: mojibake detail names the run and its decoding',
    typeof mojibake.detail === 'string' && mojibake.detail.includes('é'),
    mojibake.detail
  );

  const escaped = hasDoubleEncoding('caf\u00c3\u00a9 au lait');
  assert('encoding: escaped mojibake run is found', escaped.found === true && typeof escaped.detail === 'string');

  const repeated = hasDoubleEncoding('r\u00c3\u00a9sum\u00c3\u00a9');
  assert('encoding: repeated mojibake is found once with detail', repeated.found === true, JSON.stringify(repeated));
}

// ---------------------------------------------------------------------------------------------
// normalisePublisher and originHost
// ---------------------------------------------------------------------------------------------

{
  assert(
    'normalisePublisher: case, punctuation and spacing collapse',
    normalisePublisher('Tunis Afrique Presse (TAP)') === normalisePublisher('tunis-afrique   presse tap')
  );
  assert('normalisePublisher: accents are stripped', normalisePublisher('Wikipédia') === 'wikipedia');
  assert('normalisePublisher: ampersand expands', normalisePublisher('Research & Policy!') === 'research and policy');
  assert(
    'normalisePublisher: accented and plain spellings agree',
    normalisePublisher('Agence Françaíse') === normalisePublisher('agence francaise')
  );

  assert('originHost: undefined and empty are empty', originHost(undefined) === '' && originHost('') === '');
  assert('originHost: www is stripped and host lowercased', originHost('https://WWW.Example.COM/Path') === 'example.com');
  assert('originHost: scheme and path are ignored', originHost('http://News.Example.org/a/b?x=1') === 'news.example.org');
  assert('originHost: web.archive.org is ignored', originHost('https://web.archive.org/web/2024/https://example.com/') === '');
  assert('originHost: archive.org is ignored', originHost('https://archive.org/details/item') === '');
  assert('originHost: archive.ph is ignored', originHost('https://archive.ph/newest/https://example.com/') === '');
  assert('originHost: perma.cc is ignored', originHost('https://perma.cc/ABC123') === '');
  assert('originHost: an invalid URL is empty', originHost('not a url') === '');
}

// ---------------------------------------------------------------------------------------------
// countOrigins
// ---------------------------------------------------------------------------------------------

{
  const wireChain = [
    {
      lineage: [
        { publisher: 'Wire News Service', url: 'https://wire.example/story' },
        { publisher: 'Daily One', url: 'https://daily-one.example/reprint' },
        { publisher: 'Daily Two', url: 'https://daily-two.example/reprint' }
      ]
    },
    {
      lineage: [
        { publisher: 'wire news service', url: 'https://wire.example/other' },
        { publisher: 'Daily Three', url: 'https://daily-three.example/reprint' }
      ]
    },
    {
      lineage: [
        { publisher: 'Wire News Service', url: 'https://WWW.Wire.Example/third' },
        { publisher: 'Daily Four' }
      ]
    }
  ];
  assert('countOrigins: a wire republishing chain collapses to one origin', countOrigins(wireChain) === 1);

  assert(
    'countOrigins: distinct first steps count separately',
    countOrigins([
      { lineage: [{ publisher: 'Alpha News', url: 'https://alpha.example/1' }] },
      { lineage: [{ publisher: 'Beta News', url: 'https://beta.example/1' }] }
    ]) === 2
  );
  assert(
    'countOrigins: later lineage steps never add origins',
    countOrigins([
      {
        lineage: [
          { publisher: 'Alpha News' },
          { publisher: 'Beta News' },
          { publisher: 'Gamma News' }
        ]
      }
    ]) === 1
  );
  assert(
    'countOrigins: renamed outlet on the same host counts once',
    countOrigins([
      { lineage: [{ publisher: 'Old Name', url: 'https://shared.example/a' }] },
      { lineage: [{ publisher: 'New Name', url: 'https://shared.example/b' }] }
    ]) === 1
  );
  assert(
    'countOrigins: differently accented spellings of one outlet count once',
    countOrigins([
      { lineage: [{ publisher: 'Agence Françaíse' }] },
      { lineage: [{ publisher: 'agence francaise' }] }
    ]) === 1
  );

  // A shares its host with B, and B shares its publisher with C: the merge is
  // transitive, so all three are one origin.
  assert(
    'countOrigins: merges are transitive across publisher and host keys',
    countOrigins([
      { lineage: [{ publisher: 'Alpha News', url: 'https://alpha.example/1' }] },
      { lineage: [{ publisher: 'Beta News', url: 'https://alpha.example/2' }] },
      { lineage: [{ publisher: 'Beta News', url: 'https://beta.example/1' }] }
    ]) === 1
  );

  assert(
    'countOrigins: archive hosts do not merge distinct publishers',
    countOrigins([
      { lineage: [{ publisher: 'Alpha News', url: 'https://web.archive.org/web/2024/https://alpha.example/' }] },
      { lineage: [{ publisher: 'Beta News', url: 'https://web.archive.org/web/2024/https://beta.example/' }] }
    ]) === 2
  );

  assert('countOrigins: undefined evidence is undefined', countOrigins(undefined) === undefined);
  assert('countOrigins: empty evidence is undefined', countOrigins([]) === undefined);
  assert('countOrigins: entries without lineage are undefined', countOrigins([{}]) === undefined);
  assert(
    'countOrigins: an empty publisher on an archive host is undefined',
    countOrigins([{ lineage: [{ publisher: '', url: 'https://archive.org/details/x' }] }]) === undefined
  );
  assert(
    'countOrigins: entries without lineage do not hide real origins',
    countOrigins([{}, { lineage: [{ publisher: 'Alpha News' }] }]) === 1
  );
}

// ---------------------------------------------------------------------------------------------
// originOf, ORIGIN_CLASS and restsOn
// ---------------------------------------------------------------------------------------------

{
  assert('ORIGIN_RULES: two default rules', ORIGIN_RULES.length === 2);
  assert('ORIGIN_CLASS: wikipedia is encyclopedia', ORIGIN_CLASS['wikipedia'] === 'encyclopedia');
  assert('ORIGIN_CLASS: wikidata is encyclopedia', ORIGIN_CLASS['wikidata'] === 'encyclopedia');

  assert(
    'originOf: Wikipedia spellings collapse to one encyclopedia origin',
    originOf('Wikipedia').origin === 'wikipedia' &&
      originOf('Wikipedia (FR)').origin === 'wikipedia' &&
      originOf('Wikipédia').origin === 'wikipedia' &&
      originOf('Wikipédia (français)').origin === 'wikipedia' &&
      originOf('French Wikipedia').origin === 'wikipedia'
  );
  assert(
    'originOf: the Arabic spelling collapses to wikipedia',
    originOf('ويكيبيديا (العربية)').origin === 'wikipedia' && originOf('ويكيبيديا (العربية)').class === 'encyclopedia'
  );
  assert('originOf: Wikidata is its own encyclopedia origin', originOf('Wikidata').origin === 'wikidata');
  assert('originOf: Wikidata class is encyclopedia', originOf('Wikidata').class === 'encyclopedia');
  assert(
    'originOf: an unmapped publisher is its own origin',
    originOf('Reuters').origin === 'Reuters' && originOf('Reuters').class === 'other'
  );
  assert(
    'originOf: unmapped identity is the literal string',
    originOf('Reuters').origin !== originOf('reuters').origin
  );

  assert('restsOn: no publishers is undefined', restsOn([]) === undefined);
  const wikiOnly = restsOn(['Wikipedia', 'Wikipédia (fr)', 'WIKIPEDIA']);
  assert(
    'restsOn: encyclopedia-only collapses to one origin',
    wikiOnly?.restsOnOrigins === 1 && wikiOnly?.encyclopediaOnly === true,
    JSON.stringify(wikiOnly)
  );
  const wikiAndData = restsOn(['Wikipedia', 'Wikidata']);
  assert(
    'restsOn: wikipedia plus wikidata is two encyclopedia origins',
    wikiAndData?.restsOnOrigins === 2 && wikiAndData?.encyclopediaOnly === true,
    JSON.stringify(wikiAndData)
  );
  const mixed = restsOn(['Wikipedia', 'Reuters']);
  assert(
    'restsOn: a reported source breaks encyclopedia-only',
    mixed?.restsOnOrigins === 2 && mixed?.encyclopediaOnly === false,
    JSON.stringify(mixed)
  );
  const reportedOnly = restsOn(['Reuters', 'Associated Press']);
  assert(
    'restsOn: reported-only is not encyclopedia-only',
    reportedOnly?.restsOnOrigins === 2 && reportedOnly?.encyclopediaOnly === false
  );
}

// ---------------------------------------------------------------------------------------------
// Custom origin rules
// ---------------------------------------------------------------------------------------------

{
  const custom: readonly OriginRule[] = [
    { pattern: /custompedia/i, origin: 'custompedia', class: 'encyclopedia' },
    { pattern: /wire/i, origin: 'wire-extra', class: 'other' }
  ];

  assert(
    'originOf custom: a custom encyclopedia rule applies',
    originOf('Custompedia', custom).origin === 'custompedia' && originOf('Custompedia', custom).class === 'encyclopedia'
  );
  assert(
    'originOf custom: custom rules replace the defaults',
    originOf('Wikipedia', custom).origin === 'Wikipedia' && originOf('Wikipedia', custom).class === 'other'
  );
  assert(
    'originOf custom: an empty rule list maps nothing',
    originOf('Wikipedia', []).origin === 'Wikipedia' && originOf('Wikipedia', []).class === 'other'
  );
  assert(
    'originOf custom: a custom other rule applies',
    originOf('Wire News', custom).origin === 'wire-extra' && originOf('Wire News', custom).class === 'other'
  );

  const customWiki = restsOn(['Custompedia', 'My Custompedia (EN)', 'custompedia'], custom);
  assert(
    'restsOn custom: custom encyclopedia-only detection works',
    customWiki?.restsOnOrigins === 1 && customWiki?.encyclopediaOnly === true,
    JSON.stringify(customWiki)
  );
  const customMixed = restsOn(['Custompedia', 'Wire News'], custom);
  assert(
    'restsOn custom: a custom other source breaks encyclopedia-only',
    customMixed?.restsOnOrigins === 2 && customMixed?.encyclopediaOnly === false,
    JSON.stringify(customMixed)
  );
  const defaultWikiUnderCustom = restsOn(['Wikipedia'], custom);
  assert(
    'restsOn custom: defaults do not leak into a custom run',
    defaultWikiUnderCustom?.encyclopediaOnly === false
  );
}

// ---------------------------------------------------------------------------------------------
// SourceExceptionSchema
// ---------------------------------------------------------------------------------------------

{
  const base = {
    kind: 'person',
    id: 'some-person',
    owner: 'maintainer',
    deadline: '2027-01-01',
    reason: 'the source archive is not yet public'
  };

  assert('SourceExceptionSchema: valid no-source accepted', SourceExceptionSchema.safeParse({ ...base, rule: 'no-source' }).success);
  assert(
    'SourceExceptionSchema: valid grade-a-primary accepted',
    SourceExceptionSchema.safeParse({ ...base, rule: 'grade-a-primary' }).success
  );
  assert(
    'SourceExceptionSchema: valid basis-override upgrade accepted',
    SourceExceptionSchema.safeParse({ ...base, rule: 'basis-override', implied: 'reported', authored: 'documented' }).success
  );
  assert(
    'SourceExceptionSchema: a second upgrade shape accepted',
    SourceExceptionSchema.safeParse({ ...base, rule: 'basis-override', implied: 'inferred', authored: 'documented' }).success
  );

  const parsed = SourceExceptionSchema.safeParse({ ...base, rule: 'no-source' });
  assert(
    'SourceExceptionSchema: parsed data keeps the fields',
    parsed.success && parsed.data.rule === 'no-source' && parsed.data.id === 'some-person'
  );

  assert(
    'SourceExceptionSchema: invalid calendar date rejected',
    !SourceExceptionSchema.safeParse({ ...base, rule: 'no-source', deadline: '2026-02-30' }).success
  );
  assert(
    'SourceExceptionSchema: impossible month rejected',
    !SourceExceptionSchema.safeParse({ ...base, rule: 'no-source', deadline: '2026-13-01' }).success
  );
  assert(
    'SourceExceptionSchema: malformed deadline rejected',
    !SourceExceptionSchema.safeParse({ ...base, rule: 'no-source', deadline: '01/01/2027' }).success
  );
  assert(
    'SourceExceptionSchema: non-upgrade basis-override rejected',
    !SourceExceptionSchema.safeParse({ ...base, rule: 'basis-override', implied: 'documented', authored: 'reported' }).success
  );
  assert(
    'SourceExceptionSchema: equal bases are not an upgrade',
    !SourceExceptionSchema.safeParse({ ...base, rule: 'basis-override', implied: 'reported', authored: 'reported' }).success
  );
  assert(
    'SourceExceptionSchema: basis-override without implied and authored rejected',
    !SourceExceptionSchema.safeParse({ ...base, rule: 'basis-override' }).success
  );
  assert(
    'SourceExceptionSchema: implied on no-source rejected',
    !SourceExceptionSchema.safeParse({ ...base, rule: 'no-source', implied: 'reported' }).success
  );
  assert(
    'SourceExceptionSchema: authored on no-source rejected',
    !SourceExceptionSchema.safeParse({ ...base, rule: 'no-source', authored: 'documented' }).success
  );
  assert(
    'SourceExceptionSchema: implied/authored on grade-a-primary rejected',
    !SourceExceptionSchema.safeParse({ ...base, rule: 'grade-a-primary', implied: 'reported', authored: 'documented' }).success
  );
  assert(
    'SourceExceptionSchema: unknown key rejected',
    !SourceExceptionSchema.safeParse({ ...base, rule: 'no-source', surprise: 'extra' }).success
  );
  assert(
    'SourceExceptionSchema: unknown rule rejected',
    !SourceExceptionSchema.safeParse({ ...base, rule: 'something-else' }).success
  );
  assert(
    'SourceExceptionSchema: non-slug id rejected',
    !SourceExceptionSchema.safeParse({ ...base, rule: 'no-source', id: 'Bad_ID' }).success
  );
  assert(
    'SourceExceptionSchema: blank owner rejected',
    !SourceExceptionSchema.safeParse({ ...base, rule: 'no-source', owner: 'x' }).success
  );
  assert(
    'SourceExceptionSchema: short reason rejected',
    !SourceExceptionSchema.safeParse({ ...base, rule: 'no-source', reason: 'too short' }).success
  );
}

// ---------------------------------------------------------------------------------------------
// verifiedGrounded and V33
// ---------------------------------------------------------------------------------------------

/** A context the way a runner builds it, with the two optional V33/V12 sets. */
function context(
  records: Record<string, unknown[]>,
  extra: Partial<RuleContext> = {},
  exceptions: ConvertedExceptions = NO_EXCEPTIONS
): RuleContext {
  return {
    records: records as RuleContext['records'],
    exceptions,
    claimKinds: new Set(['position']),
    registries: new Set<string>(),
    ...extra
  };
}

{
  assert('verifiedGrounded: no verification flag passes', verifiedGrounded({}) === true);
  assert('verifiedGrounded: unflagged passes', verifiedGrounded({ verification: 'unflagged' }) === true);
  assert('verifiedGrounded: disputed passes', verifiedGrounded({ verification: 'disputed' }) === true);
  assert('verifiedGrounded: verified without review fails', verifiedGrounded({ verification: 'verified' }) === false);
  assert(
    'verifiedGrounded: verified with a null review fails',
    verifiedGrounded({ verification: 'verified', review: null }) === false
  );
  assert(
    'verifiedGrounded: verified with an agent review fails',
    verifiedGrounded({ verification: 'verified', review: { actor: 'agent', method: 'source-check' } }) === false
  );
  assert(
    'verifiedGrounded: verified with a human non-source-check review fails',
    verifiedGrounded({ verification: 'verified', review: { actor: 'human', method: 'peer-review' } }) === false
  );
  assert(
    'verifiedGrounded: verified with a human source-check passes',
    verifiedGrounded({ verification: 'verified', review: { actor: 'human', method: 'source-check' } }) === true
  );

  assert(
    'V33: rule metadata is as declared',
    V33.id === 'V33' &&
      V33.title ===
        'A record marked verified carries a desk-stamped source-check review record (role label, not authenticated identity)' &&
      V33.layer === 'kernel' &&
      V33.severity === 'error' &&
      V33.needs === 'parsed'
  );
  assert('KERNEL_RULES: the kernel register carries the eight rules', KERNEL_RULES.map((r) => r.id).join(',') === 'V12,V25,V27,V33,V26,V34,V35,V36');

  assert(
    'V33: an unflagged record passes',
    V33.run(context({ position: [{ id: 'pos-unflagged', verification: 'unflagged' }] })).length === 0
  );
  assert(
    'V33: a record with no verification field passes',
    V33.run(context({ position: [{ id: 'pos-plain' }] })).length === 0
  );

  const bare = V33.run(context({ position: [{ id: 'pos-bare', verification: 'verified' }] }));
  assert('V33: verified without a review fails once', bare.length === 1, JSON.stringify(bare));
  assert('V33: the finding is an error naming the record', bare[0].rule === 'V33' && bare[0].severity === 'error' && bare[0].record?.kind === 'position' && bare[0].record?.id === 'pos-bare');
  assert(
    'V33: the finding message is exact',
    bare[0].message ===
      'verification "verified" needs a review with actor human and method source-check (V33); an agent pass or an unrecorded check cannot make a record verified',
    bare[0]?.message
  );

  const agent = V33.run(
    context({
      position: [{ id: 'pos-agent', verification: 'verified', review: { actor: 'agent', method: 'source-check' } }]
    })
  );
  assert('V33: verified with an agent source-check review fails', agent.length === 1 && agent[0].record?.id === 'pos-agent');

  const humanOther = V33.run(
    context({
      position: [{ id: 'pos-human-other', verification: 'verified', review: { actor: 'human', method: 'copy-edit' } }]
    })
  );
  assert('V33: verified with a human non-source-check review fails', humanOther.length === 1);

  assert(
    'V33: verified with a human source-check review passes',
    V33.run(
      context({
        position: [{ id: 'pos-grounded', verification: 'verified', review: { actor: 'human', method: 'source-check' } }]
      })
    ).length === 0
  );

  assert(
    'V33: verifiedExceptions skips an excepted id',
    V33.run(
      context(
        { position: [{ id: 'pos-excepted', verification: 'verified' }] },
        { verifiedExceptions: new Set(['pos-excepted']) }
      )
    ).length === 0
  );
  assert(
    'V33: verifiedExceptions does not skip other records',
    V33.run(
      context(
        {
          position: [
            { id: 'pos-excepted', verification: 'verified' },
            { id: 'pos-other', verification: 'verified' }
          ]
        },
        { verifiedExceptions: new Set(['pos-excepted']) }
      )
    ).length === 1
  );
  assert(
    'V33: the source register is not checked',
    V33.run(context({ source: [{ id: 's-odd', verification: 'verified' }] })).length === 0
  );
  assert(
    'V33: the verification register is not checked',
    V33.run(context({ verification: [{ id: 'v-odd', verification: 'verified' }] })).length === 0
  );
  assert(
    'V33: the group-layer register is not checked',
    V33.run(context({ 'group-layer': [{ id: 'g-odd', verification: 'verified' }] })).length === 0
  );

  const mixed = V33.run(
    context({
      position: [
        { id: 'pos-good', verification: 'verified', review: { actor: 'human', method: 'source-check' } },
        { id: 'pos-bad', verification: 'verified', review: { actor: 'agent', method: 'source-check' } }
      ],
      event: [{ id: 'ev-bad', verification: 'verified' }]
    })
  );
  assert(
    'V33: every ungrounded verified record is found across kinds',
    mixed.length === 2 && mixed.some((f) => f.record?.id === 'pos-bad') && mixed.some((f) => f.record?.id === 'ev-bad'),
    JSON.stringify(mixed)
  );
}

// ---------------------------------------------------------------------------------------------
// V12 with a deployment-supplied required set
// ---------------------------------------------------------------------------------------------

{
  assert(
    'V12 custom: a kind outside the supplied set is not checked',
    V12.run(context({ position: [{ id: 'pos-uncited', sources: [] }] }, { sourceRequiredKinds: new Set(['event']) })).length === 0
  );
  assert(
    'V12 custom: a kind inside the supplied set is checked',
    V12.run(context({ widget: [{ id: 'wid-1', sources: [] }] }, { sourceRequiredKinds: new Set(['widget']) })).length === 1
  );
  assert(
    'V12 custom: a cited record in a supplied kind passes',
    V12.run(
      context({ widget: [{ id: 'wid-1', sources: ['s-1'] }] }, { sourceRequiredKinds: new Set(['widget']) })
    ).length === 0
  );

  const excepted: ConvertedExceptions = { ...NO_EXCEPTIONS, emptySources: new Set(['widget:wid-1']) };
  assert(
    'V12 custom: a live no-source exception silences a supplied-kind record',
    V12.run(context({ widget: [{ id: 'wid-1', sources: [] }] }, { sourceRequiredKinds: new Set(['widget']) }, excepted)).length === 0
  );
  assert(
    'V12 default: the default required set still applies without an override',
    V12.run(context({ position: [{ id: 'pos-uncited', sources: [] }] })).length === 1
  );
}

// ---------------------------------------------------------------------------------------------
// meetsBasis and BASIS_STRENGTH
// ---------------------------------------------------------------------------------------------

{
  const order: readonly BasisValue[] = ['documented', 'reported', 'inferred', 'unsubstantiated'];
  assert(
    'BASIS_STRENGTH strictly decreases from documented to unsubstantiated',
    BASIS_STRENGTH.documented > BASIS_STRENGTH.reported &&
      BASIS_STRENGTH.reported > BASIS_STRENGTH.inferred &&
      BASIS_STRENGTH.inferred > BASIS_STRENGTH.unsubstantiated
  );
  let pairsOk = true;
  for (let i = 0; i < order.length; i++) {
    for (let j = 0; j < order.length; j++) {
      if (meetsBasis(order[i], order[j]) !== (i <= j)) pairsOk = false;
    }
  }
  assert('meetsBasis matches the full 4x4 basis order matrix', pairsOk);
}

console.log(`\n  ${passes} passed, ${failures} failed\n`);
if (failures) process.exit(1);
