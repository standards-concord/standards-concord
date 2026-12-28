/**
 * When Concord speaks in a call, and when it stops (docs/call-voice.md). Pure, so it is tested on its own
 * (voiceFloor.test.ts); the board's voice (lib/callVoice.ts) asks it about every line it hears.
 *
 * - It answers when someone addresses it by name at the start of a sentence (“Concord, what…”, or with no comma,
 *   “Concord what…”, before a question or a request) or after a comma at the end (“…what do you think, Concord?”),
 *   or asks it something straight after it answered them. Talk about it (“Concord is down again”, “let's put that in
 *   Concord”, “so Concord shows the count”) isn't said to it.
 * - While it speaks, anyone talking over it stops it at once: on the first words the captions catch, before they
 *   have finished. Short acknowledgements (“mm-hm”, “yeah”, “right”) don't; “stop”, “wait”, “hang on” and its name
 *   always do.
 * - Its own words (the captions can include them) never count.
 */

const ACKS = new Set(['mm', 'mmm', 'mhm', 'mmhm', 'mm-hm', 'hm', 'hmm', 'uh-huh', 'uhuh', 'uh', 'um', 'yeah', 'yes', 'yep', 'yup', 'right', 'ok', 'okay', 'sure', 'cool', 'great', 'nice', 'thanks', 'true', 'exactly', 'indeed', 'aha', 'ah', 'oh', 'got', 'it', 'i', 'see', 'good', 'fine']);
const STOPS = /\b(stop|wait|hang on|hold on|excuse me|sorry|concorde?)\b/i;
const LEAD = String.raw`(?:^|[.?!]\s+)\s*(?:(?:hey|hi|ok|okay|so|right|alright|and|um|uh|now)[,\s]+){0,2}concorde?`;
/**
 * The name, then a comma (or other mark), or straight into a question or a request: a question word, “can you”-style
 * asks (a bare “Concord can't do that” or “Concord will send it” is about it), or a verb that isn't also a noun.
 */
const START = new RegExp(
  LEAD + String.raw`(?:\s*[,:!?]|\s+(?:what|who|whom|whose|which|where|when|why|how|(?:can|could|would|will|should|do|did|are)\s+you|(?:can|could|should|shall|do)\s+we|is\s+there|does\s+(?:it|(?:the|a|an)\s+\w+)\s+(?:have|mean|say|include|cover|exist|allow)|please|tell|give|explain|define|describe|propose|remind|summari[sz]e|show\s+(?:me|us)|look\s+up)\b)`,
  'i',
);
const END = /,\s*concorde?\s*[?!.]*\s*$/i;
/** How long after Concord answered someone they may ask a follow-up without its name. */
export const FOLLOW_UP_MS = 15_000;

const words = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}\s'-]+/gu, ' ').split(/\s+/).filter(Boolean);

/** Only acknowledgements, which a listener makes while someone else talks. */
export const isAck = (text: string) => {
  const w = words(text);
  return w.length > 0 && w.length <= 4 && w.every((x) => ACKS.has(x));
};

/** Said to Concord: its name starting a sentence, or ending a question. */
/** A board line that was said in the call: one typed in the group's IRC channel is never heard as speech. */
export const saidInCall = (l: { speaker?: string; text?: string; from?: string }) => l.from !== 'irc';

export const addressed = (text: string) => START.test(text) || END.test(text.trim());

/** Asked to be quiet (“Concord, be quiet”, “Concord, chat only”): never answered, and it stops if it is speaking. */
// As the server reads them (services/callVoice.ts): the ask ends there, so “Concord, that's enough about sessions,
// what is a rota?” is a question, not an ask to be quiet.
const QUIET = /\bconcorde?\b[,:.!]?\s*(?:(?:please|can you|could you|would you)[,\s]+){0,2}(?:be quiet|quiet|hush|shush|stop talking|stop speaking|be silent|go quiet|mute(?: yourself)?|that[’']?s enough|chat only|(?:just|only) (?:use |type in |post in )?the chat)(?:[,\s]+(?:please|now|for now|thanks|thank you))*\s*(?:[.!?;]|$)/i;
export const asksQuiet = (text: string) => QUIET.test(text);

/** Whether these words, heard while Concord speaks, cut it off. */
export function cutsIn(text: string) {
  if (STOPS.test(text)) return true;
  if (isAck(text)) return false;
  return words(text).length >= 2;
}

export interface Heard {
  speaker: string;
  text: string;
  /** False for the captions' first guess at words still being said. */
  final: boolean;
}

export type Decision = 'stop' | 'respond' | 'ignore';

/** Who has the floor: Concord or the call. */
export class Floor {
  speaking = false;
  /** Who Concord last answered, and when it finished. */
  private answered?: { speaker: string; at: number };
  constructor(private readonly botName: string) {}

  hear(line: Heard, now = Date.now()): Decision {
    if (!line.text.trim() || line.speaker === this.botName) return 'ignore';
    if (this.speaking) return cutsIn(line.text) || asksQuiet(line.text) ? 'stop' : 'ignore';
    if (!line.final || asksQuiet(line.text)) return 'ignore';
    if (addressed(line.text)) {
      this.answered = { speaker: line.speaker, at: now };
      return 'respond';
    }
    const a = this.answered;
    if (a && a.speaker === line.speaker && now - a.at < FOLLOW_UP_MS && /\?\s*$/.test(line.text)) {
      a.at = now;
      return 'respond';
    }
    return 'ignore';
  }

  started() {
    this.speaking = true;
  }

  finished(now = Date.now()) {
    this.speaking = false;
    if (this.answered) this.answered.at = now;
  }
}
