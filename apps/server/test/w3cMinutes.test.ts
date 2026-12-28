import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { issueComment, issuesDiscussed, asMinutesLine } from '@concord/shared';
import { heuristicAnalysis, parseTranscript } from '../src/services/meetings.js';
import { detectMinutes, htmlToText, issueRefs, linesForAnalysis, looksHtml, meetingMinutes, mergeMarked, minutedItems, minutesDay, parseAction, parseMinutes, readIrcLog, tookPart } from '../src/services/w3cMinutes.js';

/**
 * Minutes written the W3C way (scribe.perl's conventions), read as the scribe wrote them. What used to go wrong:
 * Concord read them as plain notes, so the scribe's own RESOLVED and ACTION lines were left for the AI to find
 * again, reworded or missed, and the decisions nobody marked were mixed in with them.
 */

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../../e2e/fixtures/minutes');
const fixture = (name: string) => readFileSync(path.join(fixtures, name), 'utf8');

describe('telling W3C minutes from anything else', () => {
  it('knows each shape', () => {
    expect(detectMinutes(fixture('rrsagent.txt'))).toBe('irc-log');
    expect(detectMinutes(fixture('mirc.txt'))).toBe('irc-log');
    expect(detectMinutes(fixture('irssi.txt'))).toBe('irc-log');
    expect(detectMinutes(fixture('scribe-text.txt'))).toBe('scribe-text');
    expect(detectMinutes(fixture('scribe.html'))).toBe('scribe-html');
  });

  // Ordinary minutes say "Action:" and "Decisions:" too: they must read exactly as before.
  it('leaves ordinary minutes, transcripts and other HTML alone', () => {
    expect(detectMinutes(fixture('plain-minutes.txt'))).toBeUndefined();
    expect(parseMinutes(fixture('plain-minutes.txt'))).toBeUndefined();
    expect(detectMinutes('Ana: hello\nBen: Action: send it\nDecision: agreed')).toBeUndefined();
    expect(detectMinutes('WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n<v Ana>hello')).toBeUndefined();
    expect(detectMinutes('<html><body><p>Our notes</p><p>Topic: lunch</p></body></html>')).toBeUndefined();
    // One W3C marker alone isn't enough.
    expect(detectMinutes('Notes from Tuesday\nTopic: lunch\nWe ate.')).toBeUndefined();
  });
});

describe('an RRSAgent log', () => {
  const p = parseMinutes(fixture('rrsagent.txt'))!;
  const m = meetingMinutes(p);

  it('reads who chaired, scribed, came and sent regrets, and the meeting itself', () => {
    expect(p.title).toBe('Harbour Data CG call');
    expect(p.heldOn).toBe('2026-12-09');
    expect(m.chairs).toEqual(['Ada Quill']);
    expect(m.scribes).toEqual(['Ben Okoro']);
    expect(m.present).toEqual(['Ada Quill', 'Chloé Marin', 'Ben Okoro']);
    expect(m.regrets).toEqual(['Dev Patel']);
    expect(m.repos).toEqual(['example/harbour-vocab']);
    expect(m.minutesUrl).toBe('https://www.w3.org/2026/12/09-hdcg-minutes.html');
  });

  it('keeps the scribe’s lines as people speaking, joins "..." lines, and applies s/// corrections', () => {
    const said = p.lines.filter((l) => !l.mark).map((l) => `${l.speaker}: ${l.text}`);
    expect(said).toContain('Chloé: yes, and harbour masters already measure it that way but older records use feet');
    expect(said).toContain('Notes: agreed to record lengths in metres and convert the old ones');
    expect(m.actions[0].text).toBe('Chloé to write the conversion guide for old records');
    // Someone typing in the channel speaks for themself.
    expect(said).toContain('chloe: sorry, my connection is bad');
  });

  it('drops the bots, the queue, commands and /me lines', () => {
    const all = p.lines.map((l) => `${l.speaker} ${l.text}`).join('\n');
    expect(all).not.toMatch(/Zakim|RRSAgent|q\+|ack chloe|sees chloe|make logs|end meeting|s\/conversion/);
    // A "+1" typed in the channel is a straw poll, not something said.
    expect(p.lines.some((l) => l.text === '+1')).toBe(false);
  });

  it('marks topics, decisions, actions, proposals and gb’s issue lines', () => {
    expect(m.topics.map((t) => [t.title, t.refs.map((r) => `${r.repo}#${r.number} ${r.title}`)])).toEqual([
      ['Berth lengths', ['example/harbour-vocab#12 Maximum berth length']],
      ['Fuel dock opening hours', ['example/harbour-vocab#15 Opening hours of the fuel dock']],
    ]);
    expect(m.decisions.map((d) => [d.text, d.topic])).toEqual([['berth length is recorded in metres', 'Berth lengths']]);
    expect(m.actions.map((a) => [a.text, a.owner, a.due ?? null])).toEqual([
      ['Chloé to write the conversion guide for old records', 'Chloé', null],
      // "action benok: …" names the scribe's nick, written as their name.
      ['Ben Okoro: check the licence of the old opening hours data', 'Ben Okoro', '16 December'],
    ]);
    expect(m.proposals.map((x) => x.text)).toEqual(['reuse schema.org openingHours for the fuel dock']);
  });

  it('times lines from the start of the log', () => {
    expect(p.lines[0].t).toBeGreaterThan(0);
    expect(p.lines.at(-1)!.t).toBeLessThan(10 * 60);
  });
});

