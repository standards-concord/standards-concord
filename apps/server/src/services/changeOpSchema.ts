import { readFileSync } from 'node:fs';
import type { ChangeOp } from '@concord/core/types';
import * as z from 'zod';

/**
 * The shape of every change operation, generated from the ChangeOp type (scripts/change-op-schema.mjs), so agents can
 * be shown it and what they send can be checked against it. What an operation does to the ontology it is applied to
 * (whether a term exists, whether a name is free) is still decided by applyChangeOps alone.
 */
interface OpSchema {
  description?: string;
  properties: Record<string, unknown>;
  required?: string[];
}
const { operations } = JSON.parse(readFileSync(new URL('../generated/changeOps.schema.json', import.meta.url), 'utf8')) as { operations: Record<string, OpSchema> };

export const CHANGE_OPERATIONS: Readonly<Record<string, OpSchema>> = operations;

const validators = new Map<string, z.ZodType>();
function validatorFor(name: string) {
  let v = validators.get(name);
  if (!v) validators.set(name, (v = z.fromJSONSchema(operations[name] as Parameters<typeof z.fromJSONSchema>[0])));
  return v;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** What identifies an operation to whoever sent it: `addClass Shift`. */
export function nameOp(op: unknown): string {
  if (!isObject(op) || typeof op.op !== 'string') return 'no op';
  const on = [op.localName, op.iri, op.classIri, op.property].find((x) => typeof x === 'string') as string | undefined;
  return `${op.op}${on ? ` ${on}` : ''}`.slice(0, 200);
}

/** What is wrong with the shape of one operation, or nothing. */
export function shapeProblems(op: unknown): string[] {
  if (!isObject(op)) return ['it must be an object with an "op"'];
  if (typeof op.op !== 'string') return ['it has no "op", the name of the operation'];
  if (!Object.hasOwn(operations, op.op)) return [`there is no operation "${op.op.slice(0, 100)}". The operations are ${Object.keys(operations).join(', ')}`];
  const r = validatorFor(op.op).safeParse(op);
  if (r.success) return [];
  return r.error.issues.map((i) => {
    const at = i.path.join('.');
    if (i.code === 'unrecognized_keys') return `${at ? `${at} has` : 'it has'} no field ${i.keys.map((k) => `"${k}"`).join(', ')}`;
    // Every part of a union failed: say what each would have taken.
    const why = i.code === 'invalid_union' ? [...new Set(i.errors.flat().map((e) => e.message.replace('Invalid input: ', '')))].join(', or ') : i.message.replace('Invalid input: ', '');
    return `${at || 'it'}: ${why}`;
  });
}

/** The operations as the engine takes them, once `shapeProblems` found nothing wrong with any. */
export const asOps = (ops: readonly unknown[]) => ops as ChangeOp[];
