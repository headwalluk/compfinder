import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { planLookup, runLookup } from '../src/lookup/engine.js';
import type { PeopleDepth } from '../src/lookup/people.js';
import type { QueryInput } from '../src/lookup/query.js';
import { buildResult, type LookupResult } from '../src/lookup/result.js';
import type { TransportRequest } from '../src/net/transport.js';
import { APOLLO_ENRICH_URL } from '../src/providers/apollo-io/index.js';
import { APOLLO_BULK_MATCH_URL, APOLLO_PEOPLE_SEARCH_URL } from '../src/providers/apollo-io/people.js';
import { builtInProviders } from '../src/providers/registry.js';
import { fixtureTransport, type FixtureResponse, type FixtureRoute, type FixtureTransport } from './helpers/fixture-transport.js';
import { makeQuery, testConfig } from './helpers/records.js';
import { quietLogger } from './helpers/stub-providers.js';

const APOLLO_KEY = 'test-apollo-key';
const QUERY: QueryInput = { url: 'https://example.org/' };
const ENRICH_URL = `${APOLLO_ENRICH_URL}?domain=example.org`;
const SEARCH_URL = `${APOLLO_PEOPLE_SEARCH_URL}?per_page=5&page=1&organization_ids%5B%5D=org-example`
  + '&person_seniorities%5B%5D=owner&person_seniorities%5B%5D=founder&person_seniorities%5B%5D=c_suite'
  + '&person_seniorities%5B%5D=partner&person_seniorities%5B%5D=director';
const MATCH_URL = `${APOLLO_BULK_MATCH_URL}?reveal_personal_emails=false&reveal_phone_number=false`;

const SITE: Record<string, FixtureRoute> = {
  'https://example.org/robots.txt': { body: 'User-agent: *\nAllow: /\n', headers: { 'content-type': 'text/plain' } },
  'https://example.org/': { file: 'web-fetch/people/home.html' },
};

/** A JSON fixture response. */
function json(file: string, status = 200): FixtureResponse {
  return { status, file, headers: { 'content-type': 'application/json' } };
}

const APOLLO: Record<string, FixtureRoute> = {
  [ENRICH_URL]: json('apollo/organisation-widgets.json'),
  [SEARCH_URL]: json('apollo/people-search.json'),
  [MATCH_URL]: json('apollo/people-bulk-match.json'),
};

interface FindOptions {
  people?: PeopleDepth;
  variables?: Record<string, string>;
  routes?: Record<string, FixtureRoute>;
  fileText?: string;
}

/** Runs a lookup of example.org against fixtures and builds its result with --explain. */
async function find(options: FindOptions): Promise<{ result: LookupResult; transport: FixtureTransport }> {
  const transport = fixtureTransport(options.routes ?? { ...SITE, ...APOLLO });
  const config = testConfig({
    variables: options.variables ?? { COMPFINDER_APOLLO_API_KEY: APOLLO_KEY }, ...(options.fileText === undefined ? {} : { fileText: options.fileText }),
  });
  const outcome = await runLookup({
    query: makeQuery(QUERY), providers: builtInProviders(config), config, logger: quietLogger, transport, isDownloadSkipped: true,
    ...(options.people === undefined ? {} : { people: options.people }),
  });
  return { result: buildResult(outcome, { isExplain: true }), transport };
}

/** The Apollo requests a lookup made, method and URL. */
function apolloRequests(transport: FixtureTransport): string[] {
  return transport.requests.filter((request) => request.includes('apollo.io'));
}

