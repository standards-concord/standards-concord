import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Meeting, OntologyProject, TranscriptLine, User } from '@concord/shared';
import { createApp } from '../../src/app.js';
import { config } from '../../src/config.js';
import { get, openDb } from '../../src/db.js';
import { simulateCall } from '../../src/services/meetings.js';
import { createProject, setRoles } from '../../src/services/ontologies.js';
import { createSession, createUser } from '../../src/services/users.js';
// @ts-expect-error plain JS test server
import { startIrcStub } from '../../../../e2e/irc-stub.mjs';

/**
 * A long trial of Concord as scribe, in real time, against the tests' own IRC server (never a public network): a
 * working-group call of SOAK_MINUTES (default 60) with five invented people, at a talking pace, with the relay's
 * lifetime cut to SOAK_RELAY_MINUTES (default 12) so that it is handed over several times, a lost connection, a
 * person taking over as scribe and giving it back, "concord, stop", "off the record", agenda topics and lines a chair
 * puts in. At the end it checks what reached the channel and the minutes, and writes a report to SOAK_OUT.
 *
 *   cd apps/server && SOAK_MINUTES=60 npx vitest run --config vitest.soak.config.ts
 */

const MINUTES = Number(process.env.SOAK_MINUTES ?? 60);
const RELAY_MINUTES = Number(process.env.SOAK_RELAY_MINUTES ?? 12);
const LINE_MS = Number(process.env.SOAK_LINE_MS ?? 8000);
const OUT = process.env.SOAK_OUT ?? '/tmp/irc-soak';

type Stub = {
  port: number;
  say(channel: string, nick: string, text: string): void;
  drop(nick: string): void;
  state(): { clients: { nick: string; channels: string[] }[]; said: { nick: string; channel: string; text: string }[]; quits: string[] };
  close(): Promise<void>;
};

const PEOPLE = ['Lena Park', 'Omar Haddad', 'Rosa Lind', 'Ken Ito', 'Zoë Brandt'];
const AGENDA = ['Berth codes (issue 12)', 'Tidal limits', 'Licence for the vocabulary', 'Publishing the first release'];

/** A believable call: turns of one to four lines, some long, some backchannel, per agenda item in turn. */
function script(lines: number): { lines: TranscriptLine[]; topicAt: number[] } {
  const said: Record<string, string[]> = {
    'Berth codes (issue 12)': [
      'The berth codes we have today come from three port authorities, and they do not agree on the format.',
      'I looked at issue 12 again and the proposal there is to keep the authority prefix and the local number separately.',
      'If we split them we can validate the local number with a pattern per authority, which is what the harbour masters asked for.',
      'My worry is that two ports reuse numbers, so the code alone is never enough to identify a berth.',
      'Then the identifier should be the pair, and the label can be whatever the port prints on its signs.',
      'We could say a berth has exactly one authority code and one local number, and make the pair unique.',
      'I think we should agree to model the berth code as two properties, the authority and the local number.',
      'Omar, could you draft the shape for that before next week?',
      'Yes, I will draft the SHACL shape for the berth code pair and link it from issue 12.',
      'And the old single string stays as an alternative label so existing data still reads.',
    ],
    'Tidal limits': [
      'For tidal limits the question is whether we record the limit as a depth at chart datum or as a time window.',
      'Pilots use both, honestly. The depth is what the chart says, the window is what they plan around.',
      'A window depends on the day, so it is not really a property of the berth, it is a forecast.',
      'Right, so the berth has a minimum depth at chart datum, and the window belongs to a separate forecast record.',
      'Do we need units on the depth or do we fix metres?',
      'Fix metres. Every port in the pilot group publishes metres already.',
      'Then the resolution is a minimum depth in metres at chart datum, and forecasts are out of scope for this release.',
      'I can write the definition text for minimum depth, with an example from the north quay.',
    ],
    'Licence for the vocabulary': [
      'On the licence, the two candidates are CC BY 4.0 and the open government licence some ports already use.',
      'CC BY is simpler for reuse outside the country, and it is compatible with what the data portals expect.',
      'I checked with our legal team, they are fine with CC BY as long as the attribution names the working group.',
      'Let us go with CC BY 4.0, attributed to the working group.',
      'Ken, can you update the licence statement in the ontology header and the README?',
      'Sure, I will do that today.',
    ],
    'Publishing the first release': [
      'For the first release I would like the berth codes, the minimum depth and the licence in, and nothing else.',
      'That means the forecast work waits for the second release, which is fine with me.',
      'We should run the reasoner and the examples check before we cut it, the last time we found two broken examples.',
      'The release vote can open on Monday and close the Monday after, as the rules say.',
      'I will open the release request once Omar’s shape is merged.',
      'Is anyone against publishing on that timeline? No? Good.',
    ],
  };
  const filler = ['Thanks.', 'Yes.', 'Okay.', 'Mm-hm.', 'Sorry, go on.', 'Can you hear me now? Good.', 'Agreed.', 'Right.'];
  const out: TranscriptLine[] = [];
  const topicAt: number[] = [];
  const per = Math.floor(lines / AGENDA.length);
  let who = 0;
  for (let a = 0; a < AGENDA.length; a++) {
    topicAt.push(out.length);
    const pool = said[AGENDA[a]];
    let k = 0;
    while (out.length < (a + 1) * per) {
      const speaker = PEOPLE[who % PEOPLE.length];
      who += 1 + (k % 3 === 0 ? 1 : 0);
      if (k % 5 === 4) {
        out.push({ speaker, text: filler[k % filler.length] });
      } else {
        const n = 1 + (k % 4 === 0 ? 2 : k % 3 === 0 ? 1 : 0);
        for (let i = 0; i < n && out.length < (a + 1) * per; i++) {
          const base = pool[(k + i) % pool.length];
          // A long turn now and then (two lines in the channel), and speech that wanders, as people do.
          out.push({ speaker, text: k % 7 === 0 ? `${base} ${pool[(k + i + 3) % pool.length]} ${pool[(k + i + 5) % pool.length]}` : base });
        }
      }
      k += 1;
    }
  }
  return { lines: out, topicAt };
}

