import type { AddressValue, Evidence, SourceRecord } from '../../lookup/types.js';
import { httpStatusCause, ProviderError } from '../../lookup/errors.js';
import { countryRules } from '../../normalise/country/index.js';
import { normalisePhone } from '../../normalise/phone.js';
import { parseSocialProfile } from '../../normalise/social.js';
import { sanitiseText } from '../../normalise/text.js';
import { normaliseUrl } from '../../normalise/url.js';
import { getCountries } from 'libphonenumber-js';
import { apiRequest } from '../api-errors.js';
import type { Knowledge, Provider, ProviderContext, Readiness } from '../contract.js';
import { PROVIDER_DECLARATIONS } from '../declarations.js';

const API_NAME = 'Apollo.io';
/** The only Apollo endpoint compfinder reads data from: organisation enrichment. It never calls a people endpoint. */
export const APOLLO_ENRICH_URL = 'https://api.apollo.io/api/v1/organizations/enrich';
export const APOLLO_HEALTH_URL = 'https://api.apollo.io/api/v1/auth/health';
const KEY_HEADER = 'x-api-key';
const ORIGIN = 'apollo';
const DETAIL = 'Apollo.io organisation enrichment';
const HTTP_NOT_FOUND = 404;

/** The organisation fields compfinder reads: an explicit allow-list, so people data in a response is never touched. */
interface ApolloOrganisation {
  id?: unknown;
  name?: unknown;
  website_url?: unknown;
  primary_domain?: unknown;
  sanitized_phone?: unknown;
  primary_phone?: { number?: unknown; sanitized_number?: unknown } | null;
  phone?: unknown;
  street_address?: unknown;
  city?: unknown;
  state?: unknown;
  postal_code?: unknown;
  country?: unknown;
  linkedin_url?: unknown;
  facebook_url?: unknown;
  twitter_url?: unknown;
}

/** Country names as Apollo writes them ("United Kingdom"), lower-cased, to their ISO codes. */
const COUNTRY_BY_NAME: ReadonlyMap<string, string> = (() => {
  const names = new Intl.DisplayNames(['en'], { type: 'region' });
  return new Map(getCountries().map((code) => [names.of(code)?.toLowerCase() ?? code, code]));
})();

/** Sanitises one value from the response; null when it isn't a non-empty string. */
function text(value: unknown): string | null {
  const cleaned = typeof value === 'string' ? sanitiseText(value, 'addressLine') : '';
  return cleaned === '' ? null : cleaned;
}

/** The organisation's country code from Apollo's country name, or the lookup's country when Apollo's is missing or unknown. */
function countryCodeOf(organisation: ApolloOrganisation, fallbackCode: string): string {
  const name = text(organisation.country);
  return (name === null ? undefined : COUNTRY_BY_NAME.get(name.toLowerCase())) ?? fallbackCode;
}

/** Apollo's address for the organisation: always its head office, never a branch. */
function headOfficeAddress(organisation: ApolloOrganisation, countryCode: string): AddressValue | null {
  const street = text(organisation.street_address);
  const rawPostcode = text(organisation.postal_code);
  const postcode = rawPostcode === null ? null : countryRules(countryCode).normalisePostcode(rawPostcode) ?? rawPostcode;
  return street === null && postcode === null ? null : {
    lines: street === null ? [] : [street],
    town: text(organisation.city),
    county: text(organisation.state),
    postcode,
    country_code: countryCode,
    formatted: null,
    lat: null,
    lon: null,
  };
}

