import { useEffect, useRef, useState } from 'react';
import type { TranscriptLine } from '@concord/shared';
import { api, ApiError, type VoiceKeys } from '../api';
import { Floor, saidInCall, type Heard } from './voiceFloor';

/**
 * Concord's voice in a call (docs/call-voice.md), run by the call board the bot shares. The bot's browser gives the
 * page the call's sound as its microphone and sends the page's sound into the call as the bot's voice, so the
 * board holds a WebRTC link to OpenAI's realtime model: the call's sound goes in, Concord's voice comes out, and
 * none of it passes through Concord's server, which only opens the session (with its own key).
 *
 * The board decides when the model speaks (lib/voiceFloor.ts) and stops it the moment someone talks over it,
 * from the call's live captions, rather than waiting for the model to notice. A simulated call has no sound: its
 * stand-in shows on the board what Concord would say, for as long as saying it would take, and stops the same way.
 */

export type VoicePhase = 'connecting' | 'listening' | 'speaking' | 'stopped' | 'failed';
export interface VoiceState {
  phase: VoicePhase;
  /** What Concord is saying (or last said, when stopped). */
  caption?: string;
  /** Who talked over it, when it stopped. */
  cutBy?: string;
  error?: string;
}
export type VoiceKind = 'openai' | 'stand-in';

/** How long the board says who stopped Concord, before it says it is listening again. */
const STOPPED_FOR_MS = 4000;
/** A voice that couldn't start is tried again after this, while the call wants it. */
const RETRY_MS = 60_000;
/** A voice whose connection dropped is reconnected after this, doubling each time it drops again soon after, to RETRY_MS. */
const RECONNECT_MS = 5000;
/** Recall.ai's live captions, as the bot's own page reads them (only inside the bot's browser). */
export const RECALL_CAPTIONS = 'wss://meeting-data.bot.recall.ai/api/v1/transcript';

interface Link {
  open(): Promise<void>;
  /** A line heard, so the model knows who said what. */
  context(line: Heard): void;
  respond(line: Heard): void;
  /** Silence it at once, mid-word if need be. */
  stop(): void;
  close(): void;
}

interface Owner {
  meetingId: string;
  keys: VoiceKeys;
  started(caption?: string): void;
  caption(delta: string): void;
  ended(): void;
  problem(message: string): void;
  renew(): void;
  /** The link's connection dropped (it is closed and reopened). */
  lost(message: string): void;
}

const message = (err: unknown) => (err instanceof ApiError ? err.message : err instanceof Error ? err.message : String(err));

/** OpenAI's realtime model over WebRTC, its session opened by Concord's server. */
class OpenAiLink implements Link {
  private pc?: RTCPeerConnection;
  private dc?: RTCDataChannel;
  private audio?: HTMLAudioElement;
  private mic?: MediaStream;
  private session?: string;
  private item?: string;
  private playingSince?: number;
  private renewal?: ReturnType<typeof setTimeout>;
  private unmute?: ReturnType<typeof setTimeout>;
  private closed = false;
  /** How many times it has been stopped: a tool's answer that arrives after a stop doesn't start it speaking again. */
  private stops = 0;
  constructor(private readonly o: Owner) {}

  async open() {
    const pc = (this.pc = new RTCPeerConnection());
    const audio = (this.audio = new Audio());
    audio.autoplay = true;
    pc.ontrack = (e) => void (audio.srcObject = e.streams[0]);
    // A connection that fails (or a data channel that closes) while in use leaves Concord mute: reconnect.
    pc.onconnectionstatechange = () => {
      if (!this.closed && this.session && (pc.connectionState === 'failed' || pc.connectionState === 'closed')) this.o.lost('The voice’s connection dropped.');
    };
    // In the bot's browser, the microphone is the call.
    const mic = (this.mic = await navigator.mediaDevices.getUserMedia({ audio: true }));
    for (const t of mic.getTracks()) pc.addTrack(t, mic);
    const dc = (this.dc = pc.createDataChannel('oai-events'));
    dc.onclose = () => {
      if (!this.closed && this.session) this.o.lost('The voice’s connection dropped.');
    };
    dc.onmessage = (e) => {
      try {
        this.event(JSON.parse(String(e.data)) as Record<string, unknown>);
      } catch {
        /* not an event */
      }
    };
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    const r = await api.voiceStart(this.o.meetingId, this.o.keys, offer.sdp ?? '');
    if (this.closed) {
      void api.voiceEnd(this.o.meetingId, this.o.keys, r.session).catch(() => undefined);
      return;
    }
    this.session = r.session;
    await pc.setRemoteDescription({ type: 'answer', sdp: r.sdp });
    // Each session lasts a set time: a new one is opened just before it runs out.
    this.renewal = setTimeout(() => this.o.renew(), Math.max(30, r.maxSeconds - 20) * 1000);
  }

