# People

This page is for people running compfinder and for the code calling it: how a lookup finds the
people of interest at a business (its owners, founders and directors), what that costs, and
what comes back.

## Depth

How far a lookup goes is one setting, the **people depth**. Each depth includes the ones before
it; you choose one.

| Depth | Sources | Apollo credits for people | Each person has |
|---|---|---|---|
| `none` | none | 0 | no people |
| `names` | the site's markup, Apollo's people search | 0 | name and title. When only Apollo's search names someone, their surname is masked ("Jane S.") |
| `contacts` | as `names`, plus Apollo's enrichment | 1 per person enriched | full name, title, seniority, LinkedIn profile and work email |

These are on top of Apollo's organisation enrichment, which runs at every depth whenever
`apollo-io` is configured and a website is known, and costs one credit when Apollo knows the
organisation.

Set it in three ways, each overriding the one before:

- `people` in `config.toml`, or `COMPFINDER_PEOPLE` ([configuration.md](configuration.md)). The
  default is `auto`: `names` when `apollo-io` is configured, `none` otherwise. So without an
  Apollo key nothing changes, and the default spends no credits on people;
- `--people=none|names|contacts` on `find` ([cli.md](cli.md));
- `people` in the library's `find(query, options)`, typed `PeopleDepth`, with the list of
  depths exported as `PEOPLE_DEPTHS` ([library.md](library.md)).

The depth a lookup ran at is in the result as `query.people`, so "no people found" can be told
from "people weren't looked for".

Phone numbers for people aren't available yet.

## Sources

### The business's own site

`web-fetch` reads schema.org `Person` markup on the pages it already reads: people a business
block names as `founder`, `employee`, `member` or `contactPoint`, and people whose `worksFor` is
the business. No page is fetched for people alone, and people are never guessed from text. A
`Person` that isn't tied to the business, such as a blog post's author, is ignored.

At `contacts`, a person's own `email` and LinkedIn profile (`sameAs`) are read from their
`Person` node. An email elsewhere on the page isn't tied to a person: it's evidence for
`fields.email`, marked `kind: possibly-personal` when it doesn't look like a role address
([output.md](output.md)).

### Apollo.io

With `apollo-io` configured, after the organisation enrichment ([providers.md](providers.md)):

1. **People search** (free): the business's people at the seniorities in
   `providers.apollo-io.seniorities` (by default owner, founder, C-suite, partner and director),
   up to `providers.apollo-io.max_people` (default 5). Apollo masks surnames here. One lookup can
   ask for other seniorities with `--seniorities=manager,director` or the library's
   `seniorities` option: a branch's useful contact is often a `manager`.
2. **Enrichment** (`contacts` only): one call for everyone the search found, with full name,
   LinkedIn and work email. Apollo charges one credit per person it matches. Apollo's search
   also finds people who used to work there; anyone whose current employer isn't the business
   is left out. Phones and personal emails are never asked for.

So at `contacts` Apollo makes three metered calls per lookup (the organisation, the search, the
enrichment), and spends up to 1 + `max_people` credits. `find --dry-run` (and the library's
`plan()`) gives the most calls and the most credits; the result's `credits` on `apollo-io` says
what was spent ([output.md](output.md#providers)).

### Paying only for the right business

At `contacts`, Apollo's enrichment runs only when the website is confirmed: given in the query
(`--url`, the library's `url`), or found and already scoring at least 60 before Apollo runs.
A website from a search hit alone scores less, and could belong to another business, so the
lookup stops at the free search: masked names, no credits spent on people, a warning, and
`query.people_held_back` set to `identity_unconfirmed`. To get the contact details, look up
again with the website you trust as the url.

The key needs these endpoints:

| Endpoint | Needed for |
|---|---|
| `api/v1/organizations/enrich` | the organisation, always |
| `api/v1/mixed_people/api_search` | `names` and `contacts` |
| `api/v1/people/bulk_match` | `contacts` |

A key without the people endpoints still gets the organisation; a warning names what's missing.
A key with the search but not `bulk_match` gets the masked names, with a warning. If the
metered-call budget runs out before a people step, the organisation and anything already found
are kept, and a warning says which step didn't run.

## What comes back

The result's `people` list, most senior first ([output.md](output.md#people)):

```json
"people": [
  {
    "name": "Jane Smith", "first_name": "Jane", "last_name": "Smith",
    "title": "Founder", "seniority": "founder",
    "email": { "address": "jane.smith@example.com", "status": "verified" },
    "linkedin": "https://www.linkedin.com/in/jane-smith-example",
    "ids": { "apollo": "5f2a0c9e1b3d4a0001a1b2c3" }, "scope": "brand",
    "confidence": 100, "sources": ["web-fetch", "apollo-io"],
    "rules": ["person.independent-agreement"], "reasons": ["web-fetch and apollo-io agree"]
  }
]
```

- The site and Apollo naming the same person (same first and last name) is one person, and
  scores 100. One source alone scores 60. A masked name from Apollo's search alone scores 30.
  No one can score higher than the business itself ([confidence.md](confidence.md#people)).
- `ids.apollo` is Apollo's id for the person, the same across lookups and whether the name is
  masked or not: match a later lookup's people to ones you've stored on it, not on the name.
  It's `null` for someone only the site names.
- `scope` is `brand` for people of the business as a whole, and `branch` for people a branch's
  own markup names (on its own page, or on a page listing several branches, where only the
  chosen branch's people come back). Apollo's people are always the organisation's, so on a
  branch lookup they're the group's head office's.
- `email.status` is Apollo's verdict (`verified`, `guessed` and so on), or `null` from the site.
- An email whose domain isn't the business's website's is dropped, so a Gmail address never
  comes back.
- In CSV, a lookup with people has one row per person, with the business's columns repeated
  ([output.md](output.md#csv)).

## Personal data

People's names, titles, work emails and LinkedIn profiles are personal data. compfinder returns
them only at the depth you ask for, and never writes them to its logs. Apollo's answers are never
cached; the site's public pages are cached for an hour, as always. Storing
and using them lawfully (UK GDPR, the provider's terms) is the job of whatever stores the results,
such as your CRM. B2B prospecting usually relies on legitimate interest, which puts duties on you,
not on compfinder.