describe('people: the depth', () => {
  test('with no people setting, Apollo configured means names, and no Apollo key means none', async () => {
    const withApollo = await find({});
    assert.equal(withApollo.result.query.people, 'names');
    const withoutApollo = await find({ variables: {} });
    assert.equal(withoutApollo.result.query.people, 'none');
    assert.deepEqual(withoutApollo.result.people, [], 'no people, not even the site\'s');
  });

  test('the people setting applies, and the caller\'s depth beats it', async () => {
    const setting = await find({ variables: { COMPFINDER_APOLLO_API_KEY: APOLLO_KEY, COMPFINDER_PEOPLE: 'none' } });
    assert.equal(setting.result.query.people, 'none');
    assert.deepEqual(apolloRequests(setting.transport), [`GET ${ENRICH_URL}`]);
    const override = await find({ variables: { COMPFINDER_APOLLO_API_KEY: APOLLO_KEY, COMPFINDER_PEOPLE: 'none' }, people: 'names' });
    assert.equal(override.result.query.people, 'names');
  });

  test('a dry run counts Apollo\'s calls by depth: 1 for the organisation, then 1 to search and 1 to enrich', () => {
    const config = testConfig({ variables: { COMPFINDER_APOLLO_API_KEY: APOLLO_KEY } });
    const callsAt = (people: PeopleDepth): number | undefined => planLookup({
      query: makeQuery(QUERY), providers: builtInProviders(config), config, logger: quietLogger, people,
    }).providers.find((provider) => provider.name === 'apollo-io')?.maxCalls;
    assert.deepEqual([callsAt('none'), callsAt('names'), callsAt('contacts')], [1, 2, 3]);
  });
});

describe('people: the site', () => {
  test('names: Person nodes the business names, or that work for it, with name and title only', async () => {
    const { result } = await find({ variables: { COMPFINDER_PEOPLE: 'names' } });
    assert.deepEqual(result.people.map((person) => [person.name, person.title, person.email, person.linkedin]), [
      ['Alex Foster', 'Head of Operations', null, null],
      ['Jane Smith', 'Founder', null, null],
      ['Sam Jones', 'Sales Director', null, null],
    ]);
    assert.ok(result.people.every((person) => person.rules[0] === 'person.single-structured' && person.sources.join() === 'web-fetch'));
    assert.ok(!JSON.stringify(result).includes('Guest Writer'), 'a blog post\'s author isn\'t one of the business\'s people');
  });

  test('contacts: a Person node\'s own email and LinkedIn; a personal email elsewhere on the page is still withheld', async () => {
    const { result } = await find({ variables: { COMPFINDER_PEOPLE: 'contacts' } });
    const jane = result.people.find((person) => person.name === 'Jane Smith');
    assert.deepEqual(jane?.email, { address: 'jane.smith@example.org', status: null });
    assert.equal(jane?.linkedin, 'https://www.linkedin.com/in/jane-smith-example');
    assert.equal(result.fields.email.value, 'hello@example.org');
    assert.ok(!JSON.stringify(result).includes('chris.brown'));
    assert.ok(result.warnings.some((warning) => /1 possibly personal email/.test(warning)));
  });
});