describe('the other shapes say the same', () => {
  it('reads mIRC and irssi logs like RRSAgent’s', () => {
    for (const f of ['mirc.txt', 'irssi.txt']) {
      const m = meetingMinutes(parseMinutes(fixture(f))!);
      expect(m.topics.map((t) => t.title)).toEqual(['Berth lengths']);
      expect(m.decisions.map((d) => d.text)).toEqual(['berth length is recorded in metres']);
      expect(m.actions.map((a) => a.owner)).toEqual(['Chloé']);
    }
  });

  it('reads a scribe’s notes typed in an editor', () => {
    const p = parseMinutes(fixture('scribe-text.txt'))!;
    const m = meetingMinutes(p);
    expect(p.heldOn).toBe('2026-12-09');
    expect(m.present).toEqual(['Ada Quill', 'Ben Okoro', 'Chloé Marin']);
    expect(m.topics.map((t) => t.refs.map((r) => r.number))).toEqual([[12], [15]]);
    // DPVCG's "… - Name" names the owner when they were there.
    expect(m.actions.map((a) => [a.text, a.owner])).toEqual([
      ['Chloé to write the conversion guide for old records', 'Chloé'],
      ['check the licence of the old opening hours data', 'Ben'],
    ]);
  });

  it('reads scribe.perl’s HTML, as groups publish it', () => {
    const p = parseMinutes(fixture('scribe.html'), { url: 'https://example.github.io/harbour-vocab/meetings/meeting-2026-12-09' })!;
    const m = meetingMinutes(p, { url: 'https://example.github.io/harbour-vocab/meetings/meeting-2026-12-09' });
    expect(m.format).toBe('scribe-html');
    expect(p.title).toBe('Harbour Data CG call');
    expect(p.heldOn).toBe('2026-12-09');
    expect(m.chairs).toEqual(['AdaQuill']);
    expect(m.present).toEqual(['AdaQuill', 'BenOkoro', 'ChloéMarin']);
    expect(m.agendaUrl).toBe('https://www.w3.org/events/meetings/0000-hdcg/20261209T133000/');
    expect(m.previousUrl).toBe('https://example.github.io/harbour-vocab/meetings/meeting-2026-12-02');
    expect(m.minutesUrl).toBe('https://example.github.io/harbour-vocab/meetings/meeting-2026-12-09');
    expect(m.topics.map((t) => [t.title, !!t.sub, t.refs.map((r) => r.number)])).toEqual([
      ['Berths', false, []],
      ['Berth lengths', true, [12]],
      ['Fuel dock opening hours', false, [15]],
    ]);
    expect(m.decisions.map((d) => d.text)).toEqual(['berth length is recorded in metres']);
    expect(m.actions.map((a) => [a.text, a.owner])).toEqual([
      ['Write the conversion guide for old records', 'Chloé'],
      ['Check the licence of the old opening hours data, see example/harbour-vocab#16', 'Ben'],
    ]);
    // The summary of action items repeats the body: it isn't read twice.
    expect(p.lines.filter((l) => l.mark === 'action')).toHaveLength(2);
    // The unmarked summary is kept as a note, for the analysis to find.
    expect(p.lines.some((l) => !l.mark && l.text === 'agreed to record lengths in metres and convert the old ones')).toBe(true);
  });

  it('falls back to the ordinary reading for HTML that isn’t scribe.perl’s', () => {
    expect(parseMinutes('<html><body><div class=phone>x</div></body></html>')).toBeUndefined();
  });
});

describe('the scribe’s commands', () => {
  const log = (lines: string[]) => lines.map((l, i) => `10:0${Math.floor(i / 10)}:${String(i % 10).padStart(2, '0')} ${l}`).join('\n');

  it('reads every form of an action', () => {
    const p = parseMinutes(log(['<a> scribe: a', '<a> Topic: x', '<a> ACTION: Frank, Mary and Kate to propose a fix', '<a> action Ann: publish report 17', '<a> Action Fred to do something', '<a> action: alex to review chapter 1 - due 1 June']))!;
    expect(meetingMinutes(p).actions.map((a) => [a.owner, a.due ?? null])).toEqual([
      ['Frank, Mary, Kate', null],
      ['Ann', null],
      ['Fred', null],
      ['alex', '1 June'],
    ]);
  });

  it('applies s///, s///g and s///G, and drops one that matches nothing', () => {
    const p = parseMinutes(log(['<a> scribe: a', '<a> Topic: Mary', '<a> Mary: hello Mary', '<a> s/Mary/Marie/', '<a> Bob: Mary again', '<a> s/again/once more/g', '<a> s/Bob/Rob/G', '<a> Bob: later', '<a> s/nothing here/x/']))!;
    expect(p.lines.map((l) => `${l.speaker}: ${l.text}`)).toEqual(['Notes: Mary', 'Mary: hello Marie', 'Rob: Mary once more', 'Rob: later']);
  });

  it('inserts a forgotten topic with i///', () => {
    const p = parseMinutes(log(['<a> scribe: a', '<a> Topic: first', '<a> Frank: this is about syntax', '<a> i/this is about/Topic: Issue LC82']))!;
    expect(meetingMinutes(p).topics.map((t) => t.title)).toEqual(['first', 'Issue LC82']);
  });

  it('keeps verbatim text and escaped lines as written', () => {
    const p = parseMinutes(log(['<a> scribe: a', '<a> Topic: code', '<a> ```', '<a> ACTION: not an action', '<a> ```', '<a> \\Topic: not a topic', '<a> \\Ben: not a speaker']))!;
    const m = meetingMinutes(p);
    expect(m.actions).toEqual([]);
    expect(m.topics).toHaveLength(1);
    expect(p.lines.map((l) => l.text)).toEqual(['code', 'ACTION: not an action', 'Topic: not a topic', 'Ben: not a speaker']);
  });

  it('takes Zakim’s agendum for a topic and its attendee list for who was there', () => {
    const p = parseMinutes(log(['<a> scribe: a', '<Zakim> agendum 2 -- UTF16 PR issue -- taken up [from a]', '<Zakim> As of this point the attendees have been Ana, Ben', '<a> Ana: fine']))!;
    const m = meetingMinutes(p);
    expect(m.topics.map((t) => t.title)).toEqual(['UTF16 PR issue']);
    expect(m.present).toEqual(['Ana', 'Ben']);
  });

  it('reads nobody’s "Name:" lines as someone else’s when no scribe is named', () => {
    const p = parseMinutes(log(['<ann> Topic: x', '<ann> Ben: something', '<ann> RESOLVED: yes']))!;
    expect(p.lines.map((l) => l.speaker)).toEqual(['Notes', 'ann', 'Notes']);
  });

  it('changes and removes scribes, chairs and people', () => {
    const p = parseMinutes(log(['<a> chair: Ann, Bo', '<a> chair- Bo', '<b> chair+', '<a> scribe+ c', '<a> scribe+ d=Dee Dee', '<a> scribe- c', '<a> present: x, y', '<a> present- y', '<z> present+', '<a> Topic: t', '<d> Ann: hello', '<c> not minuted as anyone else']))!;
    expect(p.header.chairs).toEqual(['Ann', 'b']);
    expect(p.header.scribes).toEqual(['c', 'Dee Dee']);
    expect(p.header.present).toEqual(['x', 'z']);
    expect(p.lines.slice(1).map((l) => `${l.speaker}: ${l.text}`)).toEqual(['Ann: hello', 'c: not minuted as anyone else']);
  });
});

