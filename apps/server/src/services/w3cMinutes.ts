import {
  NOTES_SPEAKER,
  type IssueRef,
  type LineMark,
  type MeetingAnalysis,
  type MeetingMinutes,
  type MinutedAction,
  type MinutedItem,
  type MinutesTopic,
  type TranscriptLine,
} from '@concord/shared';

/**
 * Minutes written the W3C way, read as the scribe wrote them: no AI. The conventions are scribe.perl's
 * (https://w3c.github.io/scribe2/scribedoc.html), which RRSAgent uses to make W3C's minutes from an IRC log:
 * Topic:, RESOLVED:, ACTION:, Issue:, Chair:, Scribe:, present+, s/old/new/ and the rest.
 *
 * Four shapes are read: an IRC log (RRSAgent's text log and other clients' logs), a scribe's notes typed in an
 * editor, and the HTML scribe.perl makes (as groups such as the DPVCG publish). Anything else is not W3C style and
 * is left to meetings.parseTranscript, so ordinary minutes read exactly as before.
 *
 * Pure: no I/O, and nothing from meetings.ts.
 */

export type MinutesHeader = Pick<MeetingMinutes, 'format' | 'chairs' | 'scribes' | 'present' | 'regrets' | 'agendaUrl' | 'previousUrl' | 'repos' | 'minutesUrl' | 'cut'>;
export interface ParsedMinutes {
  lines: TranscriptLine[];
  header: MinutesHeader;
  title?: string;
  heldOn?: string;
}

/* ------------------------------------------------------------------------ */
/* IRC logs                                                                  */
/* ------------------------------------------------------------------------ */

export interface IrcEvent {
  t?: number;
  nick: string;
  text: string;
}

/** What is read at most: real minutes are far smaller, and every rule below stays linear within these. */
const MAX_LINES = 20_000;
const MAX_LINE = 4_000;
const MAX_NAMES = 500;
const MAX_EDITS = 500;
/** Characters the s///, i/// and v/// corrections may look through in all, before the rest are left undone. */
const EDIT_BUDGET = 40_000_000;
/** Whether anything but blank lines comes after the lines that are read. */
function beyondLines(raw: string): boolean {
  let at = -1;
  for (let n = 0; n < MAX_LINES; n++) {
    at = raw.indexOf('\n', at + 1);
    if (at < 0) return false;
  }
  return /\S/.test(raw.slice(at + 1));
}
const linesOf = (raw: string) => raw.replace(/\r\n?/g, '\n').split('\n', MAX_LINES).map((l) => (l.length > MAX_LINE ? l.slice(0, MAX_LINE) : l));

// A timestamp before the line, in the forms scribe.perl knows: RRSAgent's 20:41:27, mIRC's [19:35], irssi's ISO
// 2003-12-18T15:27:21-0500Z, Bip's 27-02-2020 15:04:33, IRCCloud's [2020-07-21 17:28:44], Quassel's [01.02.2020 10:00 pm].
const STAMP = /^(?:\[[\d.\-/ ]*?(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm)?\]|(?:\d{4}-\d{2}-\d{2}T)?(\d{1,2}):(\d{2})(?::(\d{2}))?(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2}Z?)?|\d{2}-\d{2}-\d{4}\s+(\d{2}):(\d{2}):(\d{2}))\s+/i;
const SAYS = /^<([^>\s]{1,40})>\s?(.*)$/;
const BIP = /^<\s+([^!\s]{1,40})![^:\s]*:\s?(.*)$/;
const BERT = /^(\S{1,40})\s+\|\s?(.*)$/;
// A line the IRC client wrote itself (joins, parts, nick changes, modes) or someone's /me: off the record either way.
const NOISE = /^(?:\*{1,4}\s|-!-|-->|<--|<-|->|→|⇐|←|—|-\*-|===?\s|\*\s|«)/;

function stampOf(line: string): { rest: string; t?: number } {
  const m = STAMP.exec(line);
  if (!m) return { rest: line };
  const [h, min, s] = m[1] !== undefined ? [m[1], m[2], m[3]] : m[5] !== undefined ? [m[5], m[6], m[7]] : [m[8], m[9], m[10]];
  let hours = Number(h);
  if (m[4]) hours = (hours % 12) + (m[4].toLowerCase() === 'pm' ? 12 : 0);
  return { rest: line.slice(m[0].length), t: hours * 3600 + Number(min) * 60 + Number(s ?? 0) };
}

