import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { planLookup, runLookup } from '../src/lookup/engine.js';
import type { PeopleDepth } from '../src/lookup/people.js';
import type { QueryInput } from '../src/lookup/query.js';
import { buildResult, type LookupResult } from '../src/lookup/result.js';
import type { TransportRequest } from '../src/net/transport.js';
import { APOLLO_ENRICH_URL, createApolloProvider } from '../src/providers/apollo-io/index.js';
import { APOLLO_BULK_MATCH_URL, APOLLO_PEOPLE_SEARCH_URL } from '../src/providers/apollo-io/people.js';
import { builtInProviders } from '../src/providers/registry.js';
import { fixtureTransport, type FixtureResponse, type FixtureRoute, type FixtureTransport } from './helpers/fixture-transport.js';
import { makeQuery, testConfig } from './helpers/records.js';
import { quietLogger, stubProvider } from './helpers/stub-providers.js';
import { websiteRecord } from '../src/providers/search/common.js';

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
    assert.ok(result.people.every((person) => person.scope === 'brand'), 'a one-office business\'s people are the business\'s');
  });

  test('a branch\'s people stay with the branch: on a page of branches, only the chosen one\'s come back, scoped branch', async () => {
    const transport = fixtureTransport({
      'https://example.org/robots.txt': SITE['https://example.org/robots.txt'] as FixtureRoute,
      'https://example.org/branches/': { file: 'web-fetch/people/branches.html' },
    });
    const config = testConfig({ variables: { COMPFINDER_PEOPLE: 'names' } });
    const outcome = await runLookup({
      query: makeQuery({ url: 'https://example.org/branches/', postcode: 'RG1 2AA' }), providers: builtInProviders(config), config,
      logger: quietLogger, transport, isDownloadSkipped: true,
    });
    const result = buildResult(outcome, { isExplain: false });
    assert.equal(result.fields.address.value === null ? null : (result.fields.address.value as { postcode: string }).postcode, 'RG1 2AA');
    assert.deepEqual(result.people.map((person) => [person.name, person.scope]), [['Rita Reading', 'branch']]);
  });

  test('contacts: a Person node\'s own email and LinkedIn; a personal email elsewhere on the page is a field conflict, not a person', async () => {
    const { result } = await find({ variables: { COMPFINDER_PEOPLE: 'contacts' } });
    const jane = result.people.find((person) => person.name === 'Jane Smith');
    assert.deepEqual(jane?.email, { address: 'jane.smith@example.org', status: null });
    assert.equal(jane?.linkedin, 'https://www.linkedin.com/in/jane-smith-example');
    assert.equal(result.fields.email.value, 'hello@example.org');
    assert.ok(result.fields.email.conflicts.some((conflict) => conflict.value === 'chris.brown@example.org'));
    assert.ok(!JSON.stringify(result.people).includes('chris.brown'));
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

  test('credits: 1 for the organisation, plus what bulk_match says it consumed; null for providers that don\'t count them', async () => {
    const contacts = await find({ variables: { COMPFINDER_APOLLO_API_KEY: APOLLO_KEY, COMPFINDER_PEOPLE: 'contacts' } });
    assert.equal(contacts.result.providers.find((provider) => provider.name === 'apollo-io')?.credits, 3, 'credits_consumed is 2 in the fixture');
    assert.equal(contacts.result.providers.find((provider) => provider.name === 'web-fetch')?.credits, null);
    const names = await find({ variables: { COMPFINDER_APOLLO_API_KEY: APOLLO_KEY, COMPFINDER_PEOPLE: 'names' } });
    assert.equal(names.result.providers.find((provider) => provider.name === 'apollo-io')?.credits, 1, 'the search is free');
    const withoutCount = await find({
      routes: { ...SITE, ...APOLLO, [MATCH_URL]: { status: 200, body: '{"matches":[{"id":"p1","first_name":"Jane","last_name":"Smith"}]}', headers: { 'content-type': 'application/json' } } },
      variables: { COMPFINDER_APOLLO_API_KEY: APOLLO_KEY, COMPFINDER_PEOPLE: 'contacts' },
    });
    assert.equal(withoutCount.result.providers.find((provider) => provider.name === 'apollo-io')?.credits, 2, 'without credits_consumed, one per match');
  });

  test('a dry run gives the most credits: 1 for the organisation, plus max_people at contacts', () => {
    const config = testConfig({ variables: { COMPFINDER_APOLLO_API_KEY: APOLLO_KEY } });
    const planAt = (people: PeopleDepth): ReturnType<typeof planLookup> => planLookup({
      query: makeQuery(QUERY), providers: builtInProviders(config), config, logger: quietLogger, people,
    });
    assert.deepEqual([planAt('names').maxCredits, planAt('contacts').maxCredits], [1, 6]);
    assert.equal(planAt('contacts').providers.find((provider) => provider.name === 'web-fetch')?.maxCredits, null);
    const tightConfig = testConfig({ variables: { COMPFINDER_APOLLO_API_KEY: APOLLO_KEY }, fileText: '[budgets]\nmetered_calls_per_lookup = 2\n' });
    const tight = planLookup({ query: makeQuery(QUERY), providers: builtInProviders(tightConfig), config: tightConfig, logger: quietLogger, people: 'contacts', only: ['apollo-io'] });
    assert.deepEqual([tight.maxMeteredCalls, tight.maxCredits], [2, 1], 'two calls can\'t reach the paid enrichment');
  });

  test('every person carries Apollo\'s id, the same masked or enriched, and a scope', async () => {
    const names = await find({ variables: { COMPFINDER_APOLLO_API_KEY: APOLLO_KEY, COMPFINDER_PEOPLE: 'names' }, routes: { ...APOLLO } });
    const contacts = await find({ variables: { COMPFINDER_APOLLO_API_KEY: APOLLO_KEY, COMPFINDER_PEOPLE: 'contacts' }, routes: { ...APOLLO } });
    assert.equal(names.result.people.find((person) => person.name === 'Jane S.')?.ids.apollo, 'p1');
    assert.equal(contacts.result.people.find((person) => person.name === 'Jane Smith')?.ids.apollo, 'p1');
    assert.ok(contacts.result.people.every((person) => person.scope === 'brand'));
    const siteOnly = await find({ variables: { COMPFINDER_PEOPLE: 'names' } });
    assert.ok(siteOnly.result.people.every((person) => person.ids.apollo === null));
  });

  test('the lookup\'s seniorities replace the setting in the search', async () => {
    const managerSearch = `${APOLLO_PEOPLE_SEARCH_URL}?per_page=5&page=1&organization_ids%5B%5D=org-example&person_seniorities%5B%5D=manager`;
    const transport = fixtureTransport({ ...APOLLO, [managerSearch]: json('apollo/people-search.json') });
    const config = testConfig({ variables: { COMPFINDER_APOLLO_API_KEY: APOLLO_KEY } });
    await runLookup({
      query: makeQuery(QUERY), providers: builtInProviders(config), config, logger: quietLogger, transport, isDownloadSkipped: true,
      people: 'names', seniorities: ['manager'], only: ['apollo-io'],
    });
    assert.deepEqual(apolloRequests(transport), [`GET ${ENRICH_URL}`, `POST ${managerSearch}`]);
  });

  test('contacts wait for a confirmed website: a search hit alone buys no contact details, and says so', async () => {
    const config = testConfig({ variables: { COMPFINDER_APOLLO_API_KEY: APOLLO_KEY, COMPFINDER_BRAVE_SEARCH_API_KEY: 'test-brave-key' } });
    const searchHit = websiteRecord('brave-search-api', { url: 'https://example.org/', title: 'Example Widgets' }, 'Brave web search');
    const transport = fixtureTransport({ ...APOLLO });
    const outcome = await runLookup({
      query: makeQuery({ name: 'Example Widgets' }), config, logger: quietLogger, transport, isDownloadSkipped: true, people: 'contacts',
      providers: [stubProvider('brave-search-api', { records: searchHit === null ? [] : [searchHit] }), createApolloProvider(config.apollo)],
      only: ['brave-search-api', 'apollo-io'],
    });
    const result = buildResult(outcome, { isExplain: false });
    assert.ok(outcome.records.some((each) => each.source === 'apollo-io'), 'Apollo ran on the search hit, scored 40 at that point');
    assert.deepEqual(apolloRequests(transport), [`GET ${ENRICH_URL}`, `POST ${SEARCH_URL}`], 'no bulk_match');
    assert.equal(result.query.people, 'contacts');
    assert.equal(result.query.people_held_back, 'identity_unconfirmed');
    assert.ok(result.people.every((person) => person.last_name === null));
    assert.equal(result.providers.find((provider) => provider.name === 'apollo-io')?.credits, 1);
    assert.ok(result.warnings.some((warning) => /contact details weren't bought/.test(warning)));
    const given = await find({ variables: { COMPFINDER_APOLLO_API_KEY: APOLLO_KEY, COMPFINDER_PEOPLE: 'contacts' } });
    assert.equal(given.result.query.people_held_back, null, 'a website given as url is the caller\'s own: no gate');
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

  test('a key without bulk_match keeps the searched names, masked, with a warning naming that endpoint', async () => {
    const { result } = await find({
      routes: { ...APOLLO, [MATCH_URL]: { status: 403, body: '{"error_details":{"code":"AUTH.AUTHORIZATION.ENDPOINT_ACCESS_DENIED"}}' } },
      variables: { COMPFINDER_APOLLO_API_KEY: APOLLO_KEY, COMPFINDER_PEOPLE: 'contacts' },
    });
    assert.deepEqual(result.people.map((person) => person.name), ['Jane S.', 'Robin H.', 'Sam J.']);
    assert.ok(result.warnings.some((warning) => /contact details weren't looked up \(auth_failed\).*api\/v1\/people\/bulk_match/.test(warning)));
    assert.equal(result.providers.find((provider) => provider.name === 'apollo-io')?.credits, 1);
  });

  test('a fractional credits_consumed is reported as Apollo gave it', async () => {
    const { result } = await find({
      routes: { ...APOLLO, [MATCH_URL]: { status: 200, body: '{"credits_consumed":0.5,"matches":[{"id":"p1","first_name":"Jane","last_name":"Smith"}]}', headers: { 'content-type': 'application/json' } } },
      variables: { COMPFINDER_APOLLO_API_KEY: APOLLO_KEY, COMPFINDER_PEOPLE: 'contacts' },
    });
    assert.equal(result.providers.find((provider) => provider.name === 'apollo-io')?.credits, 1.5);
  });

  test('a budget that runs out before the enrichment keeps the organisation and the searched names, and says why', async () => {
    const { result, transport } = await find({
      routes: { ...APOLLO },
      variables: { COMPFINDER_APOLLO_API_KEY: APOLLO_KEY, COMPFINDER_PEOPLE: 'contacts' },
      fileText: '[budgets]\nmetered_calls_per_lookup = 2\n',
    });
    assert.deepEqual(apolloRequests(transport), [`GET ${ENRICH_URL}`, `POST ${SEARCH_URL}`]);
    assert.equal(result.fields.name.sources.includes('apollo-io'), true);
    assert.ok(result.warnings.some((warning) => /contact details weren't looked up: the metered call budget ran out/.test(warning)));
    assert.equal(result.people.length, 3, 'the free search\'s masked names are kept');
  });
});
