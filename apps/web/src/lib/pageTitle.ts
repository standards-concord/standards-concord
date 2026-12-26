// AUTHORED-BY Claude Opus 5.6
import { useEffect } from 'react';

type Part = 'item' | 'page' | 'group';
const parts: Partial<Record<Part, string>> = {};

function write() {
  document.title = [parts.item ?? parts.page, parts.group, 'Concord'].filter(Boolean).join(' · ');
}

/**
 * Names the browser tab after what is open, e.g. "#12: Add shifts · Volunteering · Concord". `item` is the one
 * thing a page is about, and replaces `page` once it has loaded; `group` is the ontology. Each part goes when
 * the page that named it closes.
 */
export function usePageTitle(part: Part, text: string | undefined) {
  useEffect(() => {
    if (!text) return;
    parts[part] = text;
    write();
    return () => {
      delete parts[part];
      write();
    };
  }, [part, text]);
}

const PAGES: Record<string, string> = {
  login: 'Sign in',
  join: 'Invitation',
  welcome: 'Welcome',
  alpha: 'Guided walkthrough',
  feedback: 'Feedback',
  privacy: 'Privacy policy',
  'how-it-works': 'How Concord works',
  connect: 'Connect an agent',
  appearance: 'Appearance',
  oauth: 'Allow access',
  settings: 'Profile',
  f: 'Federations',
  admin: 'Feedback summaries',
};
/** Pages outside an ontology, by the first part of their address. The home page is just "Concord". */
export const pageName = (pathname: string): string | undefined => PAGES[pathname.split('/')[1] ?? ''];

/** Pages inside an ontology about one thing, until that thing's own name has loaded. */
const DETAILS: Record<string, string> = {
  changes: 'Change request',
  'use-cases': 'Use case',
  meetings: 'Meeting',
  releases: 'Release',
  forks: 'Fork',
  interview: 'Interview',
  requirements: 'Requirements document',
};
export const detailName = (pathname: string): string | undefined => {
  const [, , , segment = '', item] = pathname.split('/');
  return item ? DETAILS[segment] : undefined;
};
