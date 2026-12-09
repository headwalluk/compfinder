import type { FieldName } from '../lookup/fields.js';

/** Built-in providers, in the order they are listed. */
export const PROVIDER_NAMES = ['web-fetch', 'google-places-api', 'brave-search-api', 'apollo-io'] as const;

export type ProviderName = (typeof PROVIDER_NAMES)[number];

export const PROVIDER_STAGES = ['discover', 'site', 'place', 'enrich'] as const;

export type ProviderStage = (typeof PROVIDER_STAGES)[number];

/** What a provider is and needs, known without running it. */
export interface ProviderDeclaration {
  name: ProviderName;
  summary: string;
  stage: ProviderStage;
  metered: boolean;
  /** Environment variable holding the provider's API key; null when it needs none. */
  credentialVariable: string | null;
  /** Query inputs or earlier evidence the provider can work from. */
  inputs: readonly string[];
  supplies: readonly FieldName[];
  /** Whether it can name people at the business (docs/people.md). */
  suppliesPeople: boolean;
  /** Whether it reports the credits its API charged (Apollo); otherwise its cost is its metered calls. */
  countsCredits: boolean;
}

export const PROVIDER_DECLARATIONS: Readonly<Record<ProviderName, ProviderDeclaration>> = {
  'web-fetch': {
    name: 'web-fetch',
    summary: 'Reads the business\'s own pages: schema.org markup, links, icons and text.',
    stage: 'site',
    metered: false,
    credentialVariable: null,
    inputs: ['url'],
    supplies: ['name', 'website', 'address', 'phone', 'email', 'logo', 'socials'],
    suppliesPeople: true,
    countsCredits: false,
  },
  'google-places-api': {
    name: 'google-places-api',
    summary: 'Google Places API (New): place candidates, details and normalised addresses.',
    stage: 'place',
    metered: true,
    credentialVariable: 'COMPFINDER_GOOGLE_PLACES_API_KEY',
    inputs: ['place_id', 'name', 'postcode', 'address', 'phone'],
    supplies: ['name', 'website', 'address', 'phone', 'place_id'],
    suppliesPeople: false,
    countsCredits: false,
  },
  'brave-search-api': {
    name: 'brave-search-api',
    summary: 'Brave Search API web results: the likely website and branch pages.',
    stage: 'discover',
    metered: true,
    credentialVariable: 'COMPFINDER_BRAVE_SEARCH_API_KEY',
    inputs: ['name', 'postcode', 'address'],
    supplies: ['website'],
    suppliesPeople: false,
    countsCredits: false,
  },
  'apollo-io': {
    name: 'apollo-io',
    summary: 'Apollo.io organisation enrichment by domain, and the people at it when the people depth asks.',
    stage: 'enrich',
    metered: true,
    credentialVariable: 'COMPFINDER_APOLLO_API_KEY',
    inputs: ['website'],
    supplies: ['name', 'website', 'address', 'phone', 'socials'],
    suppliesPeople: true,
    countsCredits: true,
  },
};

/** Default order in which providers win a field when nothing else settles it; first wins. */
export const DEFAULT_FIELD_PRIORITY: Readonly<Record<FieldName, readonly ProviderName[]>> = {
  name: ['web-fetch', 'google-places-api', 'apollo-io'],
  website: ['web-fetch', 'google-places-api', 'brave-search-api', 'apollo-io'],
  address: ['google-places-api', 'web-fetch', 'apollo-io'],
  phone: ['web-fetch', 'google-places-api', 'apollo-io'],
  email: ['web-fetch'],
  logo: ['web-fetch'],
  place_id: ['google-places-api'],
  socials: ['web-fetch', 'apollo-io'],
};

/** Narrows a string to a ProviderName. */
export function isProviderName(value: string): value is ProviderName {
  return (PROVIDER_NAMES as readonly string[]).includes(value);
}
