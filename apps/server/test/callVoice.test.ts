import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Meeting, OntologyProject, OntologyView, User } from '@concord/shared';
import { createApp } from '../src/app.js';
import { config } from '../src/config.js';
import { get, openDb, put } from '../src/db.js';
import { spending, VOICE_SPEND } from '../src/llm/budget.js';
import { lanesIdle } from '../src/services/botLifecycle.js';
import { boardUrl } from '../src/services/boardShare.js';
import { findTerm, quieter, quietAsk, termIn } from '../src/services/callVoice.js';
import { advanceOntologyClock, onOntologyClock } from '../src/clock.js';
import { mutateMeeting, onLiveLine, stopSimulation } from '../src/services/meetings.js';
import { createProject, setRoles } from '../src/services/ontologies.js';
import { createSession, createUser } from '../src/services/users.js';

/**
 * Concord speaking in a call (services/callVoice.ts). e2e/call-voice.spec.ts drives the switch and the board's
 * stand-in voice; these check who may turn the voice on and off, that anyone in the call can turn it down, and how
 * the board's sessions are opened with Concord's key and counted against the voice's own spending limits.
 */

const app = createApp();
const person = (name: string) => createUser({ name, email: `${name.toLowerCase().replace(/\W+/g, '.')}@mail.example`, provider: 'github', subject: randomUUID() });
let project: OntologyProject;
let owner: User, ada: User;

async function as(u: User | undefined, method: 'get' | 'post' | 'patch' | 'delete', path: string, body?: object) {
  const r = request(app)[method](`/api${path}`).set('Cookie', u ? `concord_session=${await createSession(u.id, 'github')}` : '');
  return body ? await r.send(body) : await r;
}

/** A stand-in for OpenAI's realtime API: answers a WebRTC offer, and notes what it was sent. */
const seen: { path: string; auth?: string; body: string }[] = [];
let openaiStatus = 201;
let openai: Server;
const read = (req: IncomingMessage) => new Promise<string>((done) => {
  let b = '';
  req.on('data', (c) => (b += c));
  req.on('end', () => done(b));
});

const saved = { ...config.voice };
beforeAll(async () => {
  await openDb();
  openai = createServer(async (req, res) => {
    seen.push({ path: req.url ?? '', auth: req.headers.authorization, body: await read(req) });
    if (req.url?.endsWith('/hangup')) return void res.writeHead(200).end('{}');
    if (openaiStatus >= 300) return void res.writeHead(openaiStatus).end('{"error":{"message":"no"}}');
    res.writeHead(201, { 'Content-Type': 'application/sdp', Location: `/v1/realtime/calls/rtc_${seen.length}` }).end('v=0\r\no=answer\r\n');
  });
  await new Promise<void>((r) => openai.listen(0, r));
  Object.assign(config.voice, { enabled: true, openaiKey: 'sk-test-voice', openaiApi: `http://127.0.0.1:${(openai.address() as AddressInfo).port}/v1`, dailyBudgetUsd: 100, monthlyBudgetUsd: 100 });
  [owner, ada] = [await person('Olive Owner'), await person('Ada Member')];
  project = await createProject({ title: 'Orchards', description: 'Fruit trees.', prefix: 'orch' }, owner);
  await setRoles(project.id, ada.id, ['member']);
}, 120_000);
afterAll(() => {
  Object.assign(config.voice, saved);
  openai.close();
});

async function simulated(extra: object = {}): Promise<Meeting> {
  const res = await as(owner, 'post', `/ontologies/${project.id}/meetings/simulate`, { title: `Orchard call ${randomUUID().slice(0, 6)}`, delayMs: 3_600_000, ...extra });
  expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
  return res.body;
}

/** The bot's own address's keys: the board key, and the voice key only it carries. */
async function botKeys(id: string) {
  const h = new URLSearchParams(new URL(await boardUrl(id, { bot: true })).hash.slice(1));
  return { key: h.get('key')!, voiceKey: h.get('voice')! };
}

/** A call with a real (Recall.ai) bot in it, so the board's voice is OpenAI's. */
async function realCall(): Promise<{ m: Meeting; key: string; voiceKey: string }> {
  const sim = await simulated({ shareBoard: true });
  await stopSimulation(sim.id);
  const m = await mutateMeeting(sim.id, (x) => {
    x.source = 'google-meet-bot';
    x.status = 'live';
    delete x.simulation;
    x.bot = { provider: 'recall', status: 'in-call', phase: 'booked', botId: `bot-${randomUUID().slice(0, 6)}` } as Meeting['bot'];
  });
  return { m, ...(await botKeys(m.id)) };
}

