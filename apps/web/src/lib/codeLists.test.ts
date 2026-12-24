import { describe, expect, it } from 'vitest';
import { OntologyGraph, applyChangeOps, isValidLocalName } from '@concord/core';
import { codeListNamespace, derivedCodeName } from './codeLists';
import { describeOp, restrictionText } from './ontology';
import { buildModel } from './ontologyModel';

const iri = 'https://example.org/activity';
const view = () => OntologyGraph.empty({ iri, namespace: iri + '#', prefix: 'act', title: 'Activities' }).view();
describe('code list form names', () => {
  it('derives engine-valid names, and leaves invalid starts for the inline validation', () => {
    expect(derivedCodeName('Activity types', true)).toBe('ActivityTypes');
    expect(derivedCodeName('Gardening & planting')).toBe('gardening-planting');
    expect(derivedCodeName(' Café / art ')).toBe('cafe-art');
    expect(isValidLocalName(derivedCodeName('Activity types', true), 'class')).toBe(true);
    expect(isValidLocalName(derivedCodeName('Gardening & planting'), 'individual')).toBe(true);
    expect(isValidLocalName(derivedCodeName('12 types', true), 'class')).toBe(false);
  });
  it('uses the same namespace fallback order as the engine', () => {
    const v = view();
    expect(codeListNamespace(v)).toBe(iri + '#');
    v.metadata.preferredNamespace = 'https://codes.example/';
    expect(codeListNamespace(v)).toBe('https://codes.example/');
    delete v.metadata.preferredNamespace;
    v.prefixes = { act: iri + '/' };
    expect(codeListNamespace(v)).toBe(iri + '/');
    v.prefixes = {};
    expect(codeListNamespace(v)).toBe(iri + '#');
    v.metadata.iri = iri + '/';
    expect(codeListNamespace(v)).toBe(iri + '/');
  });
});

describe('rules that allow some codes', () => {
  it('are named by their codes in rules, change requests and the properties table', () => {
    const ns = iri + '#';
    const restriction = { property: ns + 'status', kind: 'only' as const, oneOf: [ns + 'paid', ns + 'sent'] };
    const v = applyChangeOps(OntologyGraph.empty({ iri, namespace: ns, prefix: 'act', title: 'Activities' }), [
      { op: 'addConceptScheme', localName: 'Statuses', label: 'statuses', definition: 'Statuses.' },
      ...['paid', 'sent', 'lost'].map((x) => ({ op: 'addConcept' as const, localName: x, label: `is ${x}`, definition: x, scheme: ns + 'Statuses' })),
      { op: 'addClass', localName: 'Invoice', label: 'invoice', definition: 'A bill.' },
      { op: 'addObjectProperty', localName: 'status', label: 'status', definition: 'Where it is.' },
      { op: 'addRestriction', classIri: ns + 'Invoice', restriction },
    ]).graph.view();
    const label = (x: string) => v.concepts.find((c) => c.iri === x)?.label ?? x.replace(ns, '');
    expect(restrictionText(restriction, label)).toBe('status only one of is paid, is sent');
    expect(describeOp({ op: 'addRestriction', classIri: ns + 'Invoice', restriction }, label).lines.join(' ')).toContain('one of is paid, is sent');
    const slot = buildModel(v).allSlots(ns + 'Invoice').flatMap((g) => g.slots).find((s) => s.property.iri === ns + 'status');
    expect(slot).toMatchObject({ closed: true, range: [], rangeExpressions: ['one of is paid, is sent'] });
  });
});

describe('code list change request previews', () => {
  const labels: Record<string, string> = { list: 'Activity types', parent: 'outdoor', code: 'gardening', property: 'has activity type', replacement: 'planting' };
  const label = (iri: string) => labels[iri] ?? iri;
  it('names the new code, notation, parent and list', () => {
    expect(describeOp({ op: 'addConcept', localName: 'gardening', label: 'gardening', definition: 'Growing plants.', notation: 'GARD', scheme: 'list', broader: 'parent' }, label)).toMatchObject({ verb: 'Add code', title: 'gardening', lines: ['In “Activity types”, under “outdoor”', 'Code: GARD', 'Growing plants.'] });
  });
  it('says which list a code goes into, moves within or leaves', () => {
    expect(describeOp({ op: 'addConceptToScheme', iri: 'code', scheme: 'list', broader: 'parent' }, label)).toMatchObject({ verb: 'Add code', title: 'gardening', lines: ['Also in “Activity types”, under “outdoor”'] });
    expect(describeOp({ op: 'removeConceptFromScheme', iri: 'code', scheme: 'list' }, label)).toMatchObject({ verb: 'Take out code', lines: ['No longer in “Activity types”; it stays in its other lists'] });
    expect(describeOp({ op: 'moveConcept', iri: 'code', broader: null, scheme: 'list' }, label).lines).toEqual(['Now at the top level in “Activity types”']);
  });
  it('explains moving, deprecating and using a list for a property', () => {
    expect(describeOp({ op: 'moveConcept', iri: 'code', broader: null }, label)).toMatchObject({ verb: 'Move code', title: 'gardening', lines: ['Now at the top level'] });
    expect(describeOp({ op: 'deprecateConcept', iri: 'code', reason: 'Too broad', replacedBy: 'replacement' }, label)).toMatchObject({ verb: 'Deprecate code', title: 'gardening', lines: ['Too broad', 'Replaced by planting'] });
    expect(describeOp({ op: 'setCodeList', property: 'property', scheme: 'list' }, label)).toMatchObject({ verb: 'Use code list', title: 'Activity types', lines: ['For the values of “has activity type”'] });
    expect(describeOp({ op: 'updateConcept', iri: 'code', set: { notation: 'NEW', altLabels: ['growing'] } }, label).lines).toEqual(['Code: NEW', 'Also known as: growing']);
  });
});
