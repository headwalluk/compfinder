import { BudgetExhaustedError, ProviderError } from '../../lookup/errors.js';
import { isSeniority, linkedinProfile, reachesDepth, splitName, type PeopleDepth, type PersonEvidence, type Seniority } from '../../lookup/people.js';
import { normaliseEmail } from '../../normalise/email.js';
import { sanitiseText } from '../../normalise/text.js';
import { isSameSite } from '../../normalise/url.js';
import { apiRequest } from '../api-errors.js';
import type { ProviderContext } from '../contract.js';

/** People Search: free, names and titles with the surname masked (docs/providers.md, apollo-io). */
export const APOLLO_PEOPLE_SEARCH_URL = 'https://api.apollo.io/api/v1/mixed_people/api_search';
/** Bulk People Enrichment: full name, LinkedIn and work email; one credit per person matched. */
export const APOLLO_BULK_MATCH_URL = 'https://api.apollo.io/api/v1/people/bulk_match';
const API_NAME = 'Apollo.io';
const KEY_HEADER = 'x-api-key';
const SEARCH_DETAIL = 'Apollo.io people search';
const MATCH_DETAIL = 'Apollo.io people enrichment';
/** Apollo's placeholder for an email it hasn't revealed, written in the email's place. */
const LOCKED_EMAIL_PREFIX = 'email_not_unlocked@';
const UNAVAILABLE_EMAIL_STATUS = 'unavailable';
const FIRST_PAGE = '1';

export interface PeopleOptions {
  maxPeople: number;
  seniorities: readonly Seniority[];
}

/** Which organisation to look in: Apollo's id for it when enrichment found it, and always its domain. */
export interface PeopleTarget {
  domain: string;
  organisationId: string | null;
}

/** The fields read from a People Search result: an allow-list. */
interface SearchPerson {
  id?: unknown;
  first_name?: unknown;
  last_name_obfuscated?: unknown;
  title?: unknown;
}

/** The fields read from an enriched person: an allow-list. Phone numbers and personal emails are never read. */
interface MatchedPerson {
  id?: unknown;
  first_name?: unknown;
  last_name?: unknown;
  name?: unknown;
  title?: unknown;
  seniority?: unknown;
  linkedin_url?: unknown;
  email?: unknown;
  email_status?: unknown;
  organization_id?: unknown;
  organization?: { id?: unknown; primary_domain?: unknown } | null;
}

/** A sanitised string from the response, or null. */
function text(value: unknown): string | null {
  const cleaned = typeof value === 'string' ? sanitiseText(value, 'name') : '';
  return cleaned === '' ? null : cleaned;
}

/** A search result as a person with a masked surname; null without a first name. */
function searchedPerson(person: SearchPerson): PersonEvidence | null {
  const firstName = text(person.first_name);
  const initial = text(person.last_name_obfuscated)?.charAt(0) ?? '';
  return firstName === null ? null : {
    firstName,
    lastName: null,
    lastInitial: /\p{L}/u.test(initial) ? initial : null,
    title: text(person.title),
    seniority: null,
    email: null,
    linkedin: null,
    reference: { recordId: text(person.id) ?? undefined, detail: SEARCH_DETAIL },
  };
}

/** True when an enriched person works at the organisation now: Apollo's search also finds former staff. */
function isCurrentEmployee(person: MatchedPerson, target: PeopleTarget): boolean {
  const organisationId = text(person.organization_id) ?? text(person.organization?.id);
  const domain = text(person.organization?.primary_domain);
  return target.organisationId !== null && organisationId !== null
    ? organisationId === target.organisationId
    : domain !== null && isSameSite(domain, target.domain);
}

/** An enriched person, with their work email unless Apollo hasn't one; null without a full name. */
function matchedPerson(person: MatchedPerson): PersonEvidence | null {
  const first = text(person.first_name);
  const last = text(person.last_name);
  const parts = first !== null && last !== null ? { firstName: first, lastName: last } : splitName(text(person.name) ?? '');
  const rawEmail = text(person.email);
  const status = text(person.email_status);
  const address = rawEmail === null || rawEmail.toLowerCase().startsWith(LOCKED_EMAIL_PREFIX) || status === UNAVAILABLE_EMAIL_STATUS
    ? null : normaliseEmail(rawEmail);
  const linkedin = text(person.linkedin_url);
  return parts === null ? null : {
    ...parts,
    lastInitial: null,
    title: text(person.title),
    seniority: isSeniority(person.seniority) ? person.seniority : null,
    email: address === null ? null : { address, status },
    linkedin: linkedin === null ? null : linkedinProfile(linkedin),
    reference: { recordId: text(person.id) ?? undefined, detail: MATCH_DETAIL },
  };
}