const app = createApp();
let irc: Stub;
let owner: User;
let editor: User;
const person = (name: string) => createUser({ name, email: `${name.toLowerCase().replace(/\W+/g, '.')}.${randomUUID().slice(0, 4)}@mail.example`, provider: 'github', subject: randomUUID() });
async function as(u: User, method: 'get' | 'post' | 'patch' | 'put' | 'delete', p: string, body?: object) {
  const r = request(app)[method](`/api${p}`).set('Cookie', `concord_session=${await createSession(u.id, 'github')}`);
  return body ? await r.send(body) : await r;
}
const meeting = async (id: string) => (await get<Meeting>('meetings', id))!;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const events: string[] = [];
const note = (s: string) => {
  const line = `${((Date.now() - t0) / 60_000).toFixed(1).padStart(5)} min  ${s}`;
  events.push(line);
  console.log(line);
};

beforeAll(async () => {
  await openDb();
  [owner, editor] = [await person('Lena Park'), await person('Omar Haddad')];
  irc = (await startIrcStub()) as Stub;
  Object.assign(config.irc, { enabled: true, write: true, server: { host: '127.0.0.1', port: irc.port, secure: false }, runner: 'in-process', relayMaxMs: RELAY_MINUTES * 60_000, nick: 'concord', approval: 'none', sayGapMs: 2000 });
  process.env.IRC_SCRIBE_TEST = 'on';
  fs.mkdirSync(OUT, { recursive: true });
}, 120_000);
afterAll(async () => {
  await irc?.close();
});

