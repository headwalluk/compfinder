import type { EvidenceReference } from './types.js';

/** How far a lookup goes to find people, in order: each depth includes the ones before it (docs/people.md). */
export const PEOPLE_DEPTHS = ['none', 'names', 'contacts'] as const;
export type PeopleDepth = (typeof PEOPLE_DEPTHS)[number];

/** The people setting: a depth, or auto (names when apollo-io is configured, none otherwise). */
export const PEOPLE_SETTINGS = ['auto', ...PEOPLE_DEPTHS] as const;
export type PeopleSetting = (typeof PEOPLE_SETTINGS)[number];

/** Apollo's seniority values, most senior first; also the order people are listed in. */
export const SENIORITIES = ['owner', 'founder', 'c_suite', 'partner', 'vp', 'head', 'director', 'manager', 'senior', 'entry', 'intern'] as const;
export type Seniority = (typeof SENIORITIES)[number];

/** Why a lookup returned people at a lower depth than asked: its website wasn't confirmed before credits were spent. */
export const PEOPLE_HOLD_BACK_REASONS = ['identity_unconfirmed'] as const;
export type PeopleHoldBack = (typeof PEOPLE_HOLD_BACK_REASONS)[number];

/** Narrows a string to a PeopleDepth. */
export function isPeopleDepth(value: unknown): value is PeopleDepth {
  return (PEOPLE_DEPTHS as readonly unknown[]).includes(value);
}

/** Narrows a string to a Seniority. */
export function isSeniority(value: unknown): value is Seniority {
  return (SENIORITIES as readonly unknown[]).includes(value);
}

/** Reads a lookup's seniorities (an array, or a comma-separated string from the command line), deduplicated, with every problem found. */
export function readSeniorities(raw: unknown, label: string): { seniorities: Seniority[]; problems: string[] } {
  const items: unknown = typeof raw === 'string' ? raw.split(',').map((item) => item.trim()).filter((item) => item !== '') : raw;
  const seniorities: Seniority[] = [];
  const problems: string[] = [];
  if (!Array.isArray(items) || items.length === 0) {
    problems.push(`${label} must be a list of one or more of ${SENIORITIES.join(', ')}; got ${JSON.stringify(raw)}.`);
  } else {
    for (const item of items as unknown[]) {
      if (!isSeniority(item)) {
        problems.push(`${label} must contain only ${SENIORITIES.join(', ')}; got ${JSON.stringify(item)}.`);
      } else if (!seniorities.includes(item)) {
        seniorities.push(item);
      }
    }
  }
  return { seniorities, problems };
}

/** True when a lookup's depth reaches the given one. */
export function reachesDepth(depth: PeopleDepth, minimum: PeopleDepth): boolean {
  return PEOPLE_DEPTHS.indexOf(depth) >= PEOPLE_DEPTHS.indexOf(minimum);
}

/** The depth a lookup runs at: the caller's, else the setting, with auto resolved by whether Apollo can run. */
export function effectiveDepth(setting: PeopleSetting, override: PeopleDepth | undefined, isApolloConfigured: boolean): PeopleDepth {
  let depth: PeopleDepth;
  if (override !== undefined) {
    depth = override;
  } else if (setting === 'auto') {
    depth = isApolloConfigured ? 'names' : 'none';
  } else {
    depth = setting;
  }
  return depth;
}

/** One person as one source saw them. */
export interface PersonEvidence {
  firstName: string;
  /** Null when the source masks the surname (Apollo's search). */
  lastName: string | null;
  /** The surname's first letter when it is masked. */
  lastInitial: string | null;
  title: string | null;
  seniority: Seniority | null;
  email: { address: string; status: string | null } | null;
  /** A LinkedIn /in/ profile URL. */
  linkedin: string | null;
  reference: EvidenceReference;
}

/** A person's name as shown: "Paul Faulkner", or "Paul F." when the surname is masked. */
export function displayName(person: Pick<PersonEvidence, 'firstName' | 'lastName' | 'lastInitial'>): string {
  let name = person.firstName;
  if (person.lastName !== null) {
    name = `${person.firstName} ${person.lastName}`;
  } else if (person.lastInitial !== null) {
    name = `${person.firstName} ${person.lastInitial.toUpperCase()}.`;
  }
  return name;
}

/** A name part folded for matching: no accents, lower case, letters only. */
export function nameKey(part: string): string {
  return part.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}]/gu, '');
}

/** Honorifics dropped from the front of a written name. */
const HONORIFICS: ReadonlySet<string> = new Set(['mr', 'mrs', 'ms', 'miss', 'mx', 'dr', 'prof', 'sir', 'dame', 'lord', 'lady', 'rev']);

/** Splits a written name into first and last name; null when it has fewer than two words. */
export function splitName(written: string): { firstName: string; lastName: string } | null {
  const words = written.split(/\s+/).filter((word) => word !== '');
  while (words.length > 0 && HONORIFICS.has(nameKey(words[0] ?? ''))) {
    words.shift();
  }
  const first = words[0];
  const last = words.at(-1);
  return words.length < 2 || first === undefined || last === undefined ? null : { firstName: first, lastName: last };
}

/** A LinkedIn person profile as https://www.linkedin.com/in/<slug>; null for anything else. */
export function linkedinProfile(raw: string): string | null {
  let profile: string | null = null;
  let url: URL | null;
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch (error) {
    if (!(error instanceof TypeError)) {
      throw error;
    }
    url = null; // Not a URL: no profile.
  }
  const slug = url !== null && /(^|\.)linkedin\.com$/i.test(url.hostname) ? /^\/in\/([^/?#]+)/i.exec(url.pathname)?.[1] : undefined;
  if (slug !== undefined) {
    profile = `https://www.linkedin.com/in/${slug}`;
  }
  return profile;
}