const voiceOn = async (id: string) => expect((await as(owner, 'patch', `/meetings/${id}`, { voice: true })).status).toBe(200);
const say = (m: Meeting, speaker: string, text: string) => onLiveLine(m.id, { speaker, text, t: 60 });
const voiceSpent = async () => (await spending(VOICE_SPEND)).today.usd;

describe('Concord speaking in a call', () => {
  it('speaks only when a facilitator turns it on, and only through the board it shares', async () => {
    const m = await simulated();
    // Concord speaks through the board it shares: no board, no voice.
    const early = await as(owner, 'patch', `/meetings/${m.id}`, { voice: true });
    expect(early.status).toBe(409);
    expect(early.body.error).toMatch(/Share the call board/);
    expect((await as(owner, 'patch', `/meetings/${m.id}`, { shareBoard: true })).status).toBe(200);
    // Members follow the call, but only the people who run it turn the voice on.
    expect((await as(ada, 'patch', `/meetings/${m.id}`, { voice: true })).status).toBe(403);
    const on = await as(owner, 'patch', `/meetings/${m.id}`, { voice: true });
    expect(on.body).toMatchObject({ voice: true, shareBoard: true });
    // The board hears how it speaks: a simulated call has the stand-in.
    const key = new URLSearchParams(new URL(await boardUrl(m.id)).hash.slice(1)).get('key')!;
    expect((await request(app).get(`/api/call-board/${m.id}`).set('X-Board-Key', key)).body).toMatchObject({ voice: 'stand-in', botName: config.meetBot.botName });
    // Stopping the board stops the voice too.
    const off = await as(owner, 'patch', `/meetings/${m.id}`, { shareBoard: false });
    expect(off.body).toMatchObject({ voice: false, shareBoard: false });
    expect((await request(app).get(`/api/call-board/${m.id}/updates?from=0`).set('X-Board-Key', key)).body.voice).toBeNull();
    // A real call has a voice only where it is turned on, with a key: OPENAI_API_KEY alone (speech-to-text's key
    // too) isn't enough.
    const { m: real } = await realCall();
    for (const change of [{ openaiKey: undefined }, { enabled: false }]) {
      const was = { ...config.voice };
      Object.assign(config.voice, change);
      try {
        const r = await as(owner, 'patch', `/meetings/${real.id}`, { voice: true });
        expect(r.status).toBe(409);
        expect(r.body.error).toMatch(/VOICE_ENABLED/);
        expect((await as(owner, 'get', '/meet-bot')).body.voice).toBe(false);
      } finally {
        Object.assign(config.voice, was);
      }
    }
    // Only the bot's own copy of the board speaks: its address carries the voice key, the one a facilitator sees doesn't.
    const { voiceKey } = await botKeys(real.id);
    expect(voiceKey).toMatch(/^[\w-]{20,}$/);
    expect((await as(owner, 'get', `/meetings/${real.id}/board-link`)).body.url ?? '').not.toMatch(/voice=/);
  });

  it('anyone in the call can turn it down a step by saying “Concord, be quiet”, but nobody can turn it up that way', async () => {
    const m = await simulated({ voice: true, postPromptsToChat: true });
    expect(m).toMatchObject({ voice: true, shareBoard: true });
    // Talk about Concord, or Concord's own words in the captions, don't count.
    await say(m, 'Ada Member', 'The Concord board says be quiet, which is funny.');
    await say(m, config.meetBot.botName, 'Concord, be quiet.');
    await lanesIdle();
    expect((await get<Meeting>('meetings', m.id))!.voice).toBe(true);

    await say(m, 'Ada Member', 'Sorry. Concord, be quiet please.');
    await lanesIdle();
    let x = (await get<Meeting>('meetings', m.id))!;
    expect(x).toMatchObject({ voice: false, shareBoard: true, postPromptsToChat: true, quieted: { by: 'Ada Member', what: 'voice' } });
    // The call is told, in its chat.
    expect(x.facilitatorPrompts.at(-1)).toMatchObject({ posted: true });
    expect(x.facilitatorPrompts.at(-1)!.text).toMatch(/stop speaking/);
    // Asked again straight away, it is taken as the same ask (the model and the transcript can both hear one “be
    // quiet”, which used to take two steps): nothing more goes.
    await say(m, 'Gareth', 'Concord, be quiet.');
    await lanesIdle();
    expect((await get<Meeting>('meetings', m.id))!).toMatchObject({ shareBoard: true, quieted: { by: 'Ada Member', what: 'voice' } });
    await mutateMeeting(m.id, (y) => void (y.quieted!.atMs = Date.now() - 60_000));
    // Later: the board goes; again: chat posting goes; then there's nothing left to turn down.
    await say(m, 'Ada Member', 'Concord, quiet.');
    await lanesIdle();
    x = (await get<Meeting>('meetings', m.id))!;
    expect(x).toMatchObject({ shareBoard: false, postPromptsToChat: true, quieted: { what: 'board' } });
    await mutateMeeting(m.id, (y) => void (y.quieted!.atMs = Date.now() - 60_000));
    await say(m, 'Ada Member', 'Concord, stop talking.');
    await lanesIdle();
    expect((await get<Meeting>('meetings', m.id))!).toMatchObject({ postPromptsToChat: false, quieted: { what: 'chat' } });

    // “Chat only” turns the voice and the board off at once.
    const n = await simulated({ voice: true });
    await say(n, 'Ada Member', 'Concord, chat only.');
    await lanesIdle();
    expect((await get<Meeting>('meetings', n.id))!).toMatchObject({ voice: false, shareBoard: false, quieted: { what: 'board' } });
    // A facilitator turns it back on, in Concord.
    expect((await as(owner, 'patch', `/meetings/${n.id}`, { shareBoard: true })).status).toBe(200);
    await voiceOn(n.id);
    expect((await get<Meeting>('meetings', n.id))!.quieted).toBeUndefined();

    expect(quietAsk('Hey Concord, that’s enough')).toBe('quiet');
    expect(quietAsk('Concord: just use the chat')).toBe('chat');
    expect(quietAsk('Concord, propose that we add a quiet period')).toBeUndefined();
    // The ask ends there: this used to turn the board off.
    expect(quietAsk('Concord, quiet period is the next item.')).toBeUndefined();
    expect(quietAsk('Concord, be quiet now, thanks.')).toBe('quiet');
  });

  it('opens each of the board’s voice sessions with Concord’s own key, and counts it against the voice’s spending limits', async () => {
    const { m, key, voiceKey } = await realCall();
    await voiceOn(m.id);
    const board = (path = '') => request(app).post(`/api/call-board/${m.id}/voice${path}`).set('X-Board-Key', key).set('X-Voice-Key', voiceKey);
    // Only with the call's board key and its voice key (which only the bot's own address has), and only a WebRTC offer.
    expect((await request(app).post(`/api/call-board/${m.id}/voice`).send({ sdp: 'v=0\r\n' })).status).toBe(404);
    expect((await request(app).post(`/api/call-board/${m.id}/voice`).set('X-Board-Key', key).send({ sdp: 'v=0\r\n' })).status).toBe(404);
    expect((await request(app).post(`/api/call-board/${m.id}/voice/tool`).set('X-Board-Key', key).send({ name: 'post_in_chat', args: { text: 'hi' } })).status).toBe(404);
    expect((await board().send({ sdp: 'hello' })).status).toBe(400);

    const before = await voiceSpent();
    seen.length = 0;
    const r = await board().send({ sdp: 'v=0\r\no=offer\r\n' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ sdp: 'v=0\r\no=answer\r\n', maxSeconds: config.voice.sessionMinutes * 60 });
    // OpenAI got the offer with Concord's key (which never reaches the board), and how the session should behave.
    const sent = seen.find((s) => s.path === '/v1/realtime/calls')!;
    expect(sent.auth).toBe('Bearer sk-test-voice');
    expect(JSON.stringify(r.body)).not.toContain('sk-test-voice');
    expect(sent.body).toContain('v=0\r\no=offer');
    const session = JSON.parse(/name="session"\r\n\r\n(\{.*\})\r\n/s.exec(sent.body)![1]);
    expect(session).toMatchObject({ type: 'realtime', model: config.voice.model, audio: { input: { turn_detection: { create_response: false, interrupt_response: true } } } });
    expect(session.tools.map((t: { name: string }) => t.name)).toEqual(['look_up_term', 'post_in_chat', 'go_quiet']);
    expect(session.instructions).toContain('Orchards');
    // Its worst case is counted as it opens.
    const full = config.voice.sessionMinutes * config.voice.usdPerMinute;
    expect(await voiceSpent()).toBeCloseTo(before + full, 6);

    // Ending it hangs it up and counts only the time it was open.
    expect((await request(app).delete(`/api/call-board/${m.id}/voice`).set('X-Board-Key', key).set('X-Voice-Key', voiceKey).send({ session: r.body.session })).status).toBe(200);
    await lanesIdle();
    expect(seen.some((s) => s.path === '/v1/realtime/calls/rtc_1/hangup' && s.auth === 'Bearer sk-test-voice')).toBe(true);
    expect(await voiceSpent()).toBeLessThan(before + full / 10);

    // A new session ends the one before it.
    seen.length = 0;
    await board().send({ sdp: 'v=0\r\n' });
    await board().send({ sdp: 'v=0\r\n' });
    await lanesIdle();
    expect(seen.map((s) => s.path)).toEqual(['/v1/realtime/calls', '/v1/realtime/calls/rtc_1/hangup', '/v1/realtime/calls']);
    // Turning the voice off ends the session.
    seen.length = 0;
    expect((await as(owner, 'patch', `/meetings/${m.id}`, { voice: false })).status).toBe(200);
    await lanesIdle();
    expect(seen.map((s) => s.path)).toEqual(['/v1/realtime/calls/rtc_3/hangup']);
    expect((await board().send({ sdp: 'v=0\r\n' })).status).toBe(409);
  });

  it('refuses a session past the voice’s spending limit, and refunds one OpenAI wouldn’t start', async () => {
    const { m, key, voiceKey } = await realCall();
    await voiceOn(m.id);
    const start = () => request(app).post(`/api/call-board/${m.id}/voice`).set('X-Board-Key', key).set('X-Voice-Key', voiceKey).send({ sdp: 'v=0\r\n' });
    const before = await voiceSpent();
    openaiStatus = 500;
    try {
      expect((await start()).status).toBe(502);
    } finally {
      openaiStatus = 201;
    }
    expect(await voiceSpent()).toBeCloseTo(before, 6);
    const limit = config.voice.dailyBudgetUsd;
    config.voice.dailyBudgetUsd = before + 0.01;
    seen.length = 0;
    try {
      const r = await start();
      expect(r.status).toBe(429);
      expect(r.body.error).toMatch(/spending limit/);
      expect(seen).toEqual([]);
    } finally {
      config.voice.dailyBudgetUsd = limit;
    }
  });

  it('answers the tools the model calls, for the call it speaks in', async () => {
    const m = await simulated({ voice: true, postPromptsToChat: true });
    const { key, voiceKey } = await botKeys(m.id);
    const tool = (name: string, args: object = {}) => request(app).post(`/api/call-board/${m.id}/voice/tool`).set('X-Board-Key', key).set('X-Voice-Key', voiceKey).send({ name, args });
    expect((await tool('look_up_term', { term: 'Pear tree' })).body).toMatchObject({ found: false });
    const posted = await tool('post_in_chat', { text: 'The full definition is on the board.' });
    expect(posted.body).toMatchObject({ posted: true });
    expect((await get<Meeting>('meetings', m.id))!.facilitatorPrompts.at(-1)).toMatchObject({ text: 'The full definition is on the board.', voice: true, posted: true });
    expect((await tool('delete_everything')).status).toBe(400);
    // The stand-in answers what it is asked, in a simulated call only.
    const reply = await request(app).post(`/api/call-board/${m.id}/voice/reply`).set('X-Board-Key', key).set('X-Voice-Key', voiceKey).send({ speaker: 'Tom', text: 'Concord, what is a pear tree?' });
    expect(reply.body.text).toMatch(/^I heard you, Tom\./);
    // Asked to go quiet, it does: its voice only, however many times it calls it.
    expect((await tool('go_quiet')).body).toMatchObject({ ok: true });
    await mutateMeeting(m.id, (y) => void (y.quieted!.atMs = Date.now() - 60_000));
    await tool('go_quiet');
    expect((await get<Meeting>('meetings', m.id))!).toMatchObject({ voice: false, shareBoard: true, quieted: { by: config.meetBot.botName, what: 'voice' } });
    expect((await tool('look_up_term', { term: 'x' })).status).toBe(409);
  });

  it('lets a call’s sessions follow one another for an hour within the default limits', async () => {
    // The first defaults reserved $4.50 a session against a $5 day, so the first renewal was refused and Concord went
    // silent a quarter of an hour into every call (Fable review, PR 71).
    const { m, key, voiceKey } = await realCall();
    await voiceOn(m.id);
    const was = { ...config.voice };
    const spent = await spending(VOICE_SPEND);
    Object.assign(config.voice, { sessionMinutes: 10, usdPerMinute: 0.15, dailyBudgetUsd: spent.today.usd + 10, monthlyBudgetUsd: spent.month.usd + 40 });
    try {
      for (let i = 0; i < 6; i++) {
        const r = await request(app).post(`/api/call-board/${m.id}/voice`).set('X-Board-Key', key).set('X-Voice-Key', voiceKey).send({ sdp: 'v=0\r\n' });
        expect(r.status, `session ${i + 1}: ${JSON.stringify(r.body)}`).toBe(200);
        // The board renews 20 seconds before a session runs out.
        const s = (await get<{ id: string; startedAt: number }>('kv', `voice-session:${m.id}`))!;
        await put('kv', { ...s, startedAt: s.startedAt - (10 * 60 - 20) * 1000 });
      }
    } finally {
      Object.assign(config.voice, was);
    }
  });

  it('settles both sessions when two start at once, and hangs both up', async () => {
    const { m, key, voiceKey } = await realCall();
    await voiceOn(m.id);
    const before = await voiceSpent();
    seen.length = 0;
    const start = () => request(app).post(`/api/call-board/${m.id}/voice`).set('X-Board-Key', key).set('X-Voice-Key', voiceKey).send({ sdp: 'v=0\r\n' });
    const [a, b] = await Promise.all([start(), start()]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect((await as(owner, 'patch', `/meetings/${m.id}`, { voice: false })).status).toBe(200);
    await lanesIdle();
    // Both OpenAI sessions are hung up, and neither stays counted at its full time.
    const opened = seen.filter((s) => s.path === '/v1/realtime/calls').length;
    expect(opened).toBe(2);
    expect(seen.filter((s) => s.path.endsWith('/hangup')).length).toBe(2);
    expect(await voiceSpent()).toBeLessThan(before + config.voice.sessionMinutes * config.voice.usdPerMinute / 10);
  });

  it('measures the “same ask” window in real time, whatever the ontology’s clock says', async () => {
    // It used to compare the ontology's clock with real time, so in a fast-forwarded ontology a second “be quiet”
    // was ignored for days, or took two steps at once (Fable review round 2, PR 71).
    const p = await createProject({ title: `Clocked ${randomUUID().slice(0, 6)}`, description: 'Moved on.', prefix: 'clk' }, owner);
    await advanceOntologyClock(p.id, 3 * 86_400_000);
    const r = await as(owner, 'post', `/ontologies/${p.id}/meetings/simulate`, { title: 'Clocked call', delayMs: 3_600_000, voice: true });
    expect(r.status).toBe(201);
    const id = r.body.id as string;
    expect(await onOntologyClock(p.id, () => quieter(id, 'Ada', 'quiet'))).toBe('voice');
    expect(await quieter(id, 'Gareth', 'quiet')).toBeUndefined();
    expect(await onOntologyClock(p.id, () => quieter(id, 'Gareth', 'quiet'))).toBeUndefined();
    await mutateMeeting(id, (y) => void (y.quieted!.atMs = Date.now() - 21_000));
    expect(await onOntologyClock(p.id, () => quieter(id, 'Gareth', 'quiet'))).toBe('board');
  });

  it('lets only facilitators script a simulated call, or give it a voice', async () => {
    // A script put words in other people's mouths, and drafts “asked by” them: anyone signed in could do it.
    const lines = [{ speaker: 'Olive Owner', text: 'Concord, propose that we add a class called Pear.' }];
    expect((await as(ada, 'post', `/ontologies/${project.id}/meetings/simulate`, { title: 'Scripted', lines })).status).toBe(403);
    expect((await as(ada, 'post', `/ontologies/${project.id}/meetings/simulate`, { title: 'Voiced', voice: true })).status).toBe(403);
    expect((await as(owner, 'post', `/ontologies/${project.id}/meetings/simulate`, { title: 'Scripted', lines, delayMs: 3_600_000 })).status).toBe(201);
  });

  it('finds the term someone means', () => {
    const view = { classes: [{ iri: 'x:Session', label: 'session', altLabels: ['meeting slot'], definition: 'A period of volunteering.' }, { iri: 'x:Old', label: 'old session', deprecated: true }], objectProperties: [{ iri: 'x:hasVolunteer', label: 'has volunteer' }], concepts: [] } as unknown as OntologyView;
    expect(findTerm(view, 'Session')).toEqual({ label: 'session', kind: 'class', definition: 'A period of volunteering.' });
    expect(findTerm(view, 'meeting slot')?.label).toBe('session');
    expect(findTerm(view, 'volunteer')).toEqual({ label: 'has volunteer', kind: 'property' });
    // A deprecated term isn't offered.
    expect(findTerm(view, 'old session')).toBeUndefined();
    expect(termIn(view, 'Concord, what does a session have?')?.label).toBe('session');
    expect(termIn(view, 'Concord, who has volunteer rights?')?.label).toBe('has volunteer');
    expect(termIn(view, 'Concord, what is a sess?')).toBeUndefined();
  });
});
