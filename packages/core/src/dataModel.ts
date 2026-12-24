/**
 * What a record looks like as JSON: the classes, property names, counts and value types that the JSON-LD context
 * (dataContext.ts) and the JSON Schema (jsonSchema.ts) are both written from. It is the code model behind the generated
 * TypeScript classes, with the checks of the SHACL shapes beside each property, so all four agree.
 */
import { writtenAs } from './codegen.js';
import { codeModel } from './codemodel.js';
import type { OntologyGraph } from './graph.js';
import { NS } from './ns.js';
import { type DerivedShapes, deriveShapes, type PropShape } from './shacl.js';
import { classHierarchy } from './validation.js';

export interface DataProperty {
  /** The name of the TypeScript accessor. */
  name: string;
  path: string;
  /** More than one value is allowed, so it is a list even when it holds one. */
  many: boolean;
  min: number;
  max?: number;
  /** link: another record. code: one of a set of addresses. literal: text, a number and so on. any: nothing says which. */
  kind: 'link' | 'code' | 'literal' | 'any';
  /** The datatype its values are written as. */
  datatype?: string;
  /** No value has all the datatypes that the rules ask for. */
  impossible?: true;
  /** What the shapes check, from this class and those it is a kind of. */
  checks: PropShape[];
}

export interface DataClass {
  name: string;
  iri: string;
  properties: DataProperty[];
}

export interface DataModel {
  derived: DerivedShapes;
  classes: DataClass[];
  byIri: Map<string, DataClass>;
  /** Every class that is a kind of this one, itself left out, as the data check reads the hierarchy. */
  kindsOf: (iri: string) => string[];
  /** Whether class `a` is `b` or a kind of it. */
  isKind: (a: string, b: string) => boolean;
  notes: string[];
}

export function dataModel(graph: OntologyGraph): DataModel {
  const derived = deriveShapes(graph);
  const model = codeModel(derived, derived.propertyInfo);
  const up = new Map<string, string[]>();
  const down = new Map<string, string[]>();
  for (const q of classHierarchy(graph)) {
    const [sub, sup] = [q.subject.value, q.object.value];
    up.set(sub, [...(up.get(sub) ?? []), sup]);
    down.set(sup, [...(down.get(sup) ?? []), sub]);
  }
  const reach = (from: string, edges: Map<string, string[]>): string[] => {
    const seen = new Set([from]);
    for (const todo = [from]; todo.length; ) for (const x of edges.get(todo.pop()!) ?? []) if (!seen.has(x)) seen.add(x), todo.push(x);
    seen.delete(from);
    return [...seen].sort();
  };
  const above = new Map<string, Set<string>>();
  const isKind = (a: string, b: string) => {
    if (a === b) return true;
    if (!above.has(a)) above.set(a, new Set(reach(a, up)));
    return above.get(a)!.has(b);
  };
  const shapeOf = new Map(derived.shapes.map((s) => [s.targetClass, s]));

  const classes = model.classes.map((c): DataClass => {
    const shapes = [c.targetClass, ...reach(c.targetClass, up)].flatMap((iri) => shapeOf.get(iri) ?? []);
    const checksOn = new Map<string, PropShape[]>();
    for (const s of shapes) for (const p of s.properties) checksOn.set(p.path, [...(checksOn.get(p.path) ?? []), p]);
    return {
      name: c.name,
      iri: c.targetClass,
      properties: [...c.effective.values()].map((p): DataProperty => {
        const checks = checksOn.get(p.path) ?? [];
        const musts = checks.filter((x) => !x.strength);
        const link = p.node || musts.some((x) => x.resource || x.cls) || derived.propertyInfo.get(p.path)?.objectProperty;
        const kind = p.iri ? 'code' : link ? 'link' : p.datatype && p.datatype !== NS.rdfs + 'Literal' ? 'literal' : 'any';
        let datatype = kind === 'literal' ? writtenAs(p.datatype!, derived.datatypeBases) : undefined;
        // Each check may take several datatypes. The value is written as one that they all take.
        const sets = musts.flatMap((x) => (x.datatype ? [[x.datatype]] : x.values?.datatypes.length ? [x.values.datatypes] : []));
        const shared = sets.length ? sets.reduce((a, b) => a.filter((d) => b.includes(d))) : undefined;
        // The code model keeps an inherited accessor as it was, so a class that only asks for more values isn't in it.
        const max = Math.min(...musts.map((x) => x.maxCount ?? Infinity));
        const impossible = kind === 'literal' && shared?.length === 0;
        if (datatype && shared?.length && !shared.includes(datatype)) datatype = shared[0];
        return {
          name: p.name, path: p.path, many: p.maxCount !== 1, min: Math.max(0, ...musts.map((x) => x.minCount ?? 0)), ...(max !== Infinity && { max }),
          kind, ...(datatype && { datatype }), ...(impossible && { impossible }), checks,
        };
      }),
    };
  });
  return { derived, classes, byIri: new Map(classes.map((c) => [c.iri, c])), kindsOf: (iri) => reach(iri, down), isKind, notes: model.notes };
}
