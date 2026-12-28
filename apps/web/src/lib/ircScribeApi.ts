import type { Meeting } from '@concord/shared';
import { http } from '../api';

/**
 * Concord writing the minutes in the group's IRC channel (apps/server/src/services/ircScribe.ts). Kept beside the
 * meeting page that uses them, so they load with it rather than with every page.
 */
const { post, put, del } = http;
const e = encodeURIComponent;

export type ScribeKind = 'topic' | 'proposal' | 'decision' | 'action';

export const scribeApi = {
  start: (id: string) => put<Meeting>(`/api/meetings/${e(id)}/irc`, { mode: 'scribe', acknowledgePublic: true }),
  pause: (id: string) => post<Meeting>(`/api/meetings/${e(id)}/irc/pause`, {}),
  resume: (id: string) => post<Meeting>(`/api/meetings/${e(id)}/irc/resume`, {}),
  agenda: (id: string, items: string[]) => put<Meeting>(`/api/meetings/${e(id)}/irc/agenda`, { items }),
  line: (id: string, body: { kind: ScribeKind; text: string; owner?: string; suggestion?: string; clientId: string }) => post<Meeting>(`/api/meetings/${e(id)}/irc/lines`, body),
  dismiss: (id: string, suggestion: string) => del<Meeting>(`/api/meetings/${e(id)}/irc/suggestions/${e(suggestion)}`),
};