describe('issue references', () => {
  it('reads URLs, owner/repo#N, repo#N and #N with a repository', () => {
    const refs = issueRefs('see https://github.com/w3c/dpv/pull/7, w3c/scribe2#3, dpv#9 and #11', ['w3c/dpv']);
    expect(refs.map((r) => r.url)).toEqual(['https://github.com/w3c/dpv/pull/7', 'https://github.com/w3c/scribe2/issues/3', 'https://github.com/w3c/dpv/issues/9', 'https://github.com/w3c/dpv/issues/11']);
  });
  it('needs a repository for a bare #N, and leaves other addresses alone', () => {
    expect(issueRefs('item #4', [])).toEqual([]);
    expect(issueRefs('https://example.org/page.html#3 and a#b', ['w3c/dpv'])).toEqual([]);
  });
});

describe('owners and dates', () => {
  it('finds the owner only among the people there, by full or first name', () => {
    expect(parseAction('Circulate the draft - Harsh', ['HarshPandit'])).toEqual({ text: 'Circulate the draft', owner: 'Harsh' });
    expect(parseAction('Fix the links when submitting to w3c - Nobody', ['HarshPandit'])).toEqual({ text: 'Fix the links when submitting to w3c - Nobody' });
    expect(parseAction('Fix #406 primer links when submitting to w3c', [])).toEqual({ text: 'Fix #406 primer links when submitting to w3c' });
    expect(parseAction('Ben to draft the mapping by Friday', ['Ben Okoro'])).toEqual({ text: 'Ben to draft the mapping by Friday', owner: 'Ben', due: 'by Friday' });
    // With nobody listed, a verb or a phrase isn't an owner.
    expect(parseAction('Publish to the list', [])).toEqual({ text: 'Publish to the list' });
    expect(parseAction('Publish the draft to the list', [])).toEqual({ text: 'Publish the draft to the list' });
    expect(parseAction('Ana Lopez to share the list', [])).toEqual({ text: 'Ana Lopez to share the list', owner: 'Ana Lopez' });
  });
  it('reads the days minutes write', () => {
    expect(minutesDay('19 NOV 2025')).toBe('2025-11-19');
    expect(minutesDay('05 Dec 2002')).toBe('2002-12-05');
    expect(minutesDay('December 16, 2026')).toBe('2026-12-16');
    expect(minutesDay('2026-02-30')).toBeUndefined();
  });
});

describe('what the analysis sees and keeps', () => {
  const p = parseMinutes(fixture('rrsagent.txt'))!;
  const m = meetingMinutes(p);

  it('shows the model what was marked', () => {
    const text = linesForAnalysis(p.lines);
    expect(text).toContain('[DECISION] Notes: berth length is recorded in metres');
    expect(text).toContain('[ACTION] Notes: Chloé to write the conversion guide for old records');
    expect(text).toContain('[REF] Notes: example/harbour-vocab#12 Maximum berth length');
  });

  // Harsh's point: Concord helps most with what was agreed or promised without being marked.
  it('offline, finds what was said but not marked, and never repeats a marked item', () => {
    const found = heuristicAnalysis(p.lines.filter((l) => !l.mark), []);
    const merged = mergeMarked(found, m);
    expect(merged.fromMinutes).toEqual({ decisions: 1, actions: 2 });
    expect(merged.decisions[0]).toBe('berth length is recorded in metres');
    expect(merged.decisions.slice(1).join('\n')).toMatch(/agreed to record lengths in metres/);
    expect(merged.actions!.slice(0, 2).map((a) => a.owner)).toEqual(['Chloé', 'Ben Okoro']);
  });

  it('drops a reworded repeat of a marked item', () => {
    const merged = mergeMarked({ summary: '', useCases: [], terms: [], competencyQuestions: [], disagreements: [], openQuestions: [], decisions: ['Berth length is recorded in metres.', 'Use schema.org'], actions: [{ action: 'Chloé to write the conversion guide for the old records' }] }, m);
    expect(merged.decisions).toEqual(['berth length is recorded in metres', 'Use schema.org']);
    expect(merged.actions).toHaveLength(2);
  });

  it('works out the marks again when a line goes', () => {
    const lines = p.lines.filter((l) => l.mark !== 'decision');
    const again = minutedItems(lines, m);
    expect(again.decisions).toEqual([]);
    expect(again.actions[0].line).toBe(lines.findIndex((l) => l.mark === 'action'));
  });
});

