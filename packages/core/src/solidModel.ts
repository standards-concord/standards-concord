/**
 * Local build only. Run the trusted SDK checkout's generator with the release and
 * Concord's own SHACL. Field names and compatibility rules belong to the consumer.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { OntologyGraph, toShacl } from './index.js';

const { values } = parseArgs({
  options: {
    package: { type: 'string' },
    ontology: { type: 'string' },
    out: { type: 'string' },
    check: { type: 'boolean' },
  },
});
if (!values.package || !!values.out === !!values.check) {
  throw new Error('Use solid-model --package <SDK package> [--ontology <release.ttl>] (--out <dir> | --check)');
}
const dir = resolve(values.package);
const ontology = readFileSync(values.ontology ?? join(dir, 'codegen/concord/ontology.ttl'), 'utf8');
const shapes = await toShacl(await OntologyGraph.fromTurtle(ontology));
const temp = mkdtempSync(join(tmpdir(), 'concord-solid-'));
try {
  const base = join(temp, 'ontology');
  writeFileSync(base + '.ttl', ontology);
  writeFileSync(base + '.shacl.ttl', shapes);
  const build = spawnSync(process.execPath, [
    'node_modules/@jeswr/concord-models/src/cli.ts', 'federation-codegen', '--release', base,
    ...(values.out ? ['--out', resolve(values.out)] : ['--check']),
  ], { cwd: dir, stdio: 'inherit' });
  if (build.error) throw build.error;
  process.exitCode = build.status ?? 1;
} finally {
  rmSync(temp, { recursive: true, force: true });
}
