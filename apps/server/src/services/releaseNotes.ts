import type { ChangeOp, Restriction } from '@concord/core/types';

/** How many names one sentence lists before it says how many more there are. */
const NAMES = 12;

/** Markdown would read these as formatting, and a name is only a name. */
const plain = (text: string) => text.replace(/\s+/g, ' ').trim().replace(/[\\`*[\]<>]/g, '\\$&');

function names(all: string[]): string {
  const xs = [...new Set(all)].map(plain);
  const shown = xs.length > NAMES + 1 ? [...xs.slice(0, NAMES), `${xs.length - NAMES} more`] : xs;
  return shown.length < 2 ? shown.join('') : `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}`;
}

/** What an edit adds or changes: edits with the same sentence and noun are told together. */
type Line = { verb: string; one: string; many: string; name: string } | string;

const FIELD: Record<string, string> = { label: 'name', definition: 'definition', comment: 'comment', altLabels: 'other names', examples: 'examples', editorialNote: 'editorial note', notation: 'code', source: 'sources', mappings: 'mappings' };

function lineFor(op: ChangeOp, name: (iri: string) => string): Line {
  const added = (one: string, many: string, label: string): Line => ({ verb: 'Adds', one, many, name: label });
  const rule = (classIri: string, r: Restriction, verb: string): Line => ({ verb, one: `the rule of ${plain(name(classIri))} for`, many: `the rules of ${plain(name(classIri))} for`, name: name(r.property) });
  switch (op.op) {
    case 'addClass': return added('the class', 'the classes', op.label || op.localName);
    case 'addObjectProperty':
    case 'addDatatypeProperty': return added('the property', 'the properties', op.label || op.localName);
    case 'addDatatype': return added('the datatype', 'the datatypes', op.label || op.localName);
    case 'addIndividual': return added('the individual', 'the individuals', op.label || op.localName);
    case 'addConceptScheme': return added('the code list', 'the code lists', op.label || op.localName);
    case 'addConcept':
    case 'reuseConcept': return added(`to the code list ${plain(name(op.scheme))} the code`, `to the code list ${plain(name(op.scheme))} the codes`, op.label);
    case 'addConceptToScheme': return added(`to the code list ${plain(name(op.scheme))} the code`, `to the code list ${plain(name(op.scheme))} the codes`, name(op.iri));
    case 'removeConceptFromScheme': return { verb: 'Takes', one: `out of the code list ${plain(name(op.scheme))} the code`, many: `out of the code list ${plain(name(op.scheme))} the codes`, name: name(op.iri) };
    case 'moveConcept': return { verb: 'Moves', one: 'the code', many: 'the codes', name: name(op.iri) };
    case 'reuseTerm': return { verb: 'Reuses', one: 'from another vocabulary', many: 'from other vocabularies', name: op.label };
    case 'updateAnnotations':
    case 'updateConcept': {
      const fields = Object.keys(op.set).map((f) => FIELD[f] ?? f);
      const what = fields.length < 2 ? (fields[0] ?? 'text') : `${fields.slice(0, -1).join(', ')} and ${fields[fields.length - 1]}`;
      return { verb: 'Edits', one: `the ${what} of`, many: `the ${what} of`, name: name(op.iri) };
    }
    case 'setSuperClasses': return op.superClasses.length ? `Makes ${plain(name(op.iri))} a kind of ${names(op.superClasses.map(name))}.` : `Makes ${plain(name(op.iri))} a class of its own, no longer a kind of another.`;
    case 'setDomainRange': return { verb: 'Changes', one: 'what can have, or be a value of, the property', many: 'what can have, or be a value of, the properties', name: name(op.iri) };
    case 'setCodeList': return op.scheme ? `Takes the values of ${plain(name(op.property))} from the code list ${plain(name(op.scheme))}${op.onClass ? `, on ${plain(name(op.onClass))}` : ''}.` : `No longer takes the values of ${plain(name(op.property))} from a code list${op.onClass ? `, on ${plain(name(op.onClass))}` : ''}.`;
    case 'setDatatype': return { verb: 'Changes', one: 'the values allowed by the datatype', many: 'the values allowed by the datatypes', name: name(op.iri) };
    case 'setCharacteristics': return { verb: 'Changes', one: 'how the property works:', many: 'how the properties work:', name: name(op.iri) };
    case 'addRestriction': return rule(op.classIri, op.restriction, 'Adds');
    case 'removeRestriction': return rule(op.classIri, op.restriction, 'Removes');
    case 'updateRestriction': return rule(op.classIri, op.restriction, 'Rewords');
    case 'addDisjointness': return `Says that nothing can be more than one of ${names(op.classes.map(name))}.`;
    case 'removeDisjointness': return `No longer says that nothing can be more than one of ${names(op.classes.map(name))}.`;
    case 'deprecateTerm':
    case 'deprecateConcept': return `Deprecates ${plain(name(op.iri))}${op.replacedBy ? `: use ${plain(name(op.replacedBy))} instead` : ''}.`;
    case 'removeTerm': return { verb: 'Removes', one: '', many: '', name: name(op.iri) };
    case 'renameTerm': return `Renames ${plain(name(op.iri))} to ${plain(op.newLocalName)}. The old name still works, but is deprecated.`;
    case 'setMetadata': return 'Edits the details of the ontology.';
    case 'setProfile': return op.profile ? 'Makes the ontology a profile.' : 'Stops the ontology being a profile.';
    case 'addImport': return `Builds on ${op.iri}.`;
    default: return `Makes another change (${(op as { op: string }).op}).`;
  }
}

/** The last part of an address, for a term that these edits only refer to. */
const localName = (iri: string) => iri.replace(/^<|>$/g, '').replace(/[/#]$/, '').split(/[/#:]/).pop() || iri;

/**
 * What a change does, for people who read the release notes: one sentence for each kind of edit, with every term it
 * is about. `known` holds the names of terms that other changes in the release add.
 */
export function plainEdits(ops: ChangeOp[], known: ReadonlyMap<string, string> = new Map()): string[] {
  const own = new Map([...known, ...addedNames(ops)]);
  const name = (iri: string) => own.get(localName(iri)) ?? localName(iri);
  const groups = new Map<string, { verb: string; one: string; many: string; names: string[] } | string>();
  for (const op of ops) {
    const line = lineFor(op, name);
    if (typeof line === 'string') groups.set(line, line);
    else {
      const key = `${line.verb} ${line.many}`;
      const group = groups.get(key);
      if (group && typeof group !== 'string') group.names.push(line.name);
      else groups.set(key, { ...line, names: [line.name] });
    }
  }
  return [...groups.values()].map((g) => {
    if (typeof g === 'string') return g;
    const several = new Set(g.names).size > 1;
    return `${[g.verb, several ? g.many : g.one, names(g.names)].filter(Boolean).join(' ')}.`;
  });
}

/** The names people read (labels) of the terms these edits add, by the last part of their address. */
export function addedNames(ops: ChangeOp[]): Map<string, string> {
  return new Map(ops.flatMap((op) => ('localName' in op && op.label ? [[op.localName, op.label] as const] : [])));
}