describe('the comment for each issue discussed', () => {
  const p = parseMinutes(fixture('scribe.html'))!;
  const m = { title: p.title!, heldOn: p.heldOn, minutes: meetingMinutes(p) };

  it('lists each issue once, under the topic it came up in', () => {
    expect(issuesDiscussed(m.minutes).map((i) => [i.ref.number, i.topic])).toEqual([
      [12, 'Berth lengths'],
      [15, 'Fuel dock opening hours'],
      [16, 'Fuel dock opening hours'],
    ]);
  });

  it('links to the minutes and says only what was marked', () => {
    const c = issueComment(m, issuesDiscussed(m.minutes)[0].ref);
    expect(c.markdown).toBe(
      'This was discussed in [Harbour Data CG call, 2026-12-09](https://example.github.io/harbour-vocab/meetings/meeting-2026-12-09) under “Berth lengths”.\n\n- Resolved: berth length is recorded in metres\n- Action: Write the conversion guide for old records (Chloé)',
    );
    expect(c.irc).toBe('Note example/harbour-vocab#12: Discussed in https://example.github.io/harbour-vocab/meetings/meeting-2026-12-09 under “Berth lengths”');
    expect(c.markdown).not.toMatch(/agreed to record/);
  });

  it('names the meeting without a link when there is none', () => {
    const c = issueComment({ ...m, minutes: { ...m.minutes, minutesUrl: undefined } }, issuesDiscussed(m.minutes)[0].ref);
    expect(c.markdown.split('\n')[0]).toBe('This was discussed in Harbour Data CG call, 2026-12-09 under “Berth lengths”.');
  });

  it('writes a found item as a minutes line', () => {
    expect(asMinutesLine('decision', 'agreed to use metres')).toBe('RESOLVED: agreed to use metres');
    expect(asMinutesLine('action', 'Draft the mapping', 'Ben')).toBe('ACTION: Ben to draft the mapping');
    expect(asMinutesLine('action', 'Ben will draft the mapping', 'Ben')).toBe('ACTION: Ben will draft the mapping');
  });
});

describe('reading a log line by line', () => {
  it('drops joins, parts and /me, and joins lines mIRC broke', () => {
    const events = readIrcLog(['<ann> This is a long', ' line mIRC broke', '* ann waves', '[10:00] -!- bob has joined #x', '[10:01] <bob> hi'].join('\n'));
    expect(events.map((e) => `${e.nick}: ${e.text}`)).toEqual(['ann: This is a long line mIRC broke', 'bob: hi']);
  });
  it('still reads an ordinary transcript the old way', () => {
    expect(parseTranscript(fixture('plain-minutes.txt')).some((l) => l.mark)).toBe(false);
  });
});

/**
 * From the first review of this reader. Each test names what used to go wrong, so none is taken for redundant.
 */