describe('people: Apollo', () => {
  test('names: one free search for the organisation\'s senior people, never an enrichment; surnames masked', async () => {
    const seen: TransportRequest[] = [];
    const { result, transport } = await find({
      routes: { ...APOLLO, [SEARCH_URL]: (request) => {
        seen.push(request);
        return json('apollo/people-search.json');
      } },
      variables: { COMPFINDER_APOLLO_API_KEY: APOLLO_KEY, COMPFINDER_PEOPLE: 'names' },
    });
    assert.deepEqual(apolloRequests(transport), [`GET ${ENRICH_URL}`, `POST ${SEARCH_URL}`]);
    assert.equal(seen[0]?.headers['x-api-key'], APOLLO_KEY);
    assert.deepEqual(result.people.map((person) => [person.name, person.last_name, person.confidence, person.rules]), [
      ['Jane S.', null, 30, ['person.masked']],
      ['Robin H.', null, 30, ['person.masked']],
      ['Sam J.', null, 30, ['person.masked']],
    ]);
  });

  test('contacts: one bulk enrichment of the people found; former staff dropped, and no phone or personal email read', async () => {
    const bodies: Array<string | null> = [];
    const { result, transport } = await find({
      routes: { ...APOLLO, [MATCH_URL]: (request) => {
        bodies.push(request.body);
        return json('apollo/people-bulk-match.json');
      } },
      variables: { COMPFINDER_APOLLO_API_KEY: APOLLO_KEY, COMPFINDER_PEOPLE: 'contacts' },
    });
    assert.deepEqual(apolloRequests(transport), [`GET ${ENRICH_URL}`, `POST ${SEARCH_URL}`, `POST ${MATCH_URL}`]);
    assert.deepEqual(JSON.parse(bodies[0] ?? '{}'), { details: [{ id: 'p1' }, { id: 'p2' }, { id: 'p3' }] });
    assert.deepEqual(result.people.map((person) => person.name), ['Jane Smith', 'Robin H.']);
    const [jane] = result.people;
    assert.deepEqual(jane?.email, { address: 'jane.smith@example.org', status: 'verified' });
    assert.equal(jane?.seniority, 'founder');
    assert.equal(jane?.linkedin, 'https://www.linkedin.com/in/jane-smith-example');
    const output = JSON.stringify(result);
    for (const unwanted of ['7700900123', 'jane.private', 'gmail', 'Sam', 'newemployer']) {
      assert.ok(!output.includes(unwanted), `${unwanted} must not appear`);
    }
    assert.equal(result.providers.find((provider) => provider.name === 'apollo-io')?.metered_calls, 3);
  });

  test('the site and Apollo naming the same person agree, capped at the business\'s confidence', async () => {
    const { result } = await find({ routes: { ...SITE, ...APOLLO }, variables: { COMPFINDER_APOLLO_API_KEY: APOLLO_KEY, COMPFINDER_PEOPLE: 'contacts' } });
    const jane = result.people.find((person) => person.name === 'Jane Smith');
    assert.deepEqual(jane?.rules, ['person.independent-agreement', 'person.brand-cap'], 'nothing independent confirms the business here');
    assert.equal(jane?.confidence, result.identity.confidence);
    assert.deepEqual(jane?.sources, ['web-fetch', 'apollo-io']);
    assert.equal(jane?.title, 'Founder', 'the site\'s own words first');
    assert.equal(jane?.evidence?.length, 2);
  });

  test('a key without the people endpoints keeps the organisation, with a warning naming the scopes', async () => {
    const { result } = await find({
      routes: { ...APOLLO, [SEARCH_URL]: { status: 403, body: '{"error_details":{"code":"AUTH.AUTHORIZATION.ENDPOINT_ACCESS_DENIED"}}' } },
      variables: { COMPFINDER_APOLLO_API_KEY: APOLLO_KEY, COMPFINDER_PEOPLE: 'contacts' },
    });
    assert.equal(result.providers.find((provider) => provider.name === 'apollo-io')?.status, 'ok');
    assert.equal(result.fields.name.sources.includes('apollo-io'), true);
    assert.ok(result.warnings.some((warning) => warning.includes('api/v1/mixed_people/api_search')));
    assert.deepEqual(result.people, []);
  });

  test('a budget that runs out before the enrichment keeps the organisation and says the people weren\'t looked up', async () => {
    const { result, transport } = await find({
      routes: { ...APOLLO },
      variables: { COMPFINDER_APOLLO_API_KEY: APOLLO_KEY, COMPFINDER_PEOPLE: 'contacts' },
      fileText: '[budgets]\nmetered_calls_per_lookup = 2\n',
    });
    assert.deepEqual(apolloRequests(transport), [`GET ${ENRICH_URL}`, `POST ${SEARCH_URL}`]);
    assert.equal(result.fields.name.sources.includes('apollo-io'), true);
    assert.ok(result.warnings.some((warning) => /people weren't looked up: the metered call budget ran out/.test(warning)));
  });
});