  private event(e: Record<string, unknown>) {
    switch (e.type) {
      case 'output_audio_buffer.started':
        this.playingSince = performance.now();
        this.o.started();
        break;
      case 'output_audio_buffer.stopped':
      case 'output_audio_buffer.cleared':
        this.playingSince = undefined;
        this.o.ended();
        break;
      case 'response.output_item.added': {
        const item = e.item as { id?: string; type?: string } | undefined;
        if (item?.type === 'message' && item.id) this.item = item.id;
        break;
      }
      case 'response.output_audio_transcript.delta':
        if (typeof e.delta === 'string') this.o.caption(e.delta);
        break;
      case 'response.function_call_arguments.done':
        void this.tool(String(e.name ?? ''), String(e.call_id ?? ''), String(e.arguments ?? '{}'));
        break;
      case 'error':
        this.o.problem(String((e.error as { message?: string } | undefined)?.message ?? 'The voice reported a problem.'));
        break;
    }
  }

  private send(event: Record<string, unknown>) {
    if (this.dc?.readyState === 'open') this.dc.send(JSON.stringify(event));
  }

  context(line: Heard) {
    this.send({ type: 'conversation.item.create', item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `${line.speaker}: ${line.text}` }] } });
  }

  respond() {
    this.send({ type: 'response.create' });
  }

  stop() {
    // Silenced here first, at once; then the model is told to stop, to drop what it hadn't played yet, and where it was cut off.
    this.stops++;
    if (this.audio) this.audio.muted = true;
    this.send({ type: 'response.cancel' });
    this.send({ type: 'output_audio_buffer.clear' });
    if (this.item && this.playingSince !== undefined) this.send({ type: 'conversation.item.truncate', item_id: this.item, content_index: 0, audio_end_ms: Math.max(0, Math.round(performance.now() - this.playingSince)) });
    this.playingSince = undefined;
    clearTimeout(this.unmute);
    this.unmute = setTimeout(() => this.audio && (this.audio.muted = false), 500);
  }

  private async tool(name: string, callId: string, raw: string) {
    let args: unknown = {};
    try {
      args = JSON.parse(raw);
    } catch {
      /* no arguments */
    }
    const stops = this.stops;
    let output: unknown;
    try {
      output = await api.voiceTool(this.o.meetingId, this.o.keys, name, args);
    } catch (err) {
      output = { error: message(err) };
    }
    this.send({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: callId, output: JSON.stringify(output) } });
    // Having gone quiet, it says nothing more; and if someone talked over it meanwhile, it waits to be asked again.
    if (name !== 'go_quiet' && stops === this.stops) this.send({ type: 'response.create' });
  }

  close() {
    this.closed = true;
    clearTimeout(this.renewal);
    clearTimeout(this.unmute);
    this.dc?.close();
    this.pc?.close();
    for (const t of this.mic?.getTracks() ?? []) t.stop();
    if (this.audio) this.audio.srcObject = null;
    if (this.session) void api.voiceEnd(this.o.meetingId, this.o.keys, this.session).catch(() => undefined);
  }
}

/** A simulated call's stand-in: it shows what Concord would say, for as long as it would take to say. */
class StandInLink implements Link {
  private timer?: ReturnType<typeof setTimeout>;
  private asking = 0;
  constructor(private readonly o: Owner) {}
  async open() {}
  context() {}
  async respond(line: Heard) {
    const ask = ++this.asking;
    let text: string;
    try {
      text = (await api.voiceReply(this.o.meetingId, this.o.keys, line.speaker, line.text)).text;
    } catch (err) {
      this.o.problem(message(err));
      return;
    }
    if (ask !== this.asking) return;
    this.o.started(text);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.o.ended(), Math.max(4000, text.length * 70));
  }
  stop() {
    this.asking++;
    clearTimeout(this.timer);
  }
  close() {
    this.stop();
  }
}

