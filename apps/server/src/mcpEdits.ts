import type { ChangeRequest, OntologyProject, User } from '@concord/shared';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as z from 'zod';
import { onOntologyClock } from './clock.js';
import { contentVersion, proposeExactChange, reviseExactChange, type DryRun } from './services/agentEdits.js';
import { CHANGE_OPERATIONS } from './services/changeOpSchema.js';
import { MAX_EDITS } from './services/changeRequests.js';

/**
 * MCP tools for agents that know exactly which edits they want: the operations a change request is made of, sent as
 * they are, with no model in between. The loop for a large model:
 *
 *   1. get_change_operations for the fields of each operation
 *   2. propose_exact_change with dryRun, then with submit: false, to keep a draft
 *   3. revise_change to add more, as often as needed, then submit: true
 */

type Text = { content: { type: 'text'; text: string }[]; isError?: boolean };
const json = (v: unknown): Text => ({ content: [{ type: 'text', text: JSON.stringify(v, null, 2) }] });
const fail = (t: string): Text => ({ content: [{ type: 'text', text: t }], isError: true });
const WRITES = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;

export const OPERATIONS_RESOURCE = 'concord://change-operations';

export const EXACT_CHANGE_INSTRUCTIONS =
  'To change an ontology, propose_change drafts edits from a description in words; if you know the exact edits, or are entering a data model, use get_change_operations and propose_exact_change instead (then revise_change to add to it). Either way a change request is opened and people decide on it. ';

const REFERENCES = 'Refer to terms by prefixed name (vol:Volunteer) or full address; a new term takes the ontology\'s own namespace, and a later operation may refer to a term an earlier one adds.';

