/**
 * When Concord speaks in a call, and when it stops (docs/call-voice.md). Pure, so it is tested on its own
 * (voiceFloor.test.ts); the board's voice (lib/callVoice.ts) asks it about every line it hears.
 *
 * - It answers when someone addresses it by name at the start of a sentence (“Concord, what…”) or at the end of a
 *   question (“…what do you think, Concord?”), or asks it something straight after it answered them.
 * - While it speaks, anyone talking over it stops it at once: on the first words the captions catch, before they
 *   have finished. Short acknowledgements (“mm-hm”, “yeah”, “right”) don't; “stop”, “wait”, “hang on” and its name
 *   always do.
 * - Its own words (the captions can include them) never count.
 */

const ACKS = new Set(['mm', 'mmm', 'mhm', 'mmhm', 'mm-hm', 'hm', 'hmm', 'uh-huh', 'uhuh', 'uh', 'um', 'yeah', 'yes', 'yep', 'yup', 'right', 'ok', 'okay', 'sure', 'cool', 'great', 'nice', 'thanks', 'true', 'exactly', 'indeed', 'aha', 'ah', 'oh', 'got', 'it', 'i', 'see', 'good', 'fine']);
const STOPS = /\b(stop|wait|hang on|hold on|excuse me|sorry|concorde?)\b/i;
const START = /(?:^|[.?!]\s+)\s*(?:(?:hey|hi|ok|okay|so|right|alright|and|um|uh|now)[,\s]+){0,2}concorde?\b/i;
const END = /[,\s]concorde?\s*[?!.]*\s*$/i;
/** How long after Concord answered someone they may ask a follow-up without its name. */
export const FOLLOW_UP_MS = 15_000;

const words = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}\s'-]+/gu, ' ').split(/\s+/).filter(Boolean);

/** Only acknowledgements, which a listener makes while someone else talks. */
export const isAck = (text: string) => {
  const w = words(text);
  return w.length > 0 && w.length <= 4 && w.every((x) => ACKS.has(x));
};

/** Said to Concord: its name starting a sentence, or ending a question. */
export const addressed = (text: string) => START.test(text) || END.test(text.trim());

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
    if (this.speaking) return cutsIn(line.text) ? 'stop' : 'ignore';
    if (!line.final) return 'ignore';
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