/** The organisation as one brand record, with the role head-office. */
export function organisationRecord(organisation: ApolloOrganisation, lookupCountryCode: string): SourceRecord | null {
  const countryCode = countryCodeOf(organisation, lookupCountryCode);
  const reference = { recordId: text(organisation.id) ?? undefined, detail: DETAIL };
  const evidence: Evidence[] = [];
  const name = typeof organisation.name === 'string' ? sanitiseText(organisation.name, 'name') : '';
  if (name !== '') {
    evidence.push({ field: 'name', value: name, quality: 'structured', reference });
  }
  const rawWebsite = text(organisation.website_url) ?? text(organisation.primary_domain);
  const website = rawWebsite === null ? null : normaliseUrl(rawWebsite);
  if (website !== null) {
    evidence.push({ field: 'website', value: website, quality: 'structured', reference: { ...reference, url: website.url } });
  }
  const rawPhone = text(organisation.sanitized_phone) ?? text(organisation.primary_phone?.sanitized_number)
    ?? text(organisation.primary_phone?.number) ?? text(organisation.phone);
  const phone = rawPhone === null ? null : normalisePhone(rawPhone, countryCode);
  if (phone !== null) {
    evidence.push({ field: 'phone', value: phone, quality: 'structured', reference });
  }
  const address = headOfficeAddress(organisation, countryCode);
  if (address !== null) {
    evidence.push({ field: 'address', value: address, quality: 'structured', reference });
  }
  for (const url of [organisation.linkedin_url, organisation.facebook_url, organisation.twitter_url]) {
    const cleaned = text(url);
    const social = cleaned === null ? null : parseSocialProfile(cleaned);
    if (social?.kind === 'profile') {
      evidence.push({ field: 'socials', value: social.value, quality: 'structured', reference });
    }
  }
  return evidence.length === 0 ? null : {
    source: 'apollo-io', origin: ORIGIN, subject: reference.recordId ?? name, scope: 'brand', role: 'head-office', evidence,
  };
}

/** The API key; the engine only runs a configured provider. */
function apiKey(context: ProviderContext): string {
  if (context.settings.apiKey === null) {
    throw new ProviderError('auth_failed', 'no API key', 'no_api_key');
  }
  return context.settings.apiKey;
}

/** Calls organisation enrichment for one domain; a 404 is an organisation Apollo doesn't know, not a failure. */
async function enrich(domain: string, context: ProviderContext): Promise<{ organization?: ApolloOrganisation | null }> {
  let response: { organization?: ApolloOrganisation | null };
  try {
    response = await apiRequest(() => context.http.request({
      url: `${APOLLO_ENRICH_URL}?${new URLSearchParams({ domain }).toString()}`,
      kind: 'json',
      headers: { [KEY_HEADER]: apiKey(context) },
    }), API_NAME) as { organization?: ApolloOrganisation | null };
  } catch (error) {
    if (!(error instanceof ProviderError) || error.failureCause !== httpStatusCause(HTTP_NOT_FOUND)) {
      throw error;
    }
    context.logger.debug(`${API_NAME} has no organisation for ${domain}: ${error.detail}`);
    response = {};
  }
  return response;
}

/** Builds the Apollo.io provider: organisation enrichment by domain, organisations only (docs/providers.md). */
export function createApolloProvider(): Provider {
  return {
    declaration: PROVIDER_DECLARATIONS['apollo-io'],
    readiness(knowledge: Knowledge): Readiness {
      return knowledge.query.website !== null || knowledge.fields.website !== undefined
        ? { state: 'ready' }
        : { state: 'waiting', reason: 'no website domain known' };
    },
    maxCalls: () => 1,
    async run(knowledge: Knowledge, context: ProviderContext): Promise<SourceRecord[]> {
      const domain = (knowledge.query.website ?? knowledge.fields.website)?.domain ?? '';
      const organisation = (await enrich(domain, context)).organization;
      const record = typeof organisation === 'object' && organisation !== null ? organisationRecord(organisation, knowledge.query.country) : null;
      return record === null ? [] : [record];
    },
    async check(context: ProviderContext): Promise<void> {
      const health = await apiRequest(() => context.http.request({
        url: APOLLO_HEALTH_URL, kind: 'json', headers: { [KEY_HEADER]: apiKey(context) },
      }), API_NAME) as { is_logged_in?: unknown };
      // The health endpoint answers 200 for a bad key too, with is_logged_in false.
      if (health.is_logged_in !== true) {
        throw new ProviderError('auth_failed', `${API_NAME} health check: the key isn't logged in`, 'auth_rejected');
      }
    },
  };
}
