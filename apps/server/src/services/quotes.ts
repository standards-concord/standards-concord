// AUTHORED-BY Claude Opus 5.6
import { NOTES_SPEAKER, type Meeting, type UseCase, type User } from '@concord/shared';
import { get } from '../db.js';
import { members } from './ontologies.js';
import { getUser } from './users.js';

/**
 * Who a use case quotes. One made from a call is written up by whoever pressed the button, in the words of whoever
 * spoke, so the people quoted are recorded with it: they are told, the author is reminded before sharing it further,
 * and a member who is quoted can take their words back (useCases.withdrawWords).
 */
export interface Quoted {
  name: string;
  userId?: string;
}

const plain = (name: string) => name.replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
const nobody = (name: string) => !name || name === NOTES_SPEAKER || name === 'Unknown' || /\bconcord\b/i.test(name);

/**
 * The people behind these speaker names. A name that two members share is matched to neither. `appointed` leaves out
 * contributors: anyone becomes one by proposing a change, and people choose their own names, so a stranger could
 * otherwise take the name of someone quoted and withdraw their words.
 */
export async function peopleNamed(ontologyId: string, names: (string | undefined)[], appointed = false): Promise<Quoted[]> {
  const wanted = [...new Set(names.map((n) => n?.trim() ?? ''))].filter((n) => !nobody(n));
  if (!wanted.length) return [];
  const people = (await Promise.all((await members(ontologyId)).filter((m) => !appointed || m.roles.some((r) => r !== 'contributor')).map((m) => getUser(m.userId)))).filter((u): u is User => !!u);
  return wanted.map((name) => {
    const same = people.filter((u) => plain(u.name) === plain(name));
    return same.length === 1 ? { name, userId: same[0].id } : { name };
  });
}

/** Who this use case quotes, other than its author. For one made before this was recorded: the speakers of its transcript lines. */
export async function quotedIn(u: UseCase): Promise<Quoted[]> {
  if (u.anonymous || u.source !== 'meeting') return [];
  let quotes = u.quotes;
  if (!quotes) {
    const m = u.sourceRef && u.sourceLines?.length ? await get<Meeting>('meetings', u.sourceRef) : undefined;
    quotes = m ? await peopleNamed(u.ontologyId, u.sourceLines!.map((i) => m.transcript[i]?.speaker), true) : [];
  } else if (quotes.some((q) => !q.userId)) {
    // Someone who has joined since.
    const now = await peopleNamed(u.ontologyId, quotes.map((q) => q.name), true);
    quotes = quotes.map((q) => (q.userId ? q : now.find((n) => n.name === q.name) ?? q));
  }
  return quotes.filter((q) => q.userId !== u.authorId);
}

export const quotesPerson = async (u: UseCase, user?: User) => !!user && u.authorId !== user.id && (await quotedIn(u)).some((q) => q.userId === user.id);
