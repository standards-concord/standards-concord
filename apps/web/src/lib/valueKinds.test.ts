import { describe, expect, it } from 'vitest';
import type { ClassView, OntologyView, Restriction } from '@concord/core/types';
import { slotTargets } from '../components/ontology-viz/diagramScope';
import { rewriteOpIris } from './changeRequestEdits';
import { describeOp, restrictionText } from './ontology';
import { adviceText, buildModel } from './ontologyModel';
import { ANY_LINK, ANY_TEXT, choiceWords } from './valueKinds';

const NS = 'https://example.org/v#';
const XSD = 'http://www.w3.org/2001/XMLSchema#';
const label = (iri: string) => iri.replace(NS, '');
const at = NS + 'location';
const cls = (name: string, restrictions: Restriction[] = [], superClasses: string[] = []): ClassView =>
  ({ iri: NS + name, kind: 'class', label: name, superClasses: superClasses.map((s) => NS + s), restrictions, equivalentClasses: [], disjointWith: [] }) as ClassView;
const view = (classes: ClassView[]) => ({
  prefixes: {}, classes, objectProperties: [], datatypeProperties: [], individuals: [], concepts: [], conceptSchemes: [],
  eitherProperties: [{ iri: at, kind: 'eitherProperty', label: 'location', domain: [NS + 'Visit'], range: [NS + 'Place', XSD + 'string'], superProperties: [], characteristics: [] }],
}) as unknown as OntologyView;
const slot = (name: string, classes: ClassView[]) => buildModel(view(classes)).allSlots(NS + name).flatMap((g) => g.slots)[0];

describe('a property that takes links or text', () => {
  it('names its kinds in words, links first', () => {
    expect(choiceWords([XSD + 'string', NS + 'Place'], label)).toBe('Place or String');
    expect(choiceWords([ANY_TEXT, XSD + 'date', ANY_LINK], label)).toBe('a link to anything, any text, number or date or Date');
    expect(restrictionText({ property: at, kind: 'only', anyOf: [XSD + 'string', NS + 'Place'] }, label)).toBe('location only Place or String');
    expect(adviceText({ property: at, kind: 'only', strength: 'should', anyOf: [XSD + 'string', NS + 'Place'] }, label)).toBe('Should: only Place or String');
  });

  it('shows one choice on its class, which a rule there or above narrows', () => {
    const place = cls('Place');
    expect(slot('Visit', [cls('Visit'), place])).toMatchObject({ range: [], rangeExpressions: ['Place or String'], conflict: undefined });
    expect(slot('Visit', [cls('Visit', [{ property: at, kind: 'only', filler: NS + 'Place' }]), place])).toMatchObject({ range: [NS + 'Place'], rangeExpressions: [], closed: true });
    expect(slot('Trip', [cls('Trip', [], ['Visit']), cls('Visit', [{ property: at, kind: 'only', anyOf: [XSD + 'string', XSD + 'date'] }]), place])).toMatchObject({ range: [], rangeExpressions: ['String or Date'] });
    expect(slot('Visit', [cls('Visit', [{ property: at, kind: 'only', filler: ANY_LINK }]), place])).toMatchObject({ rangeExpressions: ['a link to anything'], closed: true });
  });

  it('is drawn as a link to its class that need not be there, as the value may be text', () => {
    const model = buildModel(view([cls('Visit', [{ property: at, kind: 'min', cardinality: 1 }]), cls('Place')]));
    expect(slotTargets(model, model.ownSlots(NS + 'Visit')[0])).toEqual([{ target: NS + 'Place', card: '0..*' }]);
    expect(model.incoming(NS + 'Place')).toMatchObject([{ from: NS + 'Visit', card: '0..*' }]);
  });

  it('counts links apart from text: at most one link says nothing about how much text there is', () => {
    expect(slot('Visit', [cls('Visit', [{ property: at, kind: 'max', cardinality: 1, filler: ANY_LINK }]), cls('Place')])).toMatchObject({ max: '*' });
    expect(slot('Visit', [cls('Visit', [{ property: at, kind: 'max', cardinality: 1 }]), cls('Place')])).toMatchObject({ max: 1 });
  });

  it('is described in a change, and a renamed class is followed in its kinds', () => {
    expect(describeOp({ op: 'setPropertyKind', iri: at, kind: 'eitherProperty', range: [NS + 'Place', XSD + 'string'] }, label)).toMatchObject({ verb: 'Change the kind of', title: 'location', lines: ['Its values can now be links or text', 'Its values: Place or String'] });
    expect(describeOp({ op: 'reuseTerm', iri: 'https://schema.org/location', kind: 'eitherProperty', label: 'location' }, label).verb).toBe('Reuse property that takes links or text');
    const to = (op: Parameters<typeof rewriteOpIris>[0]) => rewriteOpIris(op, NS + 'Place', NS + 'Site');
    expect(to({ op: 'addEitherProperty', localName: 'x', label: 'x', definition: 'x', range: [NS + 'Place', XSD + 'string'] })).toMatchObject({ range: [NS + 'Site', XSD + 'string'] });
    expect(to({ op: 'setPropertyKind', iri: at, kind: 'eitherProperty', range: [NS + 'Place', XSD + 'string'] })).toMatchObject({ range: [NS + 'Site', XSD + 'string'] });
    expect(to({ op: 'addRestriction', classIri: NS + 'Visit', restriction: { property: at, kind: 'only', anyOf: [NS + 'Place', XSD + 'string'] } })).toMatchObject({ restriction: { anyOf: [NS + 'Site', XSD + 'string'] } });
  });
});
