import { displayName, nameKey, SENIORITIES, type PersonEvidence, type Seniority } from '../lookup/people.js';
import type { SourceName, SourceRecord } from '../lookup/types.js';
import { isSameSite } from '../normalise/url.js';
import { listInWords, type IdentityResult } from './identity.js';
import { ruleScore, type RuleId } from './rules.js';

/** One person as the lookup reports them: merged across sources, with a confidence (docs/confidence.md, People). */
export interface PersonResult {
  name: string;
  firstName: string;
  lastName: string | null;
  title: string | null;
  seniority: Seniority | null;
  email: { address: string; status: string | null } | null;
  linkedin: string | null;
  /** Each source's own id for the person: stable across lookups, and the same masked or not. */
  ids: { apollo: string | null };
  /** brand when the person came from the business as a whole (a head office, Apollo's organisation); branch from one location. */
  scope: 'brand' | 'branch';
  confidence: number;
  rules: RuleId[];
  reasons: string[];
  sources: SourceName[];
  /** Every source's view of the person, for --explain. */
  evidence: Array<{ source: SourceName; person: PersonEvidence }>;
}

interface PersonItem {
  person: PersonEvidence;
  record: SourceRecord;
}

/** Sources' order of preference for a person's name, title, email and profile: the business's own site first. */
const SOURCE_PREFERENCE: readonly SourceName[] = ['web-fetch', 'apollo-io'];

/** Sorts items so that full names come before masked ones, then by source preference. */
function preferred(items: readonly PersonItem[]): PersonItem[] {
  const rank = (item: PersonItem): number => (item.person.lastName === null ? SOURCE_PREFERENCE.length : 0)
    + Math.max(0, SOURCE_PREFERENCE.indexOf(item.record.source));
  return [...items].sort((first, second) => rank(first) - rank(second));
}

/** Apollo's id for the person in an item, or null when the item isn't Apollo's. */
function apolloIdOf(item: PersonItem): string | null {
  return item.record.source === 'apollo-io' ? item.person.reference.recordId ?? null : null;
}

/** The Apollo ids already in a group. */
function apolloIdsIn(group: readonly PersonItem[]): Set<string> {
  return new Set(group.map(apolloIdOf).filter((id) => id !== null));
}

/** Groups people: one full name is one person, two Apollo ids are two people, and a masked name joins a full name only one-to-one. */
function groupPeople(items: readonly PersonItem[]): PersonItem[][] {
  const groups = new Map<string, PersonItem[]>();
  const masked: PersonItem[] = [];
  for (const item of items) {
    const apolloId = apolloIdOf(item);
    if (item.person.lastName === null) {
      masked.push(item);
    } else {
      const nameOnly = `${nameKey(item.person.firstName)}|${nameKey(item.person.lastName)}`;
      const existing = apolloIdsIn(groups.get(nameOnly) ?? []);
      const key = apolloId !== null && existing.size > 0 && !existing.has(apolloId) ? `${nameOnly}#${apolloId}` : nameOnly;
      groups.set(key, [...(groups.get(key) ?? []), item]);
    }
  }
  const fitsFor = new Map<PersonItem, string[]>();
  for (const item of masked) {
    const first = nameKey(item.person.firstName);
    const initial = nameKey(item.person.lastInitial ?? '');
    const apolloId = apolloIdOf(item);
    const sameId = [...groups.entries()].filter(([, group]) => apolloId !== null && apolloIdsIn(group).has(apolloId)).map(([key]) => key);
    const byName = [...groups.entries()].filter(([key, group]) => key.startsWith(`${first}|`) && key.slice(first.length + 1).startsWith(initial)
      && apolloIdsIn(group).size === 0).map(([key]) => key);
    fitsFor.set(item, sameId.length > 0 ? sameId : byName);
  }
  const claims = new Map<string, number>();
  for (const fits of fitsFor.values()) {
    for (const key of fits) {
      claims.set(key, (claims.get(key) ?? 0) + 1);
    }
  }
  for (const item of masked) {
    const fits = fitsFor.get(item) ?? [];
    const only = fits.length === 1 ? fits[0] : undefined;
    const isOneToOne = only !== undefined && claims.get(only) === 1;
    const ownKey = `${nameKey(item.person.firstName)}|${nameKey(item.person.lastInitial ?? '')}*${apolloIdOf(item) ?? ''}`;
    const key = isOneToOne ? only : ownKey;
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  return [...groups.values()];
}

/** Scores one person's group: agreement between independent sources, with masked names and the brand capping it. */
function scorePerson(group: readonly PersonItem[], identity: IdentityResult, websiteDomain: string | null): PersonResult {
  const items = preferred(group);
  const full = items.filter((item) => item.person.lastName !== null);
  const sources = [...new Set(items.map((item) => item.record.source))];
  const fullSources = [...new Set(full.map((item) => item.record.source))];
  const origins = new Set(full.map((item) => item.record.origin));
  let rule: RuleId = 'person.masked';
  let reason = `surname masked: ${listInWords(sources)} search only, employment not confirmed`;
  if (origins.size >= 2) {
    rule = 'person.independent-agreement';
    reason = `${listInWords(fullSources)} agree`;
  } else if (origins.size === 1) {
    rule = 'person.single-structured';
    reason = `one source only (${listInWords(fullSources)})`;
  }
  const rules: RuleId[] = [rule];
  const reasons = [reason];
  let confidence = ruleScore(rule);
  if (identity.brandConfidence < confidence) {
    confidence = identity.brandConfidence;
    rules.push('person.brand-cap');
    reasons.push(`capped at the business's confidence (${identity.brandConfidence})`);
  }
  const lead = items[0]?.person;
  const isWorkEmail = (address: string): boolean => websiteDomain !== null && isSameSite(address.split('@')[1] ?? '', websiteDomain);
  return {
    name: lead === undefined ? '' : displayName(lead),
    firstName: lead?.firstName ?? '',
    lastName: lead?.lastName ?? null,
    title: items.find((item) => item.person.title !== null)?.person.title ?? null,
    seniority: items.find((item) => item.person.seniority !== null)?.person.seniority ?? null,
    email: items.find((item) => item.person.email !== null && isWorkEmail(item.person.email.address))?.person.email ?? null,
    linkedin: items.find((item) => item.person.linkedin !== null)?.person.linkedin ?? null,
    ids: { apollo: items.find((item) => item.record.source === 'apollo-io' && item.person.reference.recordId !== undefined)?.person.reference.recordId ?? null },
    scope: items.every((item) => item.record.scope === 'location') ? 'branch' : 'brand',
    confidence,
    rules,
    reasons,
    sources,
    // Explain output shows each source's view, but never an email the person's own result would drop.
    evidence: group.map((item) => ({
      source: item.record.source,
      person: item.person.email === null || isWorkEmail(item.person.email.address) ? item.person : { ...item.person, email: null },
    })),
  };
}

/** Every person named in the business's records, merged and scored, most senior first. Emails off the business's domain are dropped. */
export function scorePeople(records: readonly SourceRecord[], identity: IdentityResult, websiteDomain: string | null): PersonResult[] {
  const items = records.flatMap((record) => (record.people ?? []).map((person) => ({ person, record })));
  const rank = (person: PersonResult): number => (person.seniority === null ? SENIORITIES.length : SENIORITIES.indexOf(person.seniority));
  return groupPeople(items).map((group) => scorePerson(group, identity, websiteDomain))
    .sort((first, second) => rank(first) - rank(second) || second.confidence - first.confidence || first.name.localeCompare(second.name));
}
