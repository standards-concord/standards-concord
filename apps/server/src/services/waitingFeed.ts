// AUTHORED-BY Claude Opus 5.6
import { createHash, randomBytes } from 'node:crypto';
import type { User, WaitingFeedStatus, WaitingItem } from '@concord/shared';
import { config } from '../config.js';
import { get, put, remove, transaction } from '../db.js';
import { getUser } from './users.js';
import { waitingFor } from './waiting.js';

/**
 * Reminders without email: a private Atom feed of what is waiting for one person, for a feed reader, Slack or
 * Teams. Whoever has the address can read it, so its secret is stored only as a hash (like invitation links) and
 * can be replaced or turned off at any time.
 */

interface FeedDoc {
  id: string;
  userId: string;
  createdAt: string;
}
interface OwnerDoc {
  id: string;
  hash: string;
  createdAt: string;
}
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const feedId = (hash: string) => `feed:${hash}`;
const ownerId = (userId: string) => `feed-of:${userId}`;

export async function feedStatus(userId: string): Promise<WaitingFeedStatus> {
  const owner = await get<OwnerDoc>('kv', ownerId(userId));
  return owner ? { on: true, createdAt: owner.createdAt } : { on: false };
}

/** Makes the person's feed address, replacing any earlier one, which stops working at once. */
export async function createFeed(userId: string): Promise<WaitingFeedStatus> {
  const secret = randomBytes(32).toString('base64url');
  const hash = digest(secret);
  // Real time: this is about the account, not any ontology's governance.
  const createdAt = new Date().toISOString();
  await transaction(async () => {
    await removeFeed(userId);
    await put('kv', { id: feedId(hash), userId, createdAt } satisfies FeedDoc);
    await put('kv', { id: ownerId(userId), hash, createdAt } satisfies OwnerDoc);
  });
  return { on: true, createdAt, url: `${config.webUrl}/feeds/${secret}.atom` };
}

export async function removeFeed(userId: string) {
  await transaction(async () => {
    const owner = await get<OwnerDoc>('kv', ownerId(userId));
    if (!owner) return;
    await remove('kv', feedId(owner.hash));
    await remove('kv', ownerId(userId));
  });
}

/** Malformed and unknown addresses do the same lookup and get the same answer. */
export async function feedFor(secret: string): Promise<{ user: User; createdAt: string } | undefined> {
  const doc = await get<FeedDoc>('kv', feedId(digest(/^[A-Za-z0-9_-]{43}$/.test(secret) ? secret : '')));
  const user = doc && (await getUser(doc.userId));
  // An address is not an administrator's sign-in: it shows only what the person's own roles do.
  return user ? { user: { ...user, isPlatformAdmin: false }, createdAt: doc.createdAt } : undefined;
}

// eslint-disable-next-line no-control-regex -- characters XML 1.0 doesn't allow at all
const xml = (s: string) => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
/** The same id for the same thing on every read, wherever Concord is served from. */
const urn = (key: string) => {
  const h = digest(`concord-waiting:${key}`);
  return `urn:uuid:${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
const day = (iso: string) => `${new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' })} UTC`;

interface Entry {
  key: string;
  title: string;
  text: string;
  at: string;
  item: WaitingItem;
}

/** An entry when something starts waiting or someone replies, and another once its reminder is due. */
export function entriesFor(items: WaitingItem[]): Entry[] {
  const out: Entry[] = [];
  for (const item of items) {
    const what = `${item.action} ${item.subject}`;
    const closes = item.deadline ? ` Closes ${day(item.deadline)}.` : '';
    out.push({ key: item.id, title: what, text: `${item.why}.${closes}`, at: item.since, item });
    // A reply that is itself what sent the change back is already said by the entry above.
    if (item.news && item.news.id !== item.id && item.news.at > item.since) out.push({ key: item.news.id, title: `New on ${item.subject}`, text: `${item.news.text}.`, at: item.news.at, item });
    if (item.remindedAt) out.push({ key: `${item.id}:reminder`, title: `Closing soon: ${what}`, text: `Still waiting for you.${closes}`, at: item.remindedAt, item });
  }
  return out.sort((a, b) => b.at.localeCompare(a.at));
}

export async function renderFeed({ user, createdAt }: { user: User; createdAt: string }): Promise<string> {
  const entries = entriesFor(await waitingFor(user));
  const author = '<author><name>Concord</name></author>';
  return `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
<id>${urn(`feed:${user.id}`)}</id>
<title>Waiting for you in Concord</title>
<updated>${entries[0]?.at ?? createdAt}</updated>
<link rel="alternate" type="text/html" href="${xml(`${config.webUrl}/#waiting`)}"/>
${author}
${entries
  .map(
    (e) => `<entry><id>${urn(`${user.id}:${e.key}`)}</id><title>${xml(e.title)}</title><published>${e.at}</published><updated>${e.at}</updated><link rel="alternate" type="text/html" href="${xml(config.webUrl + e.item.link)}"/><category term="${xml(e.item.ontologyTitle)}"/><content type="text">${xml(`${e.item.ontologyTitle}. ${e.text}`)}</content></entry>`,
  )
  .join('\n')}
</feed>
`;
}