/** The endpoint each people step needs in the key's scope, for the warning when the key lacks it. */
const STEP_ENDPOINTS = { search: 'api/v1/mixed_people/api_search', enrichment: 'api/v1/people/bulk_match' } as const;
const STEP_WORDS = { search: 'people weren\'t looked up', enrichment: 'contact details weren\'t looked up' } as const;

/** Warns about a people step that failed or ran out of budget; anything else is rethrown. */
export function warnPeopleFailure(error: unknown, step: keyof typeof STEP_ENDPOINTS, context: ProviderContext): void {
  if (error instanceof BudgetExhaustedError) {
    context.warn(`${API_NAME} ${STEP_WORDS[step]}: the metered call budget ran out.`);
  } else if (error instanceof ProviderError) {
    const scopeHint = error.status === 'auth_failed' ? ` The API key needs the ${STEP_ENDPOINTS[step]} endpoint.` : '';
    context.logger.warn(`${API_NAME} people ${step} failed: ${error.status}`, { detail: error.detail });
    context.warn(`${API_NAME} ${STEP_WORDS[step]} (${error.status}): ${error.detail}${scopeHint}`);
  } else {
    throw error;
  }
}

/** Enriches the people a search found, keeping current staff in full and any it didn't match masked. */
async function enrichPeople(
  found: readonly PersonEvidence[], ids: readonly string[], target: PeopleTarget, apiKey: string, context: ProviderContext,
): Promise<PersonEvidence[]> {
  const flags = new URLSearchParams({ reveal_personal_emails: 'false', reveal_phone_number: 'false' });
  const enriched = await apiRequest(() => context.http.request({
    url: `${APOLLO_BULK_MATCH_URL}?${flags.toString()}`, kind: 'json', method: 'POST', headers: { [KEY_HEADER]: apiKey },
    json: { details: ids.map((id) => ({ id })) },
  }), API_NAME) as { matches?: unknown; credits_consumed?: unknown };
  const matches = (Array.isArray(enriched.matches) ? enriched.matches as Array<MatchedPerson | null> : [])
    .filter((match) => typeof match === 'object' && match !== null);
  // Apollo charges per person matched; credits_consumed says so exactly, fractions included, when it's present.
  const consumed = enriched.credits_consumed;
  context.meter.addCredits(typeof consumed === 'number' && Number.isFinite(consumed) && consumed >= 0 ? consumed : matches.length);
  const current = matches.filter((match) => isCurrentEmployee(match, target));
  const formerIds = new Set(matches.filter((match) => !current.includes(match)).map((match) => text(match.id)));
  const matchedIds = new Set(current.map((match) => text(match.id)));
  if (formerIds.size > 0) {
    context.logger.info(`${API_NAME}: ${formerIds.size} person(s) found by search no longer work at ${target.domain}; left out`);
  }
  // A search result enrichment didn't match stays, masked; one it matched is replaced by the full record.
  return [
    ...current.map(matchedPerson).filter((person) => person !== null),
    ...found.filter((person) => !formerIds.has(person.reference.recordId ?? null) && !matchedIds.has(person.reference.recordId ?? null)),
  ];
}

/** Finds the people of interest at an organisation: a free search, then at contacts one bulk enrichment call. A failed enrichment keeps the search's names. */
export async function findPeople(target: PeopleTarget, depth: PeopleDepth, options: PeopleOptions, apiKey: string, context: ProviderContext): Promise<PersonEvidence[]> {
  const parameters = new URLSearchParams({ per_page: String(options.maxPeople), page: FIRST_PAGE });
  if (target.organisationId === null) {
    parameters.append('q_organization_domains_list[]', target.domain);
  } else {
    parameters.append('organization_ids[]', target.organisationId);
  }
  for (const seniority of options.seniorities) {
    parameters.append('person_seniorities[]', seniority);
  }
  const search = await apiRequest(() => context.http.request({
    url: `${APOLLO_PEOPLE_SEARCH_URL}?${parameters.toString()}`, kind: 'json', method: 'POST', headers: { [KEY_HEADER]: apiKey },
  }), API_NAME) as { people?: unknown };
  const found = (Array.isArray(search.people) ? search.people as SearchPerson[] : []).slice(0, options.maxPeople);
  let people = found.map(searchedPerson).filter((person) => person !== null);
  const ids = found.map((person) => text(person.id)).filter((id) => id !== null);
  if (reachesDepth(depth, 'contacts') && ids.length > 0) {
    try {
      people = await enrichPeople(people, ids, target, apiKey, context);
    } catch (error) {
      warnPeopleFailure(error, 'enrichment', context);
    }
  }
  return people;
}