describe('what the first review found', () => {
  const log = (lines: string[]) => lines.map((l, i) => `10:${String(Math.floor(i / 60) % 60).padStart(2, '0')}:${String(i % 60).padStart(2, '0')} ${l}`).join('\n');
  const quick = (what: string, run: () => unknown) => {
    const at = performance.now();
    run();
    const took = performance.now() - at;
    // Linear reading takes well under a second on 2 MB; the quadratic one took minutes.
    expect(took, `${what} took ${Math.round(took)} ms`).toBeLessThan(4000);
  };

  it('reads 2 MB of hostile input in linear time', () => {
    // Each of these took from seconds to half an hour, blocking the server, on input under the 2 MB limit.
    const MB2 = 2_000_000;
    const lines = (line: string) => Array.from({ length: Math.ceil(MB2 / (line.length + 10)) }, () => line);
    quick('s///g corrections', () => parseMinutes(log(lines('<a> x1').flatMap((l) => [l, '<a> s/q/y/g']))));
    quick('corrections that match nothing', () => parseMinutes(log(lines('<a> s/q/y/'))));
    quick('a long ACTION line', () => parseAction(`x${' '.repeat(MB2)}y`, []));
    quick('present+ lines', () => parseMinutes(log(lines('<a> present+ p').map((l, i) => `${l}${i}`))));
    quick('unclosed <script', () => htmlToText(`<p>x</p>${'<script'.repeat(MB2 / 7)}`));
    quick('unclosed <body>', () => htmlToText(`<p>x</p>${'<body>'.repeat(MB2 / 6)}`));
    quick('unclosed <p> in scribe.perl HTML', () => parseMinutes(`<!DOCTYPE html><link href="StyleSheets/scribe2/x"><main id=meeting>${'<p class=phone>'.repeat(MB2 / 15)}</main>`));
    quick('unclosed <a> in scribe.perl HTML', () => parseMinutes(`<!DOCTYPE html><link href="StyleSheets/scribe2/x"><main id=meeting><p class=phone><cite>a:</cite>${'<a href=x>'.repeat(MB2 / 10)}</p></main>`));
    quick('tags never closed', () => htmlToText(`<p>x</p>${'<'.repeat(MB2)}`));
  });

  it('reads an IRC log that mentions an HTML tag as a log, keeping every speaker', () => {
    // A log with "</p>" in it was taken for HTML: not detected, and every <nick> stripped as a tag.
    const text = log(['<ann> scribe: ann', '<ann> Topic: markup', '<ann> Bo: the </p> end tag is optional', '<ann> RESOLVED: keep </p> optional']);
    expect(detectMinutes(text)).toBe('irc-log');
    const p = parseMinutes(text)!;
    expect(p.lines.map((l) => `${l.speaker}: ${l.text}`)).toContain('Bo: the </p> end tag is optional');
    // Ordinary text that mentions a tag isn't HTML either.
    expect(looksHtml('Ann: we said </p> is optional\nBo: and <li> too')).toBe(false);
    expect(looksHtml('<p>One</p>\n<p>Two</p>')).toBe(true);
  });

  it('leaves out joins and parts written as the person saying so', () => {
    // RRSAgent writes "<pkra> pkra has joined #aria": these were kept as things people said.
    const p = parseMinutes(fixture('rrsagent.txt'))!;
    expect(p.lines.some((l) => /has (?:joined|left)/.test(l.text))).toBe(false);
    expect(detectMinutes(log(Array.from({ length: 40 }, (_, i) => `<p${i}> p${i} has joined #x`).concat(['<a> scribe: a', '<a> Topic: t'])))).toBe('irc-log');
  });

  it('takes the title and agenda Zakim and agendabot give, and the scribe’s over them', () => {
    // Zakim's "Meeting: …" and agendabot's "agenda: URL" were ignored, so a log came in untitled.
    const p = parseMinutes(log(['<Zakim> Meeting: ARIA WG', '<agendabot> agenda: https://www.w3.org/events/meetings/1/', '<a> scribe: a', '<a> Topic: t']))!;
    expect(p.title).toBe('ARIA WG');
    expect(p.header.agendaUrl).toBe('https://www.w3.org/events/meetings/1/');
    const ours = parseMinutes(fixture('rrsagent.txt'))!;
    expect(ours.title).toBe('Harbour Data CG call');
    expect(ours.header.agendaUrl).toBe('https://www.w3.org/events/meetings/0000-hdcg/20261209T133000/');
  });

  it('tidies Zakim’s link syntax out of topic titles', () => {
    // "-> New Issue Triage https://…" was kept as the title, and quoted in issue comments.
    const m = meetingMinutes(parseMinutes(fixture('rrsagent.txt'))!);
    expect(m.topics.map((t) => t.title)).toEqual(['Berth lengths', 'Fuel dock opening hours']);
  });

  it('puts in each issue’s comment only what was about that issue', () => {
    // In a triage topic, every decision and action went into every issue's comment, in public.
    const p = parseMinutes(
      log([
        '<a> scribe: a',
        '<a> present+ Pat Kra',
        '<a> repo: w3c/aria',
        '<a> Topic: Issue triage',
        '<gb> https://github.com/w3c/aria/issues/2409 -> Issue 2409 Duplicate of focus (by x)',
        '<a> RESOLVED: close it as a duplicate',
        '<gb> https://github.com/w3c/aria/issues/2406 -> Issue 2406 Name from content (by y)',
        '<a> ACTION: Pat Kra to draft text',
        '<a> RESOLVED: close #2409, which is a duplicate',
      ]),
    )!;
    const m = { title: 'ARIA', minutes: meetingMinutes(p) };
    const of = (n: number) => issueComment(m, issuesDiscussed(m.minutes).find((x) => x.ref.number === n)!.ref).markdown;
    expect(of(2409)).toMatch(/Resolved: close it as a duplicate/);
    expect(of(2409)).toMatch(/Resolved: close #2409/);
    expect(of(2409)).not.toMatch(/draft text/);
    expect(of(2406)).toMatch(/Action: Pat Kra to draft text/);
    expect(of(2406)).not.toMatch(/duplicate/);
  });

  it('keeps found items that a short marked one only shares a word with', () => {
    // "RESOLVED: Approved" swallowed every found decision that mentioned approving.
    const found = { summary: '', useCases: [], terms: [], competencyQuestions: [], disagreements: [], openQuestions: [], decisions: ['The group approved moving the weekly call to Thursdays', 'Agreed to publish the charter only after horizontal review completes'], actions: [{ action: 'Ana will review the security section and Bob the privacy section' }] };
    const merged = mergeMarked(found, { decisions: [{ text: 'Approved', line: 0 }, { text: 'Publish the charter', line: 1 }], actions: [{ text: 'Ana to review', line: 2 }] });
    expect(merged.decisions).toHaveLength(4);
    expect(merged.actions).toHaveLength(2);
  });

  it('keeps an action’s text whole unless gb’s own due form or a listed person ends it', () => {
    // "… due before CR" lost its ending, and with nobody listed "- Privacy considerations" became an owner.
    expect(parseAction('Ana to list the reviews due before CR', [])).toEqual({ text: 'Ana to list the reviews due before CR', owner: 'Ana' });
    expect(parseAction('Revise section 3 - Privacy considerations', [])).toEqual({ text: 'Revise section 3 - Privacy considerations' });
    expect(parseAction('Revise section 3 - Harsh', ['Harsh Pandit'])).toEqual({ text: 'Revise section 3', owner: 'Harsh' });
    expect(parseAction('alex to review chapter 1 - due 1 June', [])).toMatchObject({ text: 'alex to review chapter 1', due: '1 June' });
    expect(parseAction('alex to review chapter 1 (due Friday)', [])).toMatchObject({ text: 'alex to review chapter 1', due: 'Friday' });
  });

  it('does not take Markdown bullets for a log', () => {
    // Notes of "* " bullets with one "<TBD> …" line were read as a log of that one line, the bullets dropped.
    const notes = ['* item one', '* item two', '* item three', '<TBD> owner for item four', '* item five'].join('\n');
    expect(detectMinutes(notes)).toBeUndefined();
  });

  it('records an action only from its colon forms when someone other than the scribe types it, and keeps "ack, …"', () => {
    // "action items from last week still need to be reviewed", from anyone, was marked as an action.
    const p = parseMinutes(log(['<a> scribe: a', '<a> Topic: t', '<bo> action items from last week still need to be reviewed', '<bo> ack, I’ll take up the charter next week', '<bo> action: Bo to send the agenda', '<a> ack bo']))!;
    expect(p.lines.filter((l) => l.mark === 'action').map((l) => l.text)).toEqual(['Bo to send the agenda']);
    expect(p.lines.map((l) => l.text)).toContain('ack, I’ll take up the charter next week');
    expect(p.lines.map((l) => l.text)).not.toContain('ack bo');
  });

  it('keeps a discussion’s address instead of making it an issue', () => {
    // A discussion came back as /issues/N, which GitHub doesn't redirect.
    const p = parseMinutes(log(['<a> scribe: a', '<a> Topic: t', '<gb> https://github.com/w3c/dpv/discussions/12 -> Discussion 12 Ideas (by x)']))!;
    expect(meetingMinutes(p).topics[0].refs[0].url).toBe('https://github.com/w3c/dpv/discussions/12');
  });
});

/**
 * From the second review. Each test names what used to go wrong, so none is taken for redundant.
 */
describe('what the second review found', () => {
  const log = (lines: string[]) => lines.map((l, i) => `10:${String(Math.floor(i / 60) % 60).padStart(2, '0')}:${String(i % 60).padStart(2, '0')} ${l}`).join('\n');

  it('never lets corrections grow a line without bound', () => {
    // 40 lines of s/e/ee/G doubled a line each time until V8 aborted the whole server, from a 927-byte upload.
    const at = performance.now();
    const doubling = parseMinutes(log([...Array.from({ length: 40 }, () => '<a> s/e/ee/G'), '<a> scribe: a', '<a> Topic: eeee']))!;
    expect(Math.max(...doubling.lines.map((l) => l.text.length))).toBeLessThanOrEqual(4000);
    const pasted = parseMinutes(['Topic: eeee', ...Array.from({ length: 40 }, () => 's/e/ee/g'), 'RESOLVED: e'].join('\n'))!;
    expect(Math.max(...pasted.lines.map((l) => l.text.length))).toBeLessThanOrEqual(4000);
    const wide = parseMinutes(log(['<a> scribe: a', '<a> Topic: t', ...Array.from({ length: 120 }, () => `<a> ${'e'.repeat(3900)}`), `<a> s/e/${'x'.repeat(3900)}/g`]))!;
    expect(Math.max(...wide.lines.map((l) => l.text.length))).toBeLessThanOrEqual(4000);
    expect(performance.now() - at).toBeLessThan(4000);
  });

  it('reads many repositories and issue numbers in linear time', () => {
    // Topic titles naming hundreds of repositories, and #N lines against them, took 7 to 20 seconds.
    const at = performance.now();
    const topics = Array.from({ length: 480 }, (_, i) => `<a> Topic: t${i} ${Array.from({ length: 300 }, (_, j) => `a/b${i * 300 + j}#1`).join(' ')}`);
    const p = parseMinutes(log(['<a> scribe: a', ...topics]))!;
    expect(p.header.repos.length).toBeLessThanOrEqual(500);
    const refs = parseMinutes(log(['<a> scribe: a', ...Array.from({ length: 480 }, (_, i) => `<a> repo+ o/zz${i}`), '<a> Topic: t', ...Array.from({ length: 3000 }, (_, i) => `<a> RESOLVED: ${Array.from({ length: 60 }, (_, j) => `zz${(i + j) % 480}#${j + 1}`).join(' ')}`)]))!;
    meetingMinutes(refs);
    expect(performance.now() - at).toBeLessThan(6000);
  });

  it('puts a topic’s own resolution in its issue’s comment, even when it names another issue', () => {
    // "close as a duplicate of #2300" under a topic about #2409 went only to #2300's comment.
    const p = parseMinutes(log(['<a> scribe: a', '<a> repo: w3c/aria', '<a> Topic: Focus order #2409', '<a> RESOLVED: close as a duplicate of #2300', '<a> ACTION: Pat to update the tests']))!;
    const m = { title: 'ARIA', minutes: meetingMinutes(p) };
    const c = issueComment(m, issuesDiscussed(m.minutes).find((x) => x.ref.number === 2409)!.ref).markdown;
    expect(c).toMatch(/Resolved: close as a duplicate of #2300/);
    expect(c).toMatch(/Action: Pat to update the tests/);
  });

  it('gives a resolution to the issue a triage came back to', () => {
    // After returning to issue 1, its resolution went to issue 2: only an issue's first link was kept.
    const p = parseMinutes(
      log([
        '<a> scribe: a',
        '<a> Topic: Triage',
        '<gb> https://github.com/w3c/aria/issues/1 -> Issue 1 One (by x)',
        '<a> RESOLVED: r one',
        '<gb> https://github.com/w3c/aria/issues/2 -> Issue 2 Two (by x)',
        '<a> RESOLVED: r two',
        '<gb> https://github.com/w3c/aria/issues/1 -> Issue 1 One (by x)',
        '<a> RESOLVED: back on one',
      ]),
    )!;
    const m = { title: 'ARIA', minutes: meetingMinutes(p) };
    const of = (n: number) => issueComment(m, issuesDiscussed(m.minutes).find((x) => x.ref.number === n)!.ref).markdown;
    expect(of(1)).toMatch(/r one[\s\S]*back on one/);
    expect(of(2)).toMatch(/r two/);
    expect(of(2)).not.toMatch(/back on one|r one/);
  });

  it('knows HTML that starts with an XML prolog or a comment, and a fragment whose paragraphs wrap', () => {
    // These were read as IRC logs from people called "p", "title" and "h1", tags and all.
    const page = '<p>Alice: hi there</p>\n<p>Bob: and you</p>';
    for (const lead of ['<?xml version="1.0" encoding="UTF-8"?>\n', '<!-- saved from url=(0040)https://www.w3.org/ -->\n']) {
      const text = `${lead}<title>Minutes</title>\n<h1>Minutes</h1>\n${page}`;
      expect(looksHtml(text)).toBe(true);
      expect(detectMinutes(text)).toBeUndefined();
    }
    expect(looksHtml('<p>Alice said that\nwe should go on\nand on.</p>\n<p>Bob agreed.</p>')).toBe(true);
    expect(htmlToText('<p>Alice said that\nwe should go on</p>')).not.toMatch(/</);
  });

  it('keeps a topic’s title as written, and loses an address only in Zakim’s link form', () => {
    // "New Issue Triage (https://…)" became "New Issue Triage (", "Review of https://…" became "Review of", and a
    // discussion linked in a topic title lost its link.
    const p = parseMinutes(log(['<a> scribe: a', '<a> Topic: Review of https://w3c.github.io/dpv/', '<a> Topic: New Issue Triage (https://tinyurl.com/x)', '<a> Topic: Ideas https://github.com/w3c/dpv/discussions/12', '<Zakim> agendum 4 -- -> Fuel https://example.org/a -- taken up [from a]']))!;
    const m = meetingMinutes(p);
    expect(m.topics.map((t) => t.title)).toEqual(['Review of https://w3c.github.io/dpv/', 'New Issue Triage (https://tinyurl.com/x)', 'Ideas https://github.com/w3c/dpv/discussions/12', 'Fuel']);
    expect(m.topics[2].refs[0]?.url).toBe('https://github.com/w3c/dpv/discussions/12');
  });

  it('counts "Pat will draft text" as a repeat of the marked "Pat to draft text"', () => {
    // After the first fix a short marked item needed exactly the same words, so both were shown.
    const found = { summary: '', useCases: [], terms: [], competencyQuestions: [], disagreements: [], openQuestions: [], decisions: ['The group will meet weekly'], actions: [{ action: 'Pat will draft text' }] };
    const merged = mergeMarked(found, { decisions: [{ text: 'Meet weekly', line: 0 }], actions: [{ text: 'Pat to draft text', line: 1 }] });
    expect(merged.decisions).toEqual(['Meet weekly']);
    expect(merged.actions).toHaveLength(1);
  });

  it('drops only joins and parts of the channel', () => {
    // "<bob> bob has left the call early" was dropped as a part.
    const events = readIrcLog(['10:00:00 <bob> bob has left the call early, FYI', '10:00:01 <bob> bob has joined #x'].join('\n'));
    expect(events.map((e) => e.text)).toEqual(['bob has left the call early, FYI']);
  });

  it('says when very long minutes were only partly read', () => {
    const p = parseMinutes(log(['<a> scribe: a', '<a> Topic: t', ...Array.from({ length: 20_100 }, (_, i) => `<a> line ${i}`)]))!;
    expect(meetingMinutes(p).cut).toBe(true);
    expect(meetingMinutes(parseMinutes(fixture('rrsagent.txt'))!).cut).toBeUndefined();
  });
});

/**
 * From the third review. Each test names what used to go wrong, so none is taken for redundant.
 */
describe('what the third review found', () => {
  const log = (lines: string[]) => lines.map((l, i) => `10:00:${String(i % 60).padStart(2, '0')} ${l}`).join('\n');

  it('gives a resolution to every issue a topic’s title names', () => {
    // "Topic: Labels #12 and #15" then "RESOLVED: close both" went only on #15.
    const m = { title: 'X', minutes: meetingMinutes(parseMinutes(log(['<a> scribe: a', '<a> repo: w3c/dpv', '<a> Topic: Labels #12 and #15', '<a> RESOLVED: close both']))!) };
    for (const n of [12, 15]) expect(issueComment(m, issuesDiscussed(m.minutes).find((x) => x.ref.number === n)!.ref).markdown).toMatch(/close both/);
  });

  it('keeps found decisions that differ from a short marked one', () => {
    // A short marked item swallowed different found ones that shared its words.
    const cases: [string, string][] = [
      ['Pat to review PR', 'Pat to review the privacy section'],
      ['Publish DPV 2.1', 'Publish DPV primer as a Note'],
      ['Publish DPV 2.1', 'Do not publish DPV 2.2 yet'],
      ['close #12', 'Close issue 15'],
      ['Adopt proposal A', 'The group did not adopt proposal B'],
      ['Approved', 'Charter approved'],
    ];
    for (const [marked, found] of cases) {
      const merged = mergeMarked({ summary: '', useCases: [], terms: [], competencyQuestions: [], disagreements: [], openQuestions: [], decisions: [found], actions: [] }, { decisions: [{ text: marked, line: 0 }], actions: [] });
      expect(merged.decisions, `${marked} / ${found}`).toEqual([marked, found]);
    }
  });

  it('still reads pasted scribe text that holds some markup as W3C minutes', () => {
    // Two lines of <div> made pasted minutes count as an HTML fragment, so they weren't read as minutes.
    expect(detectMinutes(['Topic: markup', '<div>one</div>', '<div>two</div>', 'RESOLVED: use divs', 'ACTION: Bo to write it up', 'present+ Bo'].join('\n'))).toBe('scribe-text');
  });

  it('keeps a stamped line from someone whose nick is a tag name', () => {
    // "<li> I would write <b>bold</b>" from a person called li was dropped as HTML.
    expect(readIrcLog('10:00:02 <li> I would write <b>bold</b>').map((e) => e.text)).toEqual(['I would write <b>bold</b>']);
  });

  it('marks a cut only when something was left out', () => {
    // Exactly 20,000 lines and a trailing newline were said to be cut.
    const lines = Array.from({ length: 19_998 }, (_, i) => `10:00:00 <a> line ${i}`);
    expect(meetingMinutes(parseMinutes(`${log(['<a> scribe: a', '<a> Topic: t'])}\n${lines.join('\n')}\n`)!).cut).toBeUndefined();
  });
});

describe('what the fourth review found', () => {
  const merge = (marked: string, found: string) => mergeMarked({ summary: '', useCases: [], terms: [], competencyQuestions: [], disagreements: [], openQuestions: [], decisions: [found], actions: [] }, { decisions: [{ text: marked, line: 0 }], actions: [] }).decisions;
  it('merges a found item that is the marked one word for word, however short', () => {
    // "Approved" and "Ship it" were shown twice.
    expect(merge('Approved', 'approved.')).toEqual(['Approved']);
    expect(merge('Ship it', 'Ship it')).toEqual(['Ship it']);
  });
  it('tells versions, times and lettered proposals apart', () => {
    // "Publish DPV 2.2" was taken for a repeat of "Publish DPV 2.1", and "proposal B" of "proposal A".
    expect(merge('Publish DPV 2.1', 'Publish DPV 2.2')).toHaveLength(2);
    expect(merge('Meet at 15:00', 'Meet at 16:00')).toHaveLength(2);
    expect(merge('Adopt proposal A', 'Adopt proposal B')).toHaveLength(2);
  });
  it('does not take unstamped markup for a log', () => {
    // "<p>Alice said <em>this</em>" lines were read as a log from someone called p.
    expect(detectMinutes('<p>Alice said <em>this</em>\n<li><a href="#x">Agenda</a>\n<p>Bob: fine')).toBeUndefined();
  });
});

describe('who took part, when nobody typed present+', () => {
  it('lists the call’s speakers, then each other nick, once, leaving out bots, Concord and nicks that are a speaker', () => {
    expect(
      tookPart(
        ['Rosa Lind', 'Ken Ito', 'Notes', 'Unknown', 'Concord co-facilitator', 'Rosa Lind', 'Zoë Brandt'],
        ['rosa', 'lind_', 'kenito', 'zoe', 'Zakim', 'RRSAgent', 'concord', 'concord_', 'harsh', 'harsh_', '@mei'],
        { speakers: ['Concord co-facilitator'], nicks: ['concord'] },
      ),
    ).toEqual(['Rosa Lind', 'Ken Ito', 'Zoë Brandt', 'harsh', 'mei']);
    expect(tookPart([], [])).toEqual([]);
  });

  it('leaves out the call’s bot and Concord by their actual names only, and a middle name is someone else', () => {
    // A renamed call bot used to be listed, a person nicked "concordance" left out, and "lee" taken as Alice Lee Smith.
    expect(tookPart(['Minutes helper', 'Alice Lee Smith', 'Concord Ito'], ['lee', 'alice', 'smith', 'concordance', 'scribebot', 'scribebot_'], { speakers: ['Minutes helper'], nicks: ['scribebot'] })).toEqual([
      'Alice Lee Smith',
      'Concord Ito',
      'lee',
      'concordance',
    ]);
    // Someone nicked concord, when Concord's own nick is another.
    expect(tookPart(['Ana Ruiz'], ['concord', 'scribebot'], { nicks: ['scribebot'] })).toEqual(['Ana Ruiz', 'concord']);
  });

  it('doesn’t take who took part as everyone there: an action can still go to someone who never spoke', () => {
    // Owners used to be checked against the took-part list, so "Pat to draft" lost its owner when Pat was silent.
    const lines = [{ speaker: 'ana', text: 'Pat to draft the berth list', mark: 'action' as const }];
    const header = { repos: [], chairs: [], scribes: [], present: ['Ana Ruiz'] };
    expect(minutedItems(lines, { ...header, presentFrom: 'took-part' }).actions[0]).toMatchObject({ owner: 'Pat' });
    expect(minutedItems(lines, header).actions[0].owner).toBeUndefined();
  });
});
