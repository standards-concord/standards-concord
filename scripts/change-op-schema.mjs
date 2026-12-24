#!/usr/bin/env node
// Writes the JSON Schema of Concord's change operations (what a change request's edits are made of) from the one
// place they are defined, the ChangeOp type in packages/core/src/types.ts. The MCP tools check agents' operations
// against it and show it to them (apps/server/src/services/changeOpSchema.ts).
//
//   node scripts/change-op-schema.mjs           write apps/server/src/generated/changeOps.schema.json
//   node scripts/change-op-schema.mjs --check   fail if that file is out of date (a server test runs this)
//
// Run it after changing ChangeOp: a new operation, or a new field, needs nothing else here.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Node, Project } from 'ts-morph';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = 'packages/core/src/types.ts';
const target = path.join(root, 'apps/server/src/generated/changeOps.schema.json');

const project = new Project({ compilerOptions: { strict: true, skipLibCheck: true }, skipAddingFilesFromTsConfig: true });
const file = project.addSourceFileAtPath(path.join(root, source));

const tidy = (comment) =>
  comment
    .replace(/^\/\*\*|\*\/$/g, '')
    .split('\n')
    .map((l) => l.replace(/^\s*\*?\s?/, '').trim())
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^Addition: /, '');

/** The members of a union written out in the source, following aliases of unions, each with the comment above it. */
function members(node, comment) {
  if (Node.isParenthesizedTypeNode(node)) return members(node.getTypeNode(), comment);
  if (Node.isTypeReference(node)) {
    const alias = file.getTypeAlias(node.getText());
    if (alias && Node.isUnionTypeNode(alias.getTypeNode())) return members(alias.getTypeNode());
  }
  if (!Node.isUnionTypeNode(node)) return [{ node, comment }];
  const text = file.getFullText();
  let from = node.getPos();
  return node.getTypeNodes().flatMap((n) => {
    const above = text.slice(from, n.getStart()).match(/\/\*\*[\s\S]*?\*\//g)?.at(-1);
    from = n.getEnd();
    return members(n, above && tidy(above));
  });
}

const typeText = (declaration) => declaration?.getTypeNode?.()?.getText() ?? '';

function schemaOf(type, at, declaration) {
  const t = type.getNonNullableType();
  const nullable = type.isNullable() && (type.isNull() || type.getUnionTypes().some((u) => u.isNull()));
  if (nullable && !type.isNull()) return { anyOf: [schemaOf(t, at, declaration), { type: 'null' }] };
  if (type.isNull()) return { type: 'null' };
  // Every address may be written as a prefixed name: the engine expands it (changes.ts, applyOne).
  if (t.isString()) return /^(IRI|IRI\[\]|Record<IRI, IRI\[\]>)( \| null)?$/.test(typeText(declaration)) ? { type: 'string', format: 'iri-or-curie' } : { type: 'string' };
  if (t.isNumber()) return { type: 'number' };
  if (t.isBoolean()) return { type: 'boolean' };
  if (t.isLiteral()) return { const: t.getLiteralValue() ?? t.getText() === 'true' };
  if (t.isUnion() && t.getUnionTypes().every((u) => u.isStringLiteral())) return { type: 'string', enum: t.getUnionTypes().map((u) => u.getLiteralValue()) };
  if (t.isUnion()) return { anyOf: t.getUnionTypes().map((u) => schemaOf(u, at, declaration)) };
  if (t.isArray()) return { type: 'array', items: schemaOf(t.getArrayElementTypeOrThrow(), at, declaration) };
  const values = t.getStringIndexType();
  if (values) return { type: 'object', additionalProperties: schemaOf(values, at, declaration) };
  if (t.isObject() || t.isIntersection()) return objectOf(t, at);
  throw new Error(`No JSON Schema for the type ${t.getText()} (scripts/change-op-schema.mjs)`);
}

function objectOf(type, at) {
  const properties = {};
  const required = [];
  for (const p of type.getProperties()) {
    const declaration = p.getDeclarations()[0];
    const docs = declaration && Node.isJSDocable(declaration) ? declaration.getJsDocs().map((d) => tidy(d.getText())).filter(Boolean).join(' ') : '';
    const schema = schemaOf(p.getTypeAtLocation(at), at, declaration);
    properties[p.getName()] = docs ? { ...schema, description: docs } : schema;
    if (!p.isOptional()) required.push(p.getName());
  }
  return { type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false };
}

const operations = {};
for (const { node, comment } of members(file.getTypeAliasOrThrow('ChangeOp').getTypeNodeOrThrow())) {
  const schema = objectOf(node.getType(), node);
  const name = schema.properties.op?.const;
  if (typeof name !== 'string') throw new Error(`A ChangeOp without a literal op: ${node.getText()}`);
  if (operations[name]) throw new Error(`Two ChangeOps called ${name}`);
  operations[name] = comment ? { description: comment, ...schema } : schema;
}

const out = `${JSON.stringify({ $comment: `Generated from ChangeOp in ${source} by scripts/change-op-schema.mjs. Do not edit.`, operations }, null, 1)}\n`;
if (process.argv.includes('--check')) {
  if (!fs.existsSync(target) || fs.readFileSync(target, 'utf8') !== out) {
    console.error(`${path.relative(root, target)} is out of date with ChangeOp in ${source}. Run: node scripts/change-op-schema.mjs`);
    process.exit(1);
  }
} else {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, out);
  console.log(`${path.relative(root, target)}: ${Object.keys(operations).length} operations`);
}