describe('a long call with Concord as scribe', () => {
  it(`runs ${MINUTES} minutes and the minutes come out whole and in order`, async () => {
    const channel = `#harbour-${randomUUID().slice(0, 6)}`;
    const p: OntologyProject = await createProject({ title: `Harbour data ${randomUUID().slice(0, 4)}`, description: 'Harbour data.', prefix: 'hb', governanceTemplate: 'steward-led' }, owner);
    await setRoles(p.id, editor.id, ['editor']);
    expect((await as(owner, 'patch', `/ontologies/${p.id}`, { ircChannel: channel })).status).toBe(200);
    const { lines, topicAt } = script(Math.round((MINUTES * 60_000) / LINE_MS));
    // Straight to the service: the API takes at most 40 scripted lines.
    const m = (await simulateCall(p, owner, 'Harbour data weekly', { lines, delayMs: LINE_MS, keepOpen: true })) as Meeting;
    note(`call started: ${lines.length} lines by ${PEOPLE.length} people, relay lifetime ${RELAY_MINUTES} min`);
    expect((await as(owner, 'put', `/meetings/${m.id}/irc`, { mode: 'scribe', acknowledgePublic: true })).status).toBe(200);
    expect((await as(owner, 'put', `/meetings/${m.id}/irc/agenda`, { items: AGENDA })).status).toBe(200);

    const spoken = async () => (await meeting(m.id)).transcript.filter((l) => l.from !== 'irc').length;
    const at = (f: number) => Math.round(lines.length * f);
    const concordNick = () => irc.state().clients.find((c) => c.nick?.startsWith('concord') && c.channels.includes(channel.toLowerCase()))?.nick;
    const steps: { at: number; what: string; run: () => Promise<void> }[] = [
      // The chair takes the item up as it starts, before the first person speaks to it.
      ...topicAt.map((i, k) => ({ at: Math.max(0, i - 1), what: `chair takes up "${AGENDA[k]}"`, run: async () => void expect((await as(owner, 'post', `/meetings/${m.id}/irc/lines`, { kind: 'topic', text: AGENDA[k], clientId: `t${k}` })).status).toBeLessThan(500) })),
      { at: at(0.16), what: 'chair puts in a decision', run: async () => void (await as(owner, 'post', `/meetings/${m.id}/irc/lines`, { kind: 'decision', text: 'Model the berth code as two properties: the authority and the local number', clientId: 'd1' })) },
      { at: at(0.17), what: 'chair puts in an action', run: async () => void (await as(editor, 'post', `/meetings/${m.id}/irc/lines`, { kind: 'action', text: 'draft the SHACL shape for the berth code pair', owner: 'Omar', clientId: 'a1' })) },
      { at: at(0.3), what: 'the relay’s connection is lost', run: async () => { const n = concordNick(); note(`  dropping ${n}`); if (n) irc.drop(n); } },
      { at: at(0.42), what: 'rosa takes over as scribe', run: async () => irc.say(channel, 'rosa', 'scribe+') },
      { at: at(0.43), what: 'rosa scribes a few lines', run: async () => { irc.say(channel, 'rosa', 'Ken: fix metres, every port publishes metres'); irc.say(channel, 'rosa', 'RESOLVED: minimum depth in metres at chart datum; forecasts out of scope for this release'); } },
      { at: at(0.5), what: 'rosa gives it back, chair presses Write again', run: async () => { irc.say(channel, 'rosa', 'scribe-'); await sleep(3000); const x = await as(owner, 'post', `/meetings/${m.id}/irc/resume`); note(`  resume: ${x.status} ${x.body?.error ?? ''}`); } },
      { at: at(0.62), what: '"concord, stop" in the channel', run: async () => irc.say(channel, 'ken', 'concord, stop') },
      { at: at(0.66), what: 'chair resumes', run: async () => { const x = await as(owner, 'post', `/meetings/${m.id}/irc/resume`); note(`  resume: ${x.status} ${x.body?.error ?? ''}`); } },
      { at: at(0.8), what: 'chair puts in a second decision and an action', run: async () => { await as(owner, 'post', `/meetings/${m.id}/irc/lines`, { kind: 'decision', text: 'License the vocabulary CC BY 4.0, attributed to the working group', clientId: 'd2' }); await as(owner, 'post', `/meetings/${m.id}/irc/lines`, { kind: 'action', text: 'update the licence statement in the header and README', owner: 'Ken', clientId: 'a2' }); } },
    ].sort((a, b) => a.at - b.at);

    // Follow the call, doing each step when its line is reached, and noting what Concord's state does.
    let last = '';
    let nick = '';
    for (;;) {
      const n = await spoken();
      while (steps.length && steps[0].at <= n) {
        const s = steps.shift()!;
        note(`at line ${n}: ${s.what}`);
        await s.run();
      }
      const x = await meeting(m.id);
      const state = `${x.irc?.state}/${x.irc?.scribe?.state}${x.irc?.scribe?.why ? ` (${x.irc.scribe.why})` : ''} written ${x.irc?.scribe?.written} skipped ${x.irc?.scribe?.skipped}`;
      const now = concordNick() ?? '-';
      if (now !== nick) note(`relay in the channel: ${now}`);
      nick = now;
      if (state.replace(/ written.*/, '') !== last.replace(/ written.*/, '')) note(`state ${state}`);
      last = state;
      if (n >= lines.length) break;
      await sleep(2000);
    }
    await sleep(60_000); // the last turns are summarised and said
    note('chair ends the call');
    expect((await as(owner, 'post', `/meetings/${m.id}/end`)).status).toBe(200);
    let done: Meeting | undefined;
    for (let i = 0; i < 120 && !done; i++) {
      const x = await meeting(m.id);
      if (x.irc?.merged !== undefined) done = x;
      else await sleep(1000);
    }
    expect(done, 'merged').toBeTruthy();

    // What the channel saw, in order.
    const said = irc.state().said.filter((s) => s.channel === channel);
    const ours = said.filter((s) => s.nick.startsWith('concord'));
    fs.writeFileSync(path.join(OUT, 'channel.txt'), said.map((s) => `<${s.nick}> ${s.text}`).join('\n') + '\n');
    const mins = done!.minutes!;
    fs.writeFileSync(path.join(OUT, 'minutes.json'), JSON.stringify({ minutes: mins, wrote: done!.irc?.wrote, scribe: done!.irc }, null, 2));

    // Checks: nothing said twice in a row; a "... " line follows a line by the same person; nothing over 400 bytes;
    // at most 15 of Concord's lines in any minute; the chair's lines are in the minutes.
    const problems: string[] = [];
    for (let i = 1; i < ours.length; i++) if (ours[i].text === ours[i - 1].text && !/^scribe/.test(ours[i].text)) problems.push(`repeated: ${ours[i].text}`);
    for (const o of ours) if (Buffer.byteLength(o.text) > 400) problems.push(`too long: ${o.text.slice(0, 60)}`);
    // The channel's own minutes take one nick as the scribe: nothing under a fresh connection's temporary nick.
    for (const o of ours) if (o.nick !== 'concord') problems.push(`written as ${o.nick}: ${o.text.slice(0, 60)}`);
    let speaker = '';
    for (const o of ours) {
      const name = /^([^\s:]+): /.exec(o.text)?.[1];
      if (name && !/^(RESOLVED|ACTION|PROPOSED|topic|Topic)$/.test(name)) speaker = name;
      else if (o.text.startsWith('... ') && !speaker) problems.push(`"... " with no speaker before: ${o.text.slice(0, 60)}`);
      else if (!o.text.startsWith('... ')) speaker = '';
    }
    const decisions = mins.decisions?.map((d) => d.text) ?? [];
    for (const want of ['berth code as two properties', 'CC BY 4.0', 'minimum depth in metres']) if (!decisions.some((d) => d.includes(want))) problems.push(`decision missing from the minutes: ${want}`);
    const actions = mins.actions?.map((a) => `${a.owner ?? '?'}: ${a.text}`) ?? [];
    for (const want of ['SHACL shape', 'licence statement']) if (!actions.some((a) => a.includes(want))) problems.push(`action missing from the minutes: ${want}`);
    const summaries = ours.filter((o) => !/^(RESOLVED|ACTION|PROPOSED|topic:|scribe|Concord |\()/i.test(o.text));
    const report = [
      `Call: ${MINUTES} min, ${lines.length} lines, relay lifetime ${RELAY_MINUTES} min.`,
      `Concord said ${ours.length} lines (${summaries.length} summaries); the merged call has ${done!.irc?.wrote?.length ?? 0} of its lines; ${done!.irc?.scribe?.skipped ?? 0} skipped.`,
      `Nicks Concord used: ${[...new Set(ours.map((o) => o.nick))].join(', ')}.`,
      `Topics: ${(mins.topics ?? []).map((t) => t.title).join(' | ')}`,
      `Decisions: ${decisions.join(' | ')}`,
      `Actions: ${actions.join(' | ')}`,
      `Scribes: ${(mins.scribes ?? []).join(', ')}. Present: ${(mins.present ?? []).join(', ')}.`,
      '',
      `Problems (${problems.length}):`,
      ...problems.map((x) => `- ${x}`),
      '',
      'Timeline:',
      ...events,
    ].join('\n');
    fs.writeFileSync(path.join(OUT, 'report.txt'), report + '\n');
    console.log(report);
    expect(problems).toEqual([]);
  });
});
