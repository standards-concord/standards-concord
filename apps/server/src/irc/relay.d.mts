export interface RelayLine { t: number; nick: string; text: string }
export type RelayEvent = { type: 'joined'; nick: string } | { type: 'error'; error: string } | { type: 'kicked'; by: string; reason: string };
export interface RelayReport { lines: RelayLine[]; events: RelayEvent[]; nick: string; joined: boolean; ageMs: number; final: boolean }
export interface RelayAnswer { stop?: string; nick?: string; say?: string[] }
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
  report: (r: RelayReport) => Promise<RelayAnswer>;
  log?: (s: string) => void;
}
export const CHANNEL: RegExp;
export const NICK: RegExp;
export function parseIrcLine(raw: string): { prefix: string; nick: string; command: string; params: string[] };
export function cleanText(s: string): string;
export function runRelay(opts: RelayOptions): Promise<string>;