/** One of Recall.ai's live captions: who is speaking and the words so far (`final` once they've finished). */
export function parseCaption(raw: string): Heard | undefined {
  let m: Record<string, unknown>;
  try {
    m = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  type Caption = { words?: { text?: string }[]; speaker?: string | null; participant?: { name?: string | null }; is_final?: boolean };
  const data = m.data as { data?: Caption } | Caption | undefined;
  const t = (m.transcript as Caption | undefined) ?? (data && 'data' in data ? data.data : (data as Caption | undefined));
  if (!t?.words?.length) return undefined;
  const text = t.words.map((w) => w.text ?? '').join(' ').replace(/\s+/g, ' ').trim();
  const speaker = t.speaker ?? t.participant?.name ?? 'Someone';
  const final = t.is_final ?? (typeof m.event === 'string' ? m.event === 'transcript.data' : true);
  return text ? { speaker, text, final } : undefined;
}

/** Concord's voice for one call: which link speaks, and who has the floor. */
export class CallVoice implements Owner {
  private readonly floor: Floor;
  private link?: Link;
  private state: VoiceState = { phase: 'connecting' };
  private closed = false;
  private captions?: WebSocket;
  /** Whether lines come from the live captions (faster); until then, from the board's own copy of the transcript. */
  private captionsLive = false;
  private timers: ReturnType<typeof setTimeout>[] = [];
  /** A new session is due, but Concord is mid-sentence: it is opened when it has finished. */
  private renewDue = false;
  /** How long until it reconnects after the next drop, and when the link last opened. */
  private reconnectMs = RECONNECT_MS / 2;
  private openedAt = 0;

  constructor(
    readonly meetingId: string,
    readonly keys: VoiceKeys,
    private readonly kind: VoiceKind,
    private readonly botName: string,
    private readonly onState: (s: VoiceState) => void,
  ) {
    this.floor = new Floor(botName);
  }

  private set(s: VoiceState) {
    if (this.closed) return;
    this.state = s;
    this.onState(s);
  }

  async start() {
    this.set({ phase: 'connecting' });
    const link: Link = this.kind === 'openai' ? new OpenAiLink(this) : new StandInLink(this);
    this.link = link;
    try {
      await link.open();
    } catch (err) {
      link.close();
      if (this.closed || this.link !== link) return;
      this.link = undefined;
      this.set({ phase: 'failed', error: message(err) });
      this.timers.push(setTimeout(() => void (!this.closed && !this.link && this.start()), RETRY_MS));
      return;
    }
    if (this.closed || this.link !== link) return link.close();
    this.openedAt = Date.now();
    this.set({ phase: 'listening' });
    if (this.kind === 'openai' && !this.captions) this.listen();
  }

  /** The call's live captions, which say what people are saying before they have finished saying it. */
  private listen() {
    if (this.closed) return;
    let ws: WebSocket;
    try {
      ws = new WebSocket(RECALL_CAPTIONS);
    } catch {
      return;
    }
    this.captions = ws;
    ws.onmessage = (e) => {
      const h = parseCaption(String(e.data));
      if (!h) return;
      this.captionsLive = true;
      this.heard(h, 'captions');
    };
    ws.onclose = () => {
      this.captionsLive = false;
      this.captions = undefined;
      if (!this.closed) this.timers.push(setTimeout(() => this.listen(), 3000));
    };
  }

  /** A line heard: from the captions, or (until they come) from the board's copy of the transcript. */
  heard(line: Heard, from: 'captions' | 'board') {
    if (this.closed || !this.link) return;
    if (from === 'board' && this.captionsLive) return;
    // Its own words, which the captions may include, aren't someone in the call speaking.
    if (line.speaker === this.botName) return;
    if (line.final) this.link.context(line);
    let d = this.floor.hear(line);
    if (d === 'stop') {
      this.cut(line.speaker);
      // Someone who talked over it to ask it something is answered once they have finished.
      if (line.final) d = this.floor.hear(line);
    }
    if (d === 'respond') this.link.respond(line);
    // A renewal put off while it spoke happens now, unless it is about to answer (then once it has).
    else if (this.renewDue && !this.floor.speaking) this.renew();
  }

  private cut(by: string) {
    this.link?.stop();
    this.floor.finished();
    const caption = this.state.caption;
    this.set({ phase: 'stopped', cutBy: by, ...(caption ? { caption } : {}) });
    this.timers.push(
      setTimeout(() => {
        if (this.state.phase === 'stopped') this.set({ phase: 'listening' });
      }, STOPPED_FOR_MS),
    );
  }

  started(caption?: string) {
    this.floor.started();
    this.set({ phase: 'speaking', caption: caption ?? '' });
  }

  caption(delta: string) {
    if (this.state.phase === 'speaking') this.set({ ...this.state, caption: `${this.state.caption ?? ''}${delta}` });
  }

  ended() {
    if (!this.floor.speaking) return;
    this.floor.finished();
    if (this.state.phase === 'speaking') this.set({ phase: 'listening' });
    if (this.renewDue) this.renew();
  }

  problem(error: string) {
    console.warn(`[voice] ${error}`);
  }

  renew() {
    // Not mid-sentence: the session has a minute's grace on the server, so it can wait for Concord to finish.
    if (this.floor.speaking) {
      this.renewDue = true;
      return;
    }
    this.renewDue = false;
    const old = this.link;
    this.link = undefined;
    old?.close();
    this.floor.finished();
    void this.start();
  }

  lost(error: string) {
    if (this.closed) return;
    console.warn(`[voice] ${error}`);
    const old = this.link;
    this.link = undefined;
    old?.close();
    this.floor.finished();
    this.renewDue = false;
    this.set({ phase: 'failed', error });
    // A link that keeps dropping straight after it opens is tried less and less often.
    this.reconnectMs = Date.now() - this.openedAt < 60_000 ? Math.min(this.reconnectMs * 2, RETRY_MS) : RECONNECT_MS;
    this.timers.push(setTimeout(() => void (!this.closed && !this.link && this.start()), this.reconnectMs));
  }

  close() {
    this.closed = true;
    for (const t of this.timers) clearTimeout(t);
    this.link?.close();
    this.link = undefined;
    if (this.captions) {
      this.captions.onclose = null;
      this.captions.close();
    }
  }
}

/**
 * Runs Concord's voice on the board while the call wants it (`kind` set, the call live), and feeds it the lines the
 * board hears. Lines already there when it starts aren't answered.
 */
export function useCallVoice(opts: { meetingId: string; boardKey: string; voiceKey: string; kind?: VoiceKind | null; botName?: string; live: boolean; transcript: TranscriptLine[] }): VoiceState | undefined {
  const { meetingId, boardKey, voiceKey, kind, live, transcript } = opts;
  const botName = opts.botName ?? 'Concord';
  const [state, setState] = useState<VoiceState>();
  const voice = useRef<CallVoice | undefined>(undefined);
  const seen = useRef(0);
  const length = useRef(transcript.length);
  length.current = transcript.length;
  const lines = useRef(transcript);
  lines.current = transcript;

  useEffect(() => {
    if (!kind || !live) {
      setState(undefined);
      return;
    }
    const v = new CallVoice(meetingId, { board: boardKey, voice: voiceKey }, kind, botName, setState);
    voice.current = v;
    seen.current = length.current;
    void v.start();
    return () => {
      v.close();
      if (voice.current === v) voice.current = undefined;
      setState(undefined);
    };
  }, [kind, live, meetingId, boardKey, voiceKey, botName]);

  useEffect(() => {
    const v = voice.current;
    const all = lines.current;
    if (!v) return;
    // Lines taken out of the transcript (an edit) leave fewer: carry on from the end.
    if (seen.current > all.length) seen.current = all.length;
    // Lines typed in the group's IRC channel weren't said in the call: never answered aloud, never a cut-in.
    for (let i = seen.current; i < all.length; i++) if (saidInCall(all[i])) v.heard({ speaker: all[i].speaker, text: all[i].text, final: true }, 'board');
    seen.current = all.length;
  }, [transcript.length]);

  return state;
}