/** One line of a log, if it is someone saying something (true), the client's own noise (false), or not a log line. */
function logLine(raw: string): { nick: string; text: string; t?: number } | false | undefined {
  const { rest, t } = stampOf(raw.trimEnd().replace(/^\s+/, ''));
  const said = SAYS.exec(rest) ?? BIP.exec(rest);
  // "<p>Alice: hi</p>" is HTML, not someone called p.
  if (said && t === undefined && HTML_TAGS.has(said[1].toLowerCase()) && new RegExp(`</${said[1]}\\s*>\\s*$`, 'i').test(said[2])) return undefined;
  if (said) {
    // RRSAgent logs joins and parts as the person saying so: "<pkra> pkra has joined #aria".
    const joined = /^(\S+) has (?:(?:joined|left) #|quit\b)/i.exec(said[2]);
    if (joined && nickKey(joined[1]) === nickKey(said[1])) return false;
    return { nick: said[1], text: said[2], t };
  }
  if (t !== undefined) {
    const bert = BERT.exec(rest);
    if (bert && !/^[«*]|^-->$|^<--$/.test(bert[1])) return { nick: bert[1], text: bert[2], t };
  }
  if (NOISE.test(rest) || (t !== undefined && /^(?:\S+ (?:has joined|has left|has quit|joined|quit|left)|Joined channel|Topic for|Mode\b)/i.test(rest))) return false;
  return undefined;
}

/** What people said in an IRC log, in order, without the client's own lines or anyone's /me. */
export function readIrcLog(raw: string): IrcEvent[] {
  const out: IrcEvent[] = [];
  let first: number | undefined;
  let last: number | undefined;
  let day = 0;
  for (const line of linesOf(raw)) {
    if (!line.trim()) continue;
    const l = logLine(line);
    if (l === false) continue;
    if (l === undefined) {
      // mIRC breaks a long line for display, and the rest starts with a space: join it back.
      if (/^\s/.test(line) && out.length) out[out.length - 1].text += ` ${line.trim()}`;
      continue;
    }
    let t: number | undefined;
    if (l.t !== undefined) {
      if (last !== undefined && l.t + day < last - 6 * 3600) day += 86_400;
      const abs = l.t + day;
      first ??= abs;
      last = abs;
      t = abs - first;
    }
    out.push({ nick: l.nick, text: l.text, ...(t === undefined ? {} : { t }) });
  }
  return out;
}

/* ------------------------------------------------------------------------ */
/* Detection                                                                 */
/* ------------------------------------------------------------------------ */

const TAG_LINE = /^\s*(?:<!--|<!doctype\b|<\?xml\b|<\/?(?:html|head|body|style|script|p|div|h[1-6]|section|main|article|header|footer|nav|ul|ol|li|dl|dt|dd|table|tr|td|th|pre|blockquote|span|a|br|hr|meta|link|title|img|em|strong|cite)\b[^<>]*>)/i;
/**
 * Whether the text is an HTML page: it starts as one, or most of its lines start with a tag. A log or a transcript
 * where someone mentions </p> is not.
 */
export function looksHtml(raw: string): boolean {
  const start = raw.slice(0, 50_000);
  // A BOM, an XML prolog and comments may come first ("<!-- saved from url=… -->").
  const lead = start.replace(/^\uFEFF/, '').replace(/^(?:\s*<\?xml\b[^<>]*>|\s*<!--[^]*?-->)*/i, '');
  if (/^\s*(?:<!doctype html|<html[\s>]|<head[\s>]|<body[\s>])/i.test(lead)) return true;
  const lines = start.split('\n', 200).filter((l) => l.trim());
  if (!lines.length) return false;
  const closes = start.match(/<\/(?:p|div|h[1-6]|li|section|title)\s*>/gi)?.length ?? 0;
  if (!closes) return false;
  if (lines.filter((l) => TAG_LINE.test(l)).length >= 0.6 * lines.length) return true;
  // A pasted fragment whose paragraphs wrap: it starts with a tag, has several block ends, hardly anyone speaks as in
  // a log, and it isn't scribe text that happens to hold some markup.
  if (!TAG_LINE.test(lines[0]) || closes < 2) return false;
  const markers = new Set(lines.flatMap((l) => MARKERS.filter(([, re]) => re.test(l.trim())).map(([name]) => name)));
  return markers.size < 2 && lines.filter((l) => logKind(l) === 'said').length < 0.3 * lines.length;
}

/** A line as detection counts it: someone speaking, the log's own lines (stamped, or a join), or not a log line. */
function logKind(line: string): 'said' | 'log' | undefined {
  const l = logLine(line);
  // "<p>Alice said <em>this</em>" unstamped is markup, not someone called p.
  if (l) return l.t === undefined && HTML_TAGS.has(l.nick.toLowerCase()) ? undefined : 'said';
  if (l === false && (stampOf(line.trim()).t !== undefined || SAYS.test(line.trim()))) return 'log';
  return undefined;
}

/** Markers only W3C-style minutes use. Ordinary minutes often say "Action:" or "Decisions:", so those don't count. */
const MARKERS: [string, RegExp][] = [
  ['topic', /^(?:sub)?topic\s*:/i],
  ['resolved', /^(?:resolved|resolution)\s*:/i],
  ['proposed', /^(?:proposed|proposal)\s*:/i],
  ['scribenick', /^scribe\s*nick\s*:/i],
  ['repo', /^(?:repo|repos|repository|repositories)\s*[:+-]/i],
  ['plus', /^(?:present|regrets|scribe|chair)\s*[+-]/i],
  ['agendum', /^agendum\s+\d+/i],
  ['continued', /^(?:\.\.\.|…)\s?\S/],
];

/** Which W3C shape the text has, or undefined when it isn't W3C style. */
export function detectMinutes(raw: string): MeetingMinutes['format'] | undefined {
  const text = raw.replace(/^\uFEFF/, '');
  if (looksHtml(text)) {
    if (/\bid=["']?meeting\b|\bclass=["']?meeting\b|StyleSheets\/scribe2|minutes-style/i.test(text)) return 'scribe-html';
    const classes = new Set((text.match(/\bclass=["']?(?:phone|summary|action|resolution|irc|bot)\b/gi) ?? []).map((c) => c.replace(/.*=["']?/, '').toLowerCase()));
    return classes.size >= 3 ? 'scribe-html' : undefined;
  }
  const lines = linesOf(text).filter((l) => l.trim());
  const head = lines.slice(0, 60).map(logKind);
  if (head.length >= 2 && head.includes('said') && head.filter(Boolean).length >= 0.6 * head.length) return 'irc-log';
  const found = new Set<string>();
  for (const l of lines) for (const [name, re] of MARKERS) if (re.test(l.trim())) found.add(name);
  return found.size >= 2 ? 'scribe-text' : undefined;
}

/* ------------------------------------------------------------------------ */
/* scribe.perl HTML                                                          */
/* ------------------------------------------------------------------------ */

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', rarr: '→', larr: '←' };
const decode = (s: string) =>
  s.replace(/&(#x[\da-f]{1,8}|#\d{1,8}|[a-z]{1,10});/gi, (all, e: string) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : all;
    }
    return ENTITIES[e.toLowerCase()] ?? all;
  });
const attr = (attrs: string, name: string) => new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(attrs)?.slice(1).find((x) => x !== undefined);

// HTML is read with linear scans only: every tag pattern stops at the next "<", and an element's end is found by
// searching on from its start, so a page with thousands of unclosed tags can't make the server work for minutes.
const TAG = /<[^<>]*>/g;
const stripTags = (html: string) => html.replace(TAG, '');

function closeTag(html: string, tag: string, from: number): { start: number; end: number } | undefined {
  const re = new RegExp(`</${tag}\\s*>`, 'gi');
  re.lastIndex = from;
  const m = re.exec(html);
  return m ? { start: m.index, end: m.index + m[0].length } : undefined;
}

/** The content of the first <tag …> whose attributes pass `attrs`, to its </tag>, or to the end when it is never closed. */
function element(html: string, tag: string, attrs?: RegExp): string | undefined {
  const re = new RegExp(`<${tag}\\b([^<>]*)>`, 'gi');
  for (let m = re.exec(html); m; m = re.exec(html)) {
    if (attrs && !attrs.test(m[1])) continue;
    const inner = m.index + m[0].length;
    return html.slice(inner, closeTag(html, tag, inner)?.start ?? html.length);
  }
  return undefined;
}

/** The HTML without these elements and what they hold. */
function withoutElements(html: string, tags: string[]): string {
  const re = new RegExp(`<(${tags.join('|')})\\b[^<>]*>`, 'gi');
  let out = '';
  let at = 0;
  for (;;) {
    re.lastIndex = at;
    const m = re.exec(html);
    if (!m) break;
    out += html.slice(at, m.index);
    at = closeTag(html, m[1], re.lastIndex)?.end ?? html.length;
  }
  return out + html.slice(at);
}

type LinkPart = string | { attrs: string; inner: string };
/** The HTML as text and links, in order: each <a …> holds what comes before its </a> or the next <a>. */
function linkParts(html: string): LinkPart[] {
  const parts = html.split(/(<a\b[^<>]*>|<\/a\s*>)/i);
  const out: LinkPart[] = [];
  let open: { attrs: string; inner: string } | undefined;
  parts.forEach((p, i) => {
    if (i % 2 === 0) {
      if (open) open.inner += p;
      else out.push(p);
      return;
    }
    if (open) out.push(open);
    open = /^<\/a/i.test(p) ? undefined : { attrs: /^<a\b([^<>]*)>$/i.exec(p)?.[1] ?? '', inner: '' };
  });
  if (open) out.push(open);
  return out;
}

/** A discussion's address is kept whole: GitHub doesn't send /issues/N to a discussion. */
const GH_ISSUE = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/(\d+)\b/;

function linkText(attrs: string, inner: string): string {
  const href = decode(attr(attrs, 'href') ?? '');
  const shown = decode(stripTags(inner)).trim();
  const issue = GH_ISSUE.exec(href);
  if (issue) return /^(?:issue|pull request|pr|action)\s+\d+$/i.test(shown) || /^#\d+$/.test(shown) ? `${issue[1]}#${issue[2]}` : `${shown} (${issue[1]}#${issue[2]})`;
  if (!/^https?:/i.test(href)) return shown;
  if (!shown || shown.replace(/^https?:\/\//, '').replace(/\/$/, '') === href.replace(/^https?:\/\//, '').replace(/\/$/, '') || /^https?:/.test(shown)) return href;
  return `${shown} (${href})`;
}

/** An element's text: links kept (an issue's as owner/repo#N, others as their address), other markup dropped. */
function inline(html: string): string {
  return linkParts(html.replace(/<br\s*\/?>/gi, ' ').replace(/<wbr\s*\/?>/gi, ''))
    .map((p) => (typeof p === 'string' ? decode(stripTags(p)) : linkText(p.attrs, p.inner)))
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Any HTML as plain text, one line per block: for HTML that isn't scribe.perl's, before the ordinary reading. */
export function htmlToText(html: string): string {
  const body = element(html, 'body') ?? html;
  return decode(
    stripTags(
      withoutElements(body, ['script', 'style', 'head', 'noscript', 'template'])
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(?:p|div|h[1-6]|li|dt|dd|tr|section|article|blockquote|pre)\s*>/gi, '\n'),
    ),
  )
    .split('\n')
    .map((l) => l.replace(/[ \t\u00a0]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

/** The page's paragraphs, headings and verbatim blocks in order. A block ends at its close tag or the next block. */
function blocksOf(main: string): { tag: string; attrs: string; inner: string }[] {
  const out: { tag: string; attrs: string; inner: string }[] = [];
  let open: { tag: string; attrs: string; at: number } | undefined;
  for (const m of main.matchAll(/<(\/?)(h[1-6]|p|pre)\b([^<>]*)>/gi)) {
    const tag = m[2].toLowerCase();
    if (m[1]) {
      if (open?.tag === tag) out.push({ tag, attrs: open.attrs, inner: main.slice(open.at, m.index) });
      if (open?.tag === tag) open = undefined;
      continue;
    }
    if (open) out.push({ tag: open.tag, attrs: open.attrs, inner: main.slice(open.at, m.index) });
    open = { tag, attrs: m[3], at: m.index + m[0].length };
  }
  if (open) out.push({ tag: open.tag, attrs: open.attrs, inner: main.slice(open.at) });
  return out;
}

/**
 * scribe.perl's HTML as the scribe's own lines ("Topic: …", "Mike: …", "RESOLUTION: …"), so it is read by the
 * same rules as a log. undefined when it isn't scribe.perl's (too few of its blocks).
 */
export function scribeHtmlLines(html: string): string[] | undefined {
  const out: string[] = [];
  const header = element(html, 'header') ?? html.split(/<main\b/i, 1)[0];
  const h1 = element(header, 'h1');
  if (h1) {
    const title = inline(h1.replace(/&ndash;\s*DRAFT\s*&ndash;|–\s*DRAFT\s*–|-\s*DRAFT\s*-/i, '')).replace(/^\(MEETING TITLE\)$/i, '');
    if (title) out.push(`Meeting: ${title}`);
  }
  const date = element(header, 'h2');
  if (date && inline(date)) out.push(`Date: ${inline(date)}`);
  const links = element(html, 'nav', /\bid=["']?links\b/i) ?? '';
  for (const a of linkParts(links)) {
    if (typeof a === 'string') continue;
    const href = decode(attr(a.attrs, 'href') ?? '');
    const label = `${attr(a.inner, 'title') ?? ''} ${attr(a.inner, 'alt') ?? ''} ${inline(a.inner)}`.toLowerCase();
    if (!/^https?:/i.test(href)) continue;
    if (/agenda/.test(label)) out.push(`Agenda: ${href}`);
    else if (/previous/.test(label)) out.push(`Previous meeting: ${href}`);
  }
  // <dt>Present</dt><dd>names</dd>: each part runs to the next <dt> or <dd>.
  const people = (element(html, 'div', /\bid=["']?attendees\b/i) ?? '').slice(0, 100_000).split(/<(dt|dd)\b[^<>]*>/i);
  for (let i = 1; i + 2 < people.length; i += 2) {
    if (people[i].toLowerCase() !== 'dt' || people[i + 2]?.toLowerCase() !== 'dd') continue;
    const what = inline(people[i + 1]).toLowerCase();
    const who = inline(people[i + 3] ?? '');
    if (!who || who === '-') continue;
    const key = /^present/.test(what) ? 'Present' : /^regrets/.test(what) ? 'Regrets' : /^chair/.test(what) ? 'Chair' : /^scribe/.test(what) ? 'Scribe' : undefined;
    if (key) out.push(`${key}: ${who}`);
  }
  const main = element(html, 'main') ?? (() => {
    const at = /<div\b[^<>]*\bid=["']?meeting\b[^<>]*>/i.exec(html);
    return at ? html.slice(at.index + at[0].length) : '';
  })();
  let blocks = 0;
  for (const b of blocksOf(main)) {
    if (out.length > MAX_LINES) break;
    const tag = b.tag;
    const cls = (attr(b.attrs, 'class') ?? '').toLowerCase();
    let inner = b.inner.length > MAX_LINE * 4 ? b.inner.slice(0, MAX_LINE * 4) : b.inner;
    if (tag === 'h2' && /meeting minutes/i.test(inline(inner))) continue;
    blocks++;
    if (tag === 'h3' || tag === 'h1' || tag === 'h2') {
      out.push(`Topic: ${inline(inner)}`);
      continue;
    }
    if (tag === 'h4' || tag === 'h5' || tag === 'h6') {
      out.push(`Subtopic: ${inline(inner)}`);
      continue;
    }
    if (tag === 'pre') {
      out.push('```', ...decode(stripTags(inner)).split('\n'), '```');
      continue;
    }
    const cite = /^\s*<cite\b[^<>]*>([^<]*(?:<(?!\/cite)[^<]*)*)<\/cite>\s*/i.exec(inner);
    if (cite) inner = inner.slice(cite[0].length);
    const who = cite ? inline(cite[1]) : '';
    // Continuation lines inside one paragraph: "… more" after a line break.
    const text = inline(inner.replace(/<span\b[^<>]*class=["']?cont\b[^<>]*>[^<]*<\/span>/gi, ' ')).slice(0, MAX_LINE);
    if (!text && !who) continue;
    if (/\baction\b/.test(cls)) out.push(`ACTION: ${text.replace(/^ACTION:\s*/i, '')}`);
    else if (/\bresolution\b/.test(cls)) out.push(`RESOLUTION: ${text.replace(/^(?:RESOLUTION|RESOLVED):\s*/i, '')}`);
    else if (/\bissue\b/.test(cls)) out.push(`ISSUE: ${text.replace(/^ISSUE:\s*/i, '')}`);
    else if (/^<.+>$/.test(who)) out.push(`${who} ${text}`);
    else if (who) out.push(`${who.replace(/:$/, '')}: ${text}`);
    // A summary the scribe wrote: kept as written, unless it is one of the header lines groups add by hand.
    // (scribe.perl leaves PROPOSED: as a summary: it is still a proposal.)
    else out.push(HEADER_LINE.test(text) || /^(?:proposed|proposal)\s*:/i.test(text) ? text : `\\${text}`);
  }
  return blocks >= 5 || (blocks >= 1 && /StyleSheets\/scribe2/i.test(html)) ? out : undefined;
}

/* ------------------------------------------------------------------------ */
/* The scribe's conventions                                                  */
/* ------------------------------------------------------------------------ */

const HTML_TAGS = new Set('a abbr b blockquote body br cite code dd div dl dt em h1 h2 h3 h4 h5 h6 head header hr html i img li link main meta nav ol p pre script section span strong style table td th title tr ul'.split(' '));
const BOTS = new Set(['zakim', 'rrsagent', 'agendabot', 'trackbot', 'gb', 'ghurlbot', 'github-bot', 'rssagent', 'logbot', 'chanserv', 'nickserv', 'concord']);
const GH_BOTS = new Set(['gb', 'ghurlbot', 'github-bot']);
/** Header lines: who chaired, scribed and came, links, repositories. Read wherever they appear. */
const HEADER_LINE = /^(?:meeting|date|chairs?|scribe\s*nick|scribes?|present|regrets|agenda|previous\s+(?:meeting|minutes)|next\s+meeting|persistent\s+id\s+for\s+(?:the\s+)?(?:current\s+)?minutes|repo|repos|repository|repositories)\s*(?:[:+-]|$)/i;
/** Lines meant for the bots or the speaker queue, which minutes leave out. */
const FOR_BOTS = /^(?:q[+\-?]|qq\+|q\s*[+-]\s|ack(?:\s+[^\s,]+)?\s*$|agenda[+\-?]|agendum\b|take up (?:agendum|item)\b|next agend(?:um|a item)|zakim\s*[,:]|rrsagent\s*[,:]|agendabot\s*[,:]|gb\s*[,:]|ghurlbot\s*[,:]|trackbot\s*[,:]|github-bot\s*[,:]|close\s+(?:[\w.-]+\/)?[\w.-]*#\d+|reopen\s+(?:[\w.-]+\/)?[\w.-]*#\d+|(?:note|comment)\s+\S*#\d+\b|\S*#\d+\s+(?:note|comment)\s*:|scribeoptions\s*:|namedanchorhere\s*:|list\s+(?:open|closed|all|my)\b)/i;
/** "Name: text" labels that are not people. */
const NOT_SPEAKERS = new Set(['note', 'notes', 'hint', 'example', 'examples', 'see', 'link', 'links', 'url', 'slides', 'slide', 'doc', 'document', 'ref', 'reference', 'related', 'background', 'context', 'update', 'updates', 'status', 'item', 'question', 'answer', 'summary', 'proposal', 'minutes', 'meeting minutes', 'agenda item', 'next steps', 'outcome', 'conclusion', 'tl;dr', 'tldr', 'fyi', 'ps', 'nb', 'todo', 'eta', 'aob', 'recording', 'slideset', 'log', 'irc']);
const NAME_PARTICLES = new Set(['de', 'da', 'di', 'del', 'van', 'von', 'der', 'den', 'la', 'le', 'al', 'el', 'bin', 'dos', 'das', 'ter']);
const SPOKE = /^([\p{L}\d_][\p{L}\p{N}_.'’\-]{0,40}(?:\s+[\p{L}][\p{L}\p{N}_.'’\-]{0,40}){0,3})\s*:\s+(\S.*)$/u;
const CONTINUED = /^(?:\.\.\.|…)\s?/;

/** The nick as scribe.perl compares it: underscores a client added at the end don't count. */
const nickKey = (nick: string) => nick.toLowerCase().replace(/_+$/, '').replace(/^@/, '');

/**
 * Who took part, for minutes where nobody typed present+: the names heard on the call, then each other nick that typed
 * in the channel (not a bot, not Concord). A nick that is a speaker's first name, last name or whole name run together
 * ("rosa", "lind", "rosalind", "rosa_lind") is that speaker, not someone else; a middle name isn't. `not` names the
 * call's own bot and Concord's nick exactly (a custom bot name, a nick other than concord), so nobody else is left out
 * for sounding like them.
 */
export function tookPart(speakers: string[], nicks: string[], not: { speakers?: string[]; nicks?: string[] } = {}): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const forms = new Set<string>();
  const flat = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^\p{L}\p{N}]+/gu, '');
  const notSpeakers = new Set(['notes', 'unknown', ...(not.speakers ?? []).map((n) => n.trim().toLowerCase())]);
  const notNicks = new Set((not.nicks ?? []).map(nickKey));
  for (const raw of speakers) {
    const name = raw.trim().replace(/\s+/g, ' ');
    if (!name || notSpeakers.has(name.toLowerCase()) || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    out.push(name);
    forms.add(flat(name));
    const parts = name.split(' ');
    for (const part of parts.length > 1 ? [parts[0], parts[parts.length - 1]] : []) if (flat(part).length >= 2) forms.add(flat(part));
  }
  for (const nick of nicks) {
    const key = nickKey(nick);
    // Concord by its configured nick only: someone else may be called concord when Concord isn't.
    if (!key || (BOTS.has(key) && key !== 'concord') || notNicks.has(key) || forms.has(flat(key))) continue;
    forms.add(flat(key));
    out.push(key);
  }
  return out;
}

/**
 * Whether a line typed in a channel says someone else is scribing now: "scribe: harsh", "scribenick: harsh",
 * "scribe+ harsh", or a bare "scribe+" from them. The nick of the new scribe, or undefined. Concord itself
 * (`self`, and "concord") is never the answer: those are Concord's own commands, or someone giving it the job.
 */
export function scribeCommand(text: string, nick: string, self: string[] = []): string | undefined {
  const t = text.trim();
  const named = /^scribe\s*(?:nick)?\s*:\s*([^\s,]+)/i.exec(t) ?? /^scribe\s*\+\s*([^\s,]+)/i.exec(t);
  const who = named ? named[1] : /^scribe\s*\+\s*$/i.test(t) ? nick : undefined;
  if (!who || who === '*') return undefined;
  const ours = new Set(['concord', ...self].map(nickKey));
  if (ours.has(nickKey(who))) return undefined;
  // Only a nick: anything else ("scribe: RESOLVED:") is taken as the person who typed it scribing.
  const nickLike = (n: string) => /^[A-Za-z\[\]\\`_^{|}][A-Za-z0-9\[\]\\`_^{|}-]{0,39}$/.test(n);
  return nickLike(who) ? who : nickLike(nick) ? nick : 'someone';
}

function speakerLabel(label: string) {
  const l = label.trim();
  if (NOT_SPEAKERS.has(l.toLowerCase())) return undefined;
  const words = l.split(/\s+/);
  if (words.length === 1) return l;
  return words.every((w, i) => /^[\p{Lu}\p{Lo}]/u.test(w) || (i > 0 && NAME_PARTICLES.has(w))) ? l : undefined;
}

/** "a, b and c" as names, without the "=Real Name" part. */
function namesIn(list: string): { nick: string; name: string }[] {
  return list
    .split(/\s*(?:,|;|\band\b|&)\s*/)
    .map((x) => x.trim().replace(/^["']|["']$/g, ''))
    .filter((x) => x && x !== '-')
    .map((x) => {
      const m = /^([^=/]+?)\s*[=/]\s*(.+)$/.exec(x);
      return m ? { nick: m[1].trim(), name: m[2].trim() } : { nick: x, name: x };
    });
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
/** A day as minutes write it ("19 NOV 2025", "05 Dec 2002", "December 16, 2026", "2026-12-16"), as YYYY-MM-DD. */
export function minutesDay(text: string): string | undefined {
  const iso = /\b(\d{4})-(\d{2})-(\d{2})\b/.exec(text);
  const ymd = (y: number, m: number, d: number) => {
    const s = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    return new Date(`${s}T00:00:00Z`).toJSON()?.slice(0, 10) === s ? s : undefined;
  };
  if (iso) return ymd(+iso[1], +iso[2], +iso[3]);
  const month = (w: string) => MONTHS.indexOf(w.slice(0, 3).toLowerCase()) + 1;
  const dmy = /\b(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})\b/.exec(text);
  if (dmy && month(dmy[2])) return ymd(+dmy[3], month(dmy[2]), +dmy[1]);
  const mdy = /\b([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/.exec(text);
  if (mdy && month(mdy[1])) return ymd(+mdy[3], month(mdy[1]), +mdy[2]);
  return undefined;
}

/** The day in an address: W3C's /2026/12/16-dpvcg-minutes and DPVCG's meeting-2026-12-16. */
export function dayFromUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const w3c = /\/(\d{4})\/(\d{2})\/(\d{2})-/.exec(url);
  if (w3c) return minutesDay(`${w3c[1]}-${w3c[2]}-${w3c[3]}`);
  const named = /(\d{4}-\d{2}-\d{2})/.exec(url);
  return named ? minutesDay(named[1]) : undefined;
}

/** A repository as the minutes name it ("w3c/dpv", "dpv", "https://github.com/w3c/dpv"), as owner/name. */
function repoName(text: string, owner: string): string | undefined {
  const t = text.trim().replace(/\.git$/, '').replace(/\/$/, '');
  const url = /^https?:\/\/github\.com\/([\w.-]+)\/([\w.-]+)/i.exec(t);
  if (url) return `${url[1]}/${url[2]}`;
  if (/^https?:/i.test(t)) return undefined;
  const full = /^([\w.-]+)\/([\w.-]+)$/.exec(t);
  if (full) return `${full[1]}/${full[2]}`;
  return /^[\w.-]+$/.test(t) ? `${owner}/${t}` : undefined;
}

/** The GitHub issues and pull requests a line points to. A bare #123 needs a repository the minutes named. */
export function issueRefs(text: string, repos: string[]): IssueRef[] {
  const out: IssueRef[] = [];
  const seen = new Set<string>();
  const add = (repo: string, n: string, kind = 'issues') => {
    const number = Number(n);
    const key = `${repo.toLowerCase()}#${number}`;
    if (!number || seen.has(key) || out.length >= 50) return;
    seen.add(key);
    out.push({ repo, number, url: `https://github.com/${repo}/${kind}/${number}` });
  };
  const last = repos.at(-1);
  let byName: Map<string, string> | undefined;
  const ownerOf = (name: string) => {
    if (!byName) {
      byName = new Map();
      for (const r of repos) {
        const n = r.split('/')[1]?.toLowerCase();
        if (n && !byName.has(n)) byName.set(n, r);
      }
    }
    return byName.get(name.toLowerCase()) ?? `${last?.split('/')[0] ?? 'w3c'}/${name}`;
  };
  let rest = text.replace(/https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(issues|pull|discussions)\/(\d+)[^\s)]*/gi, (_, repo: string, kind: string, n: string) => {
    add(repo, n, kind.toLowerCase());
    return ' ';
  });
  rest = rest.replace(/https?:\/\/\S+/g, ' ');
  rest = rest.replace(/(?<![\w/.:#-])([\w.-]+)\/([\w.-]+)#(\d+)\b/g, (_, owner: string, name: string, n: string) => {
    add(`${owner}/${name}`, n);
    return ' ';
  });
  rest = rest.replace(/(?<![\w/.:#-])([A-Za-z][\w.-]*)#(\d+)\b/g, (_, name: string, n: string) => {
    add(ownerOf(name), n);
    return ' ';
  });
  if (last) for (const m of rest.matchAll(/(?<![\w/.:&-])#(\d+)\b/g)) add(last, m[1]);
  return out;
}

/** An ACTION's owner and due date, from "Frank to …", "action Ann: …", DPVCG's "… - Harsh" and gb's "… - due 3 June". */
export function parseAction(text: string, people: string[]): { text: string; owner?: string; due?: string } {
  let t = text.replace(/\s+/g, ' ').trim().slice(0, 2000);
  let due: string | undefined;
  // Only gb's own forms are cut from the text: "… - due 3 June", "…, due Friday", "… (due 3 June)". "the reviews due before CR" stays.
  const dueAt = /(?:\s[-–—]\s?|\s?,\s?|\s?\(\s?)due(?::\s?|\s)([^()]{1,40}?)\)?\.?$/i.exec(t);
  if (dueAt) {
    due = dueAt[1].trim();
    t = t.slice(0, dueAt.index).trim();
  }
  const by = /\b((?:by|before)\s+(?:the\s+)?(?:next\b|end\b|\d|(?:mon|tues|wednes|thurs|fri|satur|sun)day\b|(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b|tomorrow\b|(?:this|that)\s+week\b|call\b|meeting\b)[^,.;]{0,40})\.?$/i.exec(t);
  due ??= by?.[1];
  const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const known = (name: string) => {
    const n = norm(name);
    if (n.length < 2) return false;
    if (!people.length) return true;
    return people.some((p) => {
      const q = norm(p);
      return q === n || (n.length >= 3 && q.startsWith(n)) || norm(p.split(/\s+/)[0]) === n;
    });
  };
  const nameLike = (list: string) => {
    const names = list.split(/\s*(?:,|\band\b|&)\s*/).map((x) => x.trim().replace(/^@/, '')).filter(Boolean);
    // With nobody listed as there, a name is a nick ("alex") or capitalised words ("Ana Lopez"), and not a verb ("Publish to …").
    const shaped = (n: string) => {
      const words = n.split(/\s+/);
      if (words.length === 1) return !VERBS.has(n.toLowerCase());
      return words.every((w, i) => /^[\p{Lu}\p{Lo}]/u.test(w) || (i > 0 && NAME_PARTICLES.has(w))) && !VERBS.has(words[0].toLowerCase());
    };
    return names.length > 0 && names.every((n) => n.split(/\s+/).length <= 3 && !/[#\d]/.test(n) && (people.length ? known(n) : shaped(n))) ? names.join(', ') : undefined;
  };
  const colon = /^([^:]{1,60}):\s+(.+)$/.exec(t);
  if (colon) {
    const owner = nameLike(colon[1]);
    if (owner) return { text: t, owner, ...(due && { due }) };
  }
  const to = /^(.{1,60}?)\s+(?:to|will)\s+\S/.exec(t);
  if (to) {
    const owner = nameLike(to[1]);
    if (owner && owner.split(', ').length <= 6) return { text: t, owner, ...(due && { due }) };
  }
  const dash = /^(.*\S)\s+[-–—]\s+@?([\p{L}][\p{L}\p{M} .'’-]{0,40}?)\s*$/u.exec(t);
  // DPVCG's "… - Harsh": only someone the minutes list as there, or "Revise section 3 - Privacy considerations" would be.
  if (dash && people.length && known(dash[2]) && /^[\p{Lu}\p{Lo}]/u.test(dash[2])) return { text: dash[1], owner: dash[2], ...(due && { due }) };
  return { text: t, ...(due && { due }) };
}

/** Verbs an action starts with, which aren't anyone's name: "Publish to the list", "Review chapter 1 by Friday". */
const VERBS = new Set('add ask check circulate clarify close confirm consider contact continue create decide discuss document draft email explore file finalise finalize find fix follow get go implement investigate invite list look make merge move open post prepare propose publish raise reach read remind remove rename reply review schedule send set share submit talk test try update write'.split(' '));

const KEYWORD_MARK: [RegExp, LineMark][] = [
  [/^topic\s*:\s*/i, 'topic'],
  [/^subtopic\s*:\s*/i, 'subtopic'],
  [/^(?:resolved|resolution)\s*:\s*/i, 'decision'],
  [/^(?:proposed|proposal|propose)\s*:\s*/i, 'proposal'],
  [/^issue\s*:\s*/i, 'issue'],
];
/**
 * The three forms of an action: "action: X to Y", "action X: Y", "action X to Y". The last only from the scribe:
 * anyone else saying "action items from last week…" isn't recording one.
 */
function actionOf(text: string, scribe: boolean): { body?: string; owner?: string; rest?: string } | undefined {
  const head = /^action\b\s*/i.exec(text);
  if (!head) return undefined;
  const rest = text.slice(head[0].length);
  if (rest.startsWith(':')) return rest.slice(1).trim() ? { body: rest.slice(1).trim() } : undefined;
  const named = /^([^:]{1,60}?):\s*(\S.*)$/.exec(rest);
  if (named) return { owner: named[1].trim(), rest: named[2] };
  if (scribe && /^\S/.test(rest) && /\s(?:to|will)\s/.test(rest)) return { body: rest };
  return undefined;
}

/** "-> New Issue Triage https://…" as Zakim and scribes link it: the words, an issue as owner/repo#N, no other address. */
function topicTitle(raw: string): string {
  const title = raw.trim();
  // Only Zakim's link form, "-> words address" or "-> address words", loses its address; other titles stay as written.
  if (!title.startsWith('->')) return title;
  const t = title
    .slice(2)
    .replace(/https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/(\d+)[^\s)]*/gi, '$1#$2')
    .replace(/https?:\/\/(?!github\.com\/[\w.-]+\/[\w.-]+\/discussions\/)\S+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return t || title.slice(2).trim() || title;
}

/** An edit command: s/old/new/ (g: every earlier line, G: every line), i/where/line, v/where/. */
type Edit = { kind: 's'; old: string; neu: string; flag?: 'g' | 'G' } | { kind: 'i'; where: string; line: string } | { kind: 'v'; where: string };
function editOf(text: string): Edit | undefined {
  const s = /^s([/|])(.+)$/.exec(text);
  if (s) {
    const d = s[1];
    const at = s[2].indexOf(d);
    if (at <= 0) return undefined;
    const old = s[2].slice(0, at);
    let neu = s[2].slice(at + 1);
    let flag: 'g' | 'G' | undefined;
    const tail = new RegExp(`\\${d}([gG])?$`).exec(neu);
    if (tail) {
      flag = tail[1] as 'g' | 'G' | undefined;
      neu = neu.slice(0, tail.index);
    }
    return { kind: 's', old, neu, ...(flag && { flag }) };
  }
  const i = /^i([/|])(.+?)\1(.+?)\1?$/.exec(text);
  if (i) return { kind: 'i', where: i[2], line: i[3] };
  const v = /^v([/|])(.+?)\1?$/.exec(text);
  if (v) return { kind: 'v', where: v[2] };
  return undefined;
}

/** Every `old` in `text` made `neu`, never past MAX_LINE: corrections that grow a line can't blow up memory. */
function replaceAll(text: string, old: string, neu: string): string {
  if (!old) return text;
  let out = '';
  let at = 0;
  for (let i = text.indexOf(old); i >= 0 && out.length < MAX_LINE; i = text.indexOf(old, at)) {
    out += text.slice(at, i) + neu;
    at = i + old.length;
  }
  out += text.slice(at);
  return out.length > MAX_LINE ? out.slice(0, MAX_LINE) : out;
}

/** The log with its s///, i/// and v/// corrections made, as scribe.perl makes them. gb's own s|…| lines aren't edits. */
function applyEdits(events: IrcEvent[]): IrcEvent[] {
  const out: IrcEvent[] = [];
  const forward: { old: string; neu: string }[] = [];
  // Real minutes have tens of corrections; past these limits the rest are left undone (and not kept as lines).
  let edits = 0;
  let budget = EDIT_BUDGET;
  for (const e of events) {
    const text = e.text.trim();
    const edit = GH_BOTS.has(nickKey(e.nick)) || BOTS.has(nickKey(e.nick)) ? undefined : editOf(text);
    if (!edit) {
      let t = e.text;
      for (const f of forward) {
        if (budget <= 0) break;
        t = replaceAll(t, f.old, f.neu);
        budget -= 2 * t.length;
      }
      out.push({ ...e, text: t });
      continue;
    }
    if (++edits > MAX_EDITS || budget <= 0) continue;
    if (edit.kind === 's') {
      if (edit.flag) {
        for (const o of out) {
          if (budget <= 0) break;
          o.text = replaceAll(o.text, edit.old, edit.neu);
          budget -= 2 * o.text.length;
        }
        if (edit.flag === 'G') forward.push({ old: edit.old, neu: edit.neu });
        continue;
      }
      for (let k = out.length - 1; k >= 0 && budget > 0; k--) {
        budget -= out[k].text.length;
        const at = out[k].text.lastIndexOf(edit.old);
        if (at < 0) continue;
        out[k].text = (out[k].text.slice(0, at) + edit.neu + out[k].text.slice(at + edit.old.length)).slice(0, MAX_LINE);
        break;
      }
    } else if (edit.kind === 'i') {
      for (let k = out.length - 1; k >= 0 && budget > 0; k--, budget -= out[k + 1].text.length)
        if (out[k].text.includes(edit.where)) {
          out.splice(k, 0, { nick: e.nick, text: edit.line, ...(out[k].t === undefined ? {} : { t: out[k].t }) });
          break;
        }
    } else {
      for (let k = out.length - 2; k >= 0 && budget > 0; k--, budget -= out[k + 1].text.length)
        if (out[k].text.includes(edit.where)) {
          [out[k], out[k + 1]] = [out[k + 1], out[k]];
          break;
        }
    }
  }
  return out;
}

/** gb's answer for an issue, "https://github.com/w3c/dpv/issues/399 -> Issue 399 Title (by who)", as owner/repo#N Title. */
function botIssue(text: string): { ref: string; title?: string } | undefined {
  const sub = /^s\|[^|]*\|->\s*(.*)$/.exec(text);
  const body = sub ? sub[1] : text;
  const url = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(issues|pull|discussions)\/(\d+)/.exec(body) ?? /\b([\w.-]+\/[\w.-]+)#(\d+)\b/.exec(body);
  if (!url) return undefined;
  const discussion = url[2] === 'discussions';
  const [repo, number] = url.length === 4 ? [url[1], url[3]] : [url[1], url[2]];
  const title = body
    .replace(/https:\/\/github\.com\/\S+/g, '')
    .replace(/\b[\w.-]+\/[\w.-]+#\d+\b/g, '')
    .replace(/^\s*->\s*/, '')
    .replace(/->/g, '')
    .replace(/\b(?:OPEN|CLOSED|MERGED)\b\s*/g, '')
    .replace(/^\s*(?:Issue|Pull Request|PR|Action|Discussion)\s+\d+\s*/i, '')
    .replace(/\[(?:open|closed|merged)\]\s*/gi, '')
    .replace(/\s*\((?:by\s+)?[\w.-]+\)\s*$/i, '')
    .replace(/^#\d+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  // A discussion keeps its address: GitHub doesn't send /issues/N to it.
  return { ref: discussion ? `https://github.com/${repo}/discussions/${number}` : `${repo}#${number}`, ...(title && { title }) };
}

interface State {
  lines: TranscriptLine[];
  header: MinutesHeader;
  title?: string;
  heldOn?: string;
  scribes: Map<string, string>;
  everyone: boolean;
  names: Map<string, string>;
  /** Index of the line a "..." continues, by nick. */
  open: Map<string, number>;
  verbatim: Set<string>;
}

const uniqPush = (list: string[], names: string[]) => {
  const have = new Set(list.map((x) => x.toLowerCase()));
  for (const n of names) {
    if (list.length >= MAX_NAMES) return;
    if (!have.has(n.toLowerCase())) list.push(n);
    have.add(n.toLowerCase());
  }
};
const drop = (list: string[], names: string[]) => {
  const gone = new Set(names.map((n) => n.toLowerCase()));
  return list.filter((x) => !gone.has(x.toLowerCase()));
};

/** A header command, read from anyone. True when the line was one. */
function headerCommand(s: State, nick: string, text: string): boolean {
  const m = /^(meeting|date|chairs?|scribe\s*nick|scribes?|present|regrets|agenda|previous\s+(?:meeting|minutes)|next\s+meeting|persistent\s+id\s+for\s+(?:the\s+)?(?:current\s+)?minutes|repo|repos|repository|repositories)\s*(:\s*[+-]?|[+-]\s*:?|$)\s*(.*)$/i.exec(text);
  if (!m) return false;
  const word = m[1].toLowerCase().replace(/\s+/g, ' ');
  const op = m[2].replace(/[:\s]/g, '');
  const value = m[3].trim();
  const self = s.names.get(nickKey(nick)) ?? nick;
  const listed = value ? namesIn(value) : [{ nick, name: self }];
  const url = /https?:\/\/\S+/.exec(value)?.[0].replace(/[).,;]+$/, '');
  if (word === 'meeting') {
    if (!value) return false;
    s.title = value;
  } else if (word === 'date') {
    const day = minutesDay(value);
    if (!day) return false;
    s.heldOn = day;
  } else if (word === 'agenda') {
    // "agenda: URL" for AgendaBot too; an agenda written out is just a line.
    if (!url) return false;
    s.header.agendaUrl = url;
  } else if (word.startsWith('previous')) {
    if (!url) return false;
    s.header.previousUrl = url;
  } else if (word === 'next meeting') {
    return !!url;
  } else if (word.startsWith('persistent')) {
    if (!url) return false;
    s.header.minutesUrl = url;
  } else if (/^repo/.test(word)) {
    const owner = s.header.repos.at(-1)?.split('/')[0] ?? 'w3c';
    const repos = value
      .split(/[\s,]+/)
      .filter(Boolean)
      .map((x) => repoName(x, owner))
      .filter((x): x is string => !!x);
    if (op === '-') s.header.repos = drop(s.header.repos, repos);
    else if (!value && op !== '+') s.header.repos = [];
    else {
      s.header.repos = drop(s.header.repos, repos);
      uniqPush(s.header.repos, repos);
    }
  } else if (/^chair/.test(word)) {
    const names = listed.map((x) => x.name);
    if (op === '-') s.header.chairs = drop(s.header.chairs, names);
    else if (op === '+') uniqPush(s.header.chairs, names);
    else if (value) s.header.chairs = names.slice(0, MAX_NAMES);
    else return false;
  } else if (/^scribe/.test(word)) {
    if (value === '*') {
      s.everyone = true;
      return true;
    }
    if (op === '-') {
      for (const x of listed) s.scribes.delete(nickKey(x.nick));
      return true;
    }
    if (!value && op !== '+') return false;
    if (op !== '+') s.scribes.clear();
    for (const x of listed) {
      s.scribes.set(nickKey(x.nick), x.name);
      if (x.name !== x.nick) s.names.set(nickKey(x.nick), x.name);
      uniqPush(s.header.scribes, [x.name]);
    }
  } else if (word === 'present' || word === 'regrets') {
    const key = word === 'present' ? 'present' : 'regrets';
    const names = listed.map((x) => x.name);
    if (op === '-') s.header[key] = drop(s.header[key], names);
    else if (op === '+') uniqPush(s.header[key], names);
    else if (value) s.header[key] = names.slice(0, MAX_NAMES);
    else return false;
  }
  return true;
}

function said(s: State, speaker: string, text: string, t: number | undefined, nick: string, mark?: LineMark) {
  s.lines.push({ speaker, text, ...(t === undefined ? {} : { t }), ...(mark && { mark }) });
  s.open.set(nickKey(nick), s.lines.length - 1);
}

/** One line of the log (or of the scribe's notes, from the scribe), by scribe.perl's rules. */
function readLine(s: State, nick: string, raw: string, t: number | undefined, isScribe: boolean) {
  const key = nickKey(nick);
  const who = s.names.get(key) ?? nick;
  let text = raw.trim();
  if (!text) return;
  // Verbatim text: kept as it is, no commands read inside.
  if (s.verbatim.has(key)) {
    if (/^(?:```|\]\]\]?)\s*$/.test(text)) s.verbatim.delete(key);
    else said(s, isScribe ? NOTES_SPEAKER : who, raw.replace(/\s+$/, ''), t, nick);
    return;
  }
  if (/^(?:```|\[\[\[?)\s*$/.test(text)) {
    s.verbatim.add(key);
    return;
  }
  // Concord is a bot whose lines are dropped, except when it scribes: its scribe+ and scribe- are read, and while it
  // is a scribe its lines are the scribe's (a log of a call Concord scribed then reads like any other).
  if (key === 'concord' && /^scribe\s*[+-]/i.test(text)) {
    s.names.set('concord', 'Concord');
    headerCommand(s, nick, text);
    return;
  }
  if (BOTS.has(key) && !(key === 'concord' && s.scribes.has('concord'))) {
    // Zakim writes "Meeting: …" and "Date: …" when a meeting starts, and agendabot "agenda: URL".
    if ((key === 'zakim' || key === 'agendabot') && /^(?:meeting|date|chairs?|agenda)\s*:/i.test(text)) {
      headerCommand(s, nick, text);
      return;
    }
    if (key === 'zakim') {
      const agendum = /^agendum\s+\d+\.?\s*(?:--\s*(.+?)\s*--|"(.+?)")\s*taken up/i.exec(text);
      if (agendum) said(s, NOTES_SPEAKER, topicTitle(agendum[1] ?? agendum[2]), t, nick, 'topic');
      const attendees = /^As of this point the attendees have been\s+(.+?)\.?$/i.exec(text);
      if (attendees) uniqPush(s.header.present, namesIn(attendees[1]).map((x) => x.name));
    } else if (key === 'rrsagent') {
      const minutes = /(https:\/\/www\.w3\.org\/\d{4}\/\d{2}\/\d{2}-[\w.-]+-minutes(?:\.html)?)/.exec(text);
      if (minutes) s.header.minutesUrl ??= minutes[1];
      const log = /logging to (https:\/\/www\.w3\.org\/(\d{4})\/(\d{2})\/(\d{2})-[\w.-]+-irc)/.exec(text);
      if (log) s.heldOn ??= minutesDay(`${log[2]}-${log[3]}-${log[4]}`);
    } else if (GH_BOTS.has(key)) {
      const issue = botIssue(text);
      if (issue) said(s, NOTES_SPEAKER, `${issue.ref}${issue.title ? ` ${issue.title}` : ''}`, t, nick, 'ref');
    }
    return;
  }
  if (text.startsWith('\\')) {
    text = text.slice(1);
    if (!text.trim()) return;
    said(s, isScribe ? NOTES_SPEAKER : who, text, t, nick);
    return;
  }
  // The scribe speaking for themself: "<dbooth> :-)". A bot's line pasted that way is the bot's.
  const self = isScribe ? /^<([^>\s]{1,40})>\s*(.*)$/.exec(text) : null;
  if (self) return readLine(s, self[1], self[2], t, false);
  if (headerCommand(s, nick, text)) return;
  if (FOR_BOTS.test(text) || editOf(text)) return;
  for (const [re, mark] of KEYWORD_MARK) {
    const m = re.exec(text);
    if (m && text.slice(m[0].length).trim()) {
      const body = mark === 'topic' || mark === 'subtopic' ? topicTitle(text.slice(m[0].length)) : text.slice(m[0].length).trim();
      if (mark === 'topic' || mark === 'subtopic') uniqPush(s.header.repos, issueRefs(body, []).map((r) => r.repo));
      return said(s, NOTES_SPEAKER, body, t, nick, mark);
    }
  }
  const action = actionOf(text, isScribe);
  if (action) {
    // "action benok: …" names the nick: the scribe's real name, when the minutes gave one.
    const body = action.body ?? `${action.owner!.split(/\s*,\s*/).map((n) => s.names.get(nickKey(n)) ?? n).join(', ')}: ${action.rest}`;
    return said(s, NOTES_SPEAKER, body.trim(), t, nick, 'action');
  }
  const cont = CONTINUED.exec(text);
  if (cont) {
    const at = s.open.get(key);
    const rest = text.slice(cont[0].length).trim();
    if (at !== undefined && rest) {
      s.lines[at].text += ` ${rest}`;
      return;
    }
    if (rest) said(s, isScribe ? NOTES_SPEAKER : who, rest, t, nick);
    return;
  }
  if (!isScribe) {
    // "<chloe> sorry…" typed by chloe herself: a habit from scribing.
    const own = /^<([^>\s]{1,40})>\s*(.*)$/.exec(text);
    if (own && nickKey(own[1]) === key) text = own[2].trim();
    if (!text) return;
    // Typed in the channel by someone who isn't scribing: "+1" alone is a straw poll the scribe minutes, or not.
    if (/^[+-][01]\s*$/.test(text)) return;
    return said(s, who, text, t, nick);
  }
  const spoke = SPOKE.exec(text);
  const speaker = spoke && speakerLabel(spoke[1]);
  if (spoke && speaker) return said(s, speaker, spoke[2].trim(), t, nick);
  said(s, NOTES_SPEAKER, text, t, nick);
}

function emptyHeader(format: MeetingMinutes['format']): MinutesHeader {
  return { format, chairs: [], scribes: [], present: [], regrets: [], repos: [] };
}

/** Read a log's events (or a scribe's lines, nick undefined: all the scribe's) by the conventions. */
function scribeLines(events: { nick?: string; text: string; t?: number }[], format: MeetingMinutes['format']): ParsedMinutes {
  const s: State = { lines: [], header: emptyHeader(format), scribes: new Map(), everyone: false, names: new Map(), open: new Map(), verbatim: new Set() };
  // scribe.perl: the first Scribe/ScribeNick command also covers the lines before it.
  if (events.some((e) => e.nick !== undefined)) {
    for (const e of events) {
      const m = /^scribe\s*(?:nick)?\s*:\s*(.+)$/i.exec(e.text.trim());
      if (e.nick !== undefined && m) {
        for (const x of namesIn(m[1])) if (x.nick !== '*') s.scribes.set(nickKey(x.nick), x.name);
        break;
      }
    }
  }
  for (const e of events) {
    const nick = e.nick ?? 'scribe';
    const isScribe = e.nick === undefined || s.everyone || s.scribes.has(nickKey(nick));
    readLine(s, nick, e.text, e.t, isScribe);
  }
  // Names of scribes that were given only as a nick, and the people present who were scribes or chairs.
  return { lines: s.lines, header: s.header, ...(s.title && { title: s.title }), ...(s.heldOn && { heldOn: s.heldOn }) };
}

/**
 * W3C-style minutes as transcript lines and what they say of themselves, or undefined when the text isn't W3C
 * style (the caller reads it as an ordinary transcript). `url` is where it came from, which can date it.
 */
export function parseMinutes(raw: string, hint: { url?: string } = {}): ParsedMinutes | undefined {
  const text = raw.replace(/^\uFEFF/, '');
  const format = detectMinutes(text);
  if (!format) return undefined;
  let parsed: ParsedMinutes;
  let htmlCut = false;
  if (format === 'scribe-html') {
    const lines = scribeHtmlLines(text);
    if (!lines) return undefined;
    htmlCut = lines.length > MAX_LINES;
    parsed = scribeLines(lines.slice(0, MAX_LINES).map((l) => ({ text: l.slice(0, MAX_LINE) })), 'scribe-html');
  } else if (format === 'irc-log') {
    parsed = scribeLines(applyEdits(readIrcLog(text)), 'irc-log');
  } else {
    const events = linesOf(text).map((l) => ({ nick: 'scribe', text: l }));
    parsed = scribeLines(
      applyEdits(events).map((e) => ({ text: e.text })),
      'scribe-text',
    );
  }
  if (!parsed.lines.length) return undefined;
  // Say so when the caps left some out (never for real minutes, which are far smaller).
  if (format === 'scribe-html' ? htmlCut : beyondLines(text)) parsed.header.cut = true;
  parsed.heldOn ??= dayFromUrl(parsed.header.minutesUrl) ?? dayFromUrl(hint.url);
  return parsed;
}

/**
 * Lines heard live in an IRC channel (t in seconds from the start), read as an IRC log: the same rules as a log that
 * is pasted or fetched, corrections included. Undefined when nothing was said.
 */
export function parseIrcEvents(events: IrcEvent[], { keepEmpty = false }: { keepEmpty?: boolean } = {}): ParsedMinutes | undefined {
  const kept = events.slice(0, MAX_LINES).map((e) => ({ ...e, nick: e.nick.slice(0, 64), text: e.text.slice(0, MAX_LINE) }));
  const parsed = scribeLines(applyEdits(kept), 'irc-log');
  // A channel where only present+ and the like were typed still says who came, when its caller wants that.
  if (!parsed.lines.length && !keepEmpty) return undefined;
  if (events.length > MAX_LINES) parsed.header.cut = true;
  return parsed;
}

/* ------------------------------------------------------------------------ */
/* What the minutes marked                                                   */
/* ------------------------------------------------------------------------ */

const MARK_PREFIX: Record<LineMark, string> = { topic: 'TOPIC', subtopic: 'TOPIC', decision: 'DECISION', action: 'ACTION', issue: 'ISSUE', proposal: 'PROPOSAL', ref: 'REF' };

/** Topics, decisions, actions, issues and proposals, from the lines' marks. Run again whenever the lines change. */
export function minutedItems(lines: TranscriptLine[], header: Pick<MinutesHeader, 'repos' | 'present' | 'chairs' | 'scribes'> & Pick<MeetingMinutes, 'presentFrom'>): Pick<MeetingMinutes, 'topics' | 'decisions' | 'actions' | 'issues' | 'proposals'> {
  const topics: MinutesTopic[] = [];
  const decisions: MinutedItem[] = [];
  const actions: MinutedAction[] = [];
  const issues: MinutedItem[] = [];
  const proposals: MinutedItem[] = [];
  // Owners are checked against who was there only when the minutes say who was. Who took part isn't that: someone
  // who never spoke or typed can still be given an action.
  const people = header.present.length && header.presentFrom !== 'took-part' ? [...header.present, ...header.chairs, ...header.scribes] : [];
  let topic: MinutesTopic | undefined;
  const refsOf = (text: string) => issueRefs(text, header.repos);
  lines.forEach((l, line) => {
    if (!l.mark) return;
    if (l.mark === 'topic' || l.mark === 'subtopic') {
      topic = { title: l.text, line, ...(l.mark === 'subtopic' && { sub: true }), refs: refsOf(l.text).map((r) => ({ ...r, line })) };
      topics.push(topic);
      return;
    }
    if (l.mark === 'ref') {
      const [ref, ...rest] = l.text.split(' ');
      const found = refsOf(ref)[0];
      if (!found) return;
      const r = { ...found, line, ...(rest.length && { title: rest.join(' ') }) };
      if (!topic) {
        topic = { title: r.title ? `${ref} ${r.title}` : ref, line, refs: [] };
        topics.push(topic);
      }
      (topic.links ??= []).push({ repo: r.repo, number: r.number, line });
      if (!topic.refs.some((x) => x.repo === r.repo && x.number === r.number)) topic.refs.push(r);
      else topic.refs = topic.refs.map((x) => (x.repo === r.repo && x.number === r.number && !x.title ? r : x));
      return;
    }
    const refs = refsOf(l.text);
    const base = { line, ...(topic && { topic: topic.title }), ...(refs.length && { refs }) };
    if (l.mark === 'action') actions.push({ ...parseAction(l.text, people), ...base });
    else (l.mark === 'decision' ? decisions : l.mark === 'issue' ? issues : proposals).push({ text: l.text, ...base });
  });
  return { topics, decisions, actions, issues, proposals };
}

/** The transcript as the model sees it: "[ACTION] Notes: …" for what the minutes marked. */
export function linesForAnalysis(lines: TranscriptLine[]): string {
  return lines.map((l) => `${l.mark ? `[${MARK_PREFIX[l.mark]}] ` : ''}${l.speaker}: ${l.text}`).join('\n');
}

/** Words that say nothing about what was decided or who acts: "Pat will draft text" is "Pat to draft text". */
const FILLER = new Set('the and will shall should would can could for with that this these those are was were has have had been group agreed agree agrees resolved resolve decided decide also then'.split(' '));
// Numbers whole ("2.1", "15:00"), and a single capital as a name ("proposal A").
const wordSet = (t: string) => new Set((t.match(/\p{L}{3,}|\p{N}+(?:[.:]\p{N}+)*|\b\p{Lu}\b/gu) ?? []).map((w) => w.toLowerCase()).filter((w) => !FILLER.has(w)));
const sameText = (a: string, b: string) => a.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim() === b.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const NEGATION = /\b(?:not|no|never|don['’]?t|doesn['’]?t|won['’]?t|isn['’]?t|aren['’]?t|didn['’]?t|cannot|can['’]?t|without|reject(?:s|ed)?|declined?)\b/i;
/**
 * Whether two sentences say the same: most of the longer one's words are in both. Short ones only when they have the
 * same words, or "RESOLVED: Approved" would swallow everything found that mentions approving.
 */
function repeats(a: string, b: string) {
  if (sameText(a, b)) return true;
  const x = wordSet(a);
  const y = wordSet(b);
  if (!x.size || !y.size) return false;
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  // "Adopt proposal A" is not "The group did not adopt proposal B".
  if (NEGATION.test(a) !== NEGATION.test(b)) return false;
  const [small, large] = x.size <= y.size ? [x.size, y.size] : [y.size, x.size];
  // Short ones: all of the shorter one's words and at most one more, so "Meet weekly" is "The group will meet weekly"
  // but "Approved" is not "Charter approved", nor "Pat to review PR" "Pat to review the privacy section".
  if (small < 4) return small >= 2 && both === small && large <= small + 1;
  return both / large >= 0.75;
}

/** Marked decisions and actions first, then the ones the analysis found that don't repeat one; sets fromMinutes. */
export function mergeMarked(found: MeetingAnalysis, minutes: Pick<MeetingMinutes, 'decisions' | 'actions'>): MeetingAnalysis {
  const markedDecisions = minutes.decisions.map((d) => d.text);
  const markedActions = minutes.actions.map((a) => ({ action: a.text, ...(a.owner && { owner: a.owner }), ...(a.due && { due: a.due }) }));
  const marked = [...markedDecisions, ...markedActions.map((a) => a.action)];
  const decisions = [...markedDecisions, ...(found.decisions ?? []).filter((d) => !marked.some((m) => repeats(d, m)))];
  const actions = [...markedActions, ...(found.actions ?? []).filter((a) => !marked.some((m) => repeats(a.action, m)))];
  return { ...found, decisions, actions, fromMinutes: { decisions: markedDecisions.length, actions: markedActions.length } };
}

/** Everything Concord keeps about W3C-style minutes, from what was read and where from. */
export function meetingMinutes(parsed: ParsedMinutes, from?: { url?: string }): MeetingMinutes {
  const h = parsed.header;
  const url = from?.url;
  const minutesUrl = h.minutesUrl ?? (url && !/-irc(?:\.txt)?$/.test(url) ? url : undefined);
  return { ...h, ...(url && { sourceUrl: url }), ...(minutesUrl && { minutesUrl }), ...minutedItems(parsed.lines, h) };
}