export function registerEditTools(
  server: McpServer,
  user: User,
  agentName: string,
  resolveOntology: (ref: string) => Promise<OntologyProject | undefined>,
  summarise: (cr: ChangeRequest) => Promise<Record<string, unknown>>,
) {
  const guard = async (fn: () => Promise<Text>): Promise<Text> => {
    try {
      return await fn();
    } catch (err) {
      return fail((err as Error).message);
    }
  };
  const answer = async (r: { dryRun: DryRun } | { cr: ChangeRequest }) => {
    if ('dryRun' in r) return json(r.dryRun);
    const { cr } = r;
    return json({
      ...(await summarise(cr)),
      ...(cr.status === 'draft' ? { next: 'Kept as a draft: nobody has been asked to review it. Add to it with revise_change, passing this version, and send submit: true when it is complete.' } : {}),
    });
  };

  server.registerResource(
    'change-operations',
    OPERATIONS_RESOURCE,
    { title: 'Change operations', description: 'JSON Schema of every operation a change request can be made of (propose_exact_change, revise_change).', mimeType: 'application/schema+json' },
    (uri) => ({ contents: [{ uri: uri.href, mimeType: 'application/schema+json', text: JSON.stringify(CHANGE_OPERATIONS) }] }),
  );

  server.registerTool(
    'get_change_operations',
    {
      title: 'Get change operations',
      description:
        `The operations propose_exact_change and revise_change take, such as addClass, addObjectProperty and addRestriction. Without names: every operation with its required and optional fields. With names: the full JSON Schema of those. (All of them are also the resource ${OPERATIONS_RESOURCE}.)`,
      inputSchema: { operations: z.array(z.string()).optional().describe('Names of the operations to get the JSON Schema of, e.g. ["addClass", "addRestriction"]') },
      annotations: { readOnlyHint: true },
    },
    ({ operations }) =>
      guard(async () => {
        if (!operations?.length)
          return json({
            howToRefer: REFERENCES,
            example: { op: 'addClass', localName: 'Shift', label: 'shift', definition: 'A period of work one volunteer agrees to do.', subClassOf: ['vol:Session'] },
            operations: Object.entries(CHANGE_OPERATIONS).map(([op, s]) => {
              const required = (s.required ?? []).filter((f) => f !== 'op');
              return { op, description: s.description, required, optional: Object.keys(s.properties).filter((f) => f !== 'op' && !required.includes(f)) };
            }),
          });
        const unknown = operations.filter((o) => !Object.hasOwn(CHANGE_OPERATIONS, o));
        if (unknown.length) return fail(`There is no operation ${unknown.map((u) => `"${u}"`).join(', ')}. The operations are ${Object.keys(CHANGE_OPERATIONS).join(', ')}.`);
        return json({ howToRefer: REFERENCES, operations: Object.fromEntries(operations.map((o) => [o, CHANGE_OPERATIONS[o]])) });
      }),
  );

  const operationsArg = z.array(z.record(z.string(), z.unknown()));
  const dryRunArg = z.boolean().default(false).describe('Save nothing: return the resulting diff, warnings, checks and version effect (patch, minor or major)');

  server.registerTool(
    'propose_exact_change',
    {
      title: 'Propose exact edits',
      description:
        `Open a change request with exactly the edits you send, drafted by you rather than from a description (for that, use propose_change). Call get_change_operations first for the fields of each operation. Operations apply in order; if any is wrong, the error says which and why, and nothing is saved. It is classified, checked and reviewed under the ontology's governance policy like any other change. At most ${MAX_EDITS} operations; to build up a large model, send submit: false and add the rest with revise_change.`,
      inputSchema: {
        ontology: z.string().describe('Ontology slug, prefix or IRI, from list_ontologies'),
        title: z.string().trim().min(1).max(300),
        description: z.string().trim().min(1).describe('Why the change is needed, for the people who review it'),
        operations: operationsArg.min(1).describe(`The edits, e.g. [{"op":"addClass","localName":"Shift","label":"shift","definition":"…","subClassOf":["vol:Session"]}]. ${REFERENCES}`),
        dryRun: dryRunArg,
        submit: z.boolean().default(true).describe('true: send it for review now. false: keep it as a draft to add to with revise_change'),
      },
      annotations: WRITES,
    },
    ({ ontology, ...input }) =>
      guard(async () => {
        const p = await resolveOntology(ontology);
        if (!p) return fail(`No ontology called "${ontology}". Call list_ontologies to see what exists.`);
        return await onOntologyClock(p.id, async () => answer(await proposeExactChange(p, user, agentName, input)));
      }),
  );

  server.registerTool(
    'revise_change',
    {
      title: 'Revise your change request',
      description:
        `Add exact edits to a change request an agent opened for the signed-in person, remove some, reword its title or description, or send a draft for review. Pass the version from the last answer about it: if anyone changed it since, nothing is saved and you are told to look again. New operations go after the ones it has. Once a change is under review, new edits mean earlier approvals no longer count. At most ${MAX_EDITS} operations in all.`,
      inputSchema: {
        id: z.string().describe('The change request id, from propose_exact_change or propose_change'),
        version: z.string().describe('The version from the last answer about this change request (or from get_change_request)'),
        operations: operationsArg.optional().describe('Edits to add at the end, as in propose_exact_change'),
        remove: z.union([z.literal('all'), z.array(z.number().int().min(1))]).optional().describe('Positions, from 1, of operations to remove first (get_change_request with operations: true numbers them), or "all" to replace every one with those you send'),
        title: z.string().trim().min(1).max(300).optional(),
        description: z.string().trim().min(1).optional(),
        dryRun: dryRunArg,
        submit: z.boolean().default(false).describe('Send it for review once revised, if it is a draft or was sent back'),
      },
      annotations: WRITES,
    },
    ({ id, ...input }) => guard(async () => answer(await reviseExactChange(id, user, agentName, input))),
  );
}

/** The part of a change request's summary that revise_change works from. */
export const revisable = (cr: ChangeRequest) => ({ version: contentVersion(cr), operations: cr.ops.length });
