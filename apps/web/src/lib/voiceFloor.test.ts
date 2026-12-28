import { describe, expect, it } from 'vitest';
import { addressed, cutsIn, Floor, FOLLOW_UP_MS, isAck, saidInCall } from './voiceFloor';

const BOT = 'Concord co-facilitator';
const line = (speaker: string, text: string, final = true) => ({ speaker, text, final });

describe('when Concord speaks in a call', () => {
  it('answers only when addressed by name, at the start of a sentence or the end of a question', () => {
    expect(addressed('Concord, what does the ontology say a session is?')).toBe(true);
    expect(addressed('Hey Concorde can you look that up')).toBe(true);
    expect(addressed('Right. Concord, is that in there?')).toBe(true);
    expect(addressed('What do you think, Concord?')).toBe(true);
    // Talk about Concord isn't talk to it.
    expect(addressed('The Concord draft looks good to me')).toBe(false);
    expect(addressed('Does Concord make these public?')).toBe(false);
    // These used to count as said to it, because a sentence began or ended with its name (Fable review, PR 71).
    expect(addressed("Let's put that in Concord.")).toBe(false);
    expect(addressed('Concord is down again.')).toBe(false);
    expect(addressed('So Concord shows the vote count')).toBe(false);
    expect(addressed('Is that in Concord?')).toBe(false);
    expect(addressed('Concord what is a session')).toBe(true);
    expect(addressed('Over to you, Concord.')).toBe(true);
    // Nor did a modal or a verb that is also a noun, straight after its name (Fable review round 2, PR 71).
    expect(addressed("Concord can't do that yet.")).toBe(false);
    expect(addressed('Concord will send the reminder.')).toBe(false);
    expect(addressed('Concord does that automatically.')).toBe(false);
    expect(addressed('Concord help pages are out of date.')).toBe(false);
    expect(addressed('Concord list view is better.')).toBe(false);
    expect(addressed('Concord can you look that up')).toBe(true);
    expect(addressed('Concord does it have a definition?')).toBe(true);
    expect(addressed('Concord should we split this?')).toBe(true);
    expect(addressed('Concord is there a term for rotas?')).toBe(true);
    expect(addressed('Concord does a session have an end time?')).toBe(true);
    // Asked to be quiet, it doesn't answer (the server turns it down).
    const f = new Floor(BOT);
    expect(f.hear(line('Gareth', 'Concord, be quiet.'))).toBe('ignore');
    expect(f.hear(line('Gareth', 'Concord, chat only please.'))).toBe('ignore');
    expect(f.hear(line('Gareth', 'Concord, can you be quiet please?'))).toBe('ignore');
    expect(f.hear(line('Gareth', 'Concord, that’s enough about sessions, what is a rota?'))).toBe('respond');
  });

  it('takes a follow-up question from the person it just answered, without its name, for a short while', () => {
    const f = new Floor(BOT);
    expect(f.hear(line('Tom', 'Concord, what is a session?'), 0)).toBe('respond');
    f.started();
    f.finished(1000);
    expect(f.hear(line('Tom', 'And does it have an end time?'), 5000)).toBe('respond');
    // Someone else asking isn't a follow-up.
    expect(f.hear(line('Priya', 'Is that right?'), 6000)).toBe('ignore');
    // Nor is a statement, or a question long after.
    expect(f.hear(line('Tom', 'I think that covers it.'), 7000)).toBe('ignore');
    expect(f.hear(line('Tom', 'What about volunteers?'), 7000 + FOLLOW_UP_MS + 1)).toBe('ignore');
  });

  it('stops at the first words of someone talking over it, but not for acknowledgements', () => {
    // The model's own turn-taking takes about a second to stop, so the board stops it sooner, on the captions' first guess.
    const f = new Floor(BOT);
    f.started();
    expect(f.hear(line('Priya', 'mm-hm', false))).toBe('ignore');
    expect(f.hear(line('Priya', 'yeah right', false))).toBe('ignore');
    expect(f.hear(line('Priya', 'Hang', false))).toBe('ignore');
    expect(f.hear(line('Priya', 'Hang on', false))).toBe('stop');
    expect(f.hear(line('Priya', 'No that', false))).toBe('stop');
    expect(f.hear(line('Gareth', 'wait', false))).toBe('stop');
    expect(f.hear(line('Gareth', 'Concord', false))).toBe('stop');
  });

  it('never hears itself, and ignores rough captions unless it is speaking', () => {
    const f = new Floor(BOT);
    expect(f.hear(line(BOT, 'Concord, the ontology says…'))).toBe('ignore');
    expect(f.hear(line('Tom', 'Concord, what', false))).toBe('ignore');
    f.started();
    expect(f.hear(line(BOT, 'Stop and think about it'))).toBe('ignore');
  });

  it('tells acknowledgements from speech', () => {
    expect(isAck('Mm-hm.')).toBe(true);
    expect(isAck('OK, got it')).toBe(true);
    expect(isAck('OK so the session class')).toBe(false);
    expect(cutsIn('Sorry')).toBe(true);
    expect(cutsIn('no')).toBe(false);
  });
});

// A line typed in the group's IRC channel used to reach the voice as if said in the call: "concord, …" typed there was
// answered aloud, and any typed line cut Concord off.
describe('lines typed in the IRC channel', () => {
  it('are not heard as speech', () => {
    expect(saidInCall({ speaker: 'ana', text: 'concord, what is a berth?', from: 'irc' })).toBe(false);
    expect(saidInCall({ speaker: 'Ana Ruiz', text: 'Concord, what is a berth?' })).toBe(true);
  });
});
