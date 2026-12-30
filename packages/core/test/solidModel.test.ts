import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OntologyGraph, toShacl } from '../src/index.js';
import { fixtureText } from './helpers.js';

// The build runs on a developer's machine. No route can start a package's generator.
describe('the Solid SDK model build', () => {
  let dir: string;
  const release = fixtureText('volunteering.ttl');
  const run = (...args: string[]) => spawnSync(process.execPath, [
    '--import', 'tsx', 'src/solidModel.ts', '--package', dir, ...args,
  ], { cwd: new URL('..', import.meta.url), encoding: 'utf8' });
  const received = () => JSON.parse(readFileSync(join(dir, 'received.json'), 'utf8'));

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'solid model '));
    mkdirSync(join(dir, 'codegen/concord'), { recursive: true });
    writeFileSync(join(dir, 'codegen/concord/ontology.ttl'), release);
    writeFileSync(join(dir, 'codegen/concord/ontology.shacl.ttl'), 'edited');
    // Stand in for a workspace link to the consumer's tool. Only the SDK knows its field bindings.
    mkdirSync(join(dir, 'node_modules/@jeswr'), { recursive: true });
    mkdirSync(join(dir, 'tool/src'), { recursive: true });
    symlinkSync(join(dir, 'tool'), join(dir, 'node_modules/@jeswr/concord-models'), 'junction');
    writeFileSync(join(dir, 'tool/src/cli.ts'), `
      import { readFileSync, writeFileSync } from 'node:fs';
      const [command, flag, base, ...args] = process.argv.slice(2);
      const ontology = readFileSync(base + '.ttl', 'utf8');
      const shapes = readFileSync(base + '.shacl.ttl', 'utf8');
      writeFileSync('received.json', JSON.stringify({ command, flag, base, args, ontology, shapes }));
      if (args.includes('--check')) process.exit(1);
    `);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('derives fresh SHACL and passes the original bytes and output directory to the SDK', async () => {
    const out = join(dir, 'build output');
    const result = run('--out', out);
    expect(result.status, result.stderr).toBe(0);
    expect(received()).toMatchObject({
      command: 'federation-codegen', flag: '--release', args: ['--out', out],
      ontology: release, shapes: await toShacl(await OntologyGraph.fromTurtle(release)),
    });
    expect(existsSync(received().base + '.ttl')).toBe(false);
    expect(readFileSync(join(dir, 'codegen/concord/ontology.shacl.ttl'), 'utf8')).toBe('edited');
  });

  it('checks an external release and propagates a failed comparison without writing a model', () => {
    const ontology = join(dir, 'latest.ttl');
    writeFileSync(ontology, release + '\n');
    expect(run('--ontology', ontology, '--check').status).toBe(1);
    expect(received()).toMatchObject({ args: ['--check'], ontology: release + '\n' });
    expect(existsSync(received().base + '.shacl.ttl')).toBe(false);
    expect(existsSync(join(dir, 'src/generated'))).toBe(false);
  });
});
