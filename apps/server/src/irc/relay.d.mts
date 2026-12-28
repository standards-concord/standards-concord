export interface RelayLine { t: number; nick: string; text: string }
export type RelayEvent = { type: 'joined'; nick: string } | { type: 'error'; error: string } | { type: 'kicked'; by: string; reason: string };
/** A line said with an id Concord gave it, and when it went out (ms). */
export interface RelaySaid { id: string; t: number }
export interface RelayReport { v?: number; lines: RelayLine[]; events: RelayEvent[]; said?: RelaySaid[]; nick: string; joined: boolean; ageMs: number; final: boolean }
export interface RelayAnswer { stop?: string; nick?: string; say?: (string | { id: string; text: string })[] }
export interface RelayOptions {
  host: string;
  port: number;
  secure?: boolean;
  rejectUnauthorized?: boolean;
  channel: string;
  nick: string;
  realname?: string;
  password?: string;
  quitMessage?: string;
  maxMs?: number;
  /** The least time between two lines said (ms). */
  sayGapMs?: number;
  report: (r: RelayReport) => Promise<RelayAnswer>;
  log?: (s: string) => void;
}
export const CHANNEL: RegExp;
export const NICK: RegExp;
export function parseIrcLine(raw: string): { prefix: string; nick: string; command: string; params: string[] };
export function cleanText(s: string): string;
export function cutBytes(s: string, max: number): string;
export const RELAY_VERSION: number;
export function runRelay(opts: RelayOptions): Promise<string>;
