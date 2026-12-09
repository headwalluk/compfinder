# Using compfinder from an AI agent

This page is for an AI agent (or whoever writes its instructions) using compfinder to check
and fill in business records: a list of sales leads, a CRM export, a spreadsheet of branches.
It covers how to prepare the input, how to run a batch without wasting paid calls, and how to
decide what to do with each result. The full contracts are in [output.md](output.md) (the
result's shape), [confidence.md](confidence.md) (what the scores mean) and [cli.md](cli.md)
(every option). Code that embeds compfinder as a library should read [library.md](library.md).

compfinder is deterministic and makes no LLM calls. It gathers evidence, scores how well the
sources agree, and returns everything it found, even when the score is low. The judgement about
what to do with a record is yours.

## Before the first batch

```sh
compfinder providers list     # which providers are configured; no network calls
compfinder providers check    # one cheap live call per configured provider, to prove the keys
```

There are four providers:

| Provider | What it adds | Cost |
|---|---|---|
| `web-fetch` | Reads the business's own site: name, address, phone, email, logo, socials | Free |
| `google-places-api` | Google's listing: place ID, Google's address and phone, and a second, independent source | One metered call per lookup |
| `brave-search-api` | Finds the website when the record has none | One metered call, only when no website is known |
| `apollo-io` | Apollo's organisation record: a second, independent source for phone, address and socials. With a people depth, the business's senior people ([people.md](people.md)) | One metered call (one Apollo credit), once a website is known. People add a free search, and at `contacts` one more call at a credit per person |

Without Google, nothing can confirm what a site says about itself, so most scores stop at 60.
Without Brave, a record with no website relies on Google to supply one.

## Preparing the input

Each lookup is one line of JSON (JSONL). Every value is a string:

```json
{"id": "row-17", "name": "Example Estates Reading", "url": "https://example.com/branches/reading/", "postcode": "RG1 1AA"}
{"id": "row-18", "name": "Example Estates", "address": "12 High Street, Wokingham", "phone": "0118 496 0123"}
{"id": "row-19", "name": "Example Plumbing Ltd", "postcode": "SW1A 1AA"}
```

| Key | Put here | Leave it out when |
|---|---|---|
| `id` | Your row's key, copied back to the result so you can join them. A string or a number | Never: always set it |
| `name` | The business or branch name, as the record has it. Typos are tolerated | Missing |
| `url` | The business's **own** website, ideally the branch's own page | It's a Facebook page, a Google Maps link, a directory listing (Yell, Checkatrade, Rightmove, Zoopla…), or any site that isn't the business's own. compfinder would read that page as if it were the business's site |
| `postcode` | The postcode, when it's in its own column | It's inside `address`: compfinder finds it there |
| `address` | The address as one line of text | Missing |
| `phone` | The phone number as written: `0118 496 0123` or `+44 118 496 0123` | Missing |
| `place_id` | A Google place ID (`ChIJ…`), if the record somehow has one | Anything else, including a Maps link |
| `country` | A two-letter ISO country code (`GB`, `IE`, `US`), when the row isn't in the configured country (usually `GB`). `UK` is read as `GB`, with a warning; a code that isn't a real country (`XX`) makes the line `input.bad_value` | The row is in the default country |

Rules worth following:

- **Drop empty and unreadable values** rather than sending placeholders like `"N/A"`, `"TBC"`
  or `"-"`. Empty strings are ignored, but a `url`, `postcode`, `phone`, `place_id` or `country`
  that can't be read makes the **whole line** an `input.bad_value` error, with a problem saying
  which value. Check those five before sending: a postcode must be valid for the row's country,
  a phone number must be a real number for it, and a URL must be a web address.
- **Send only these keys.** Any other key makes the line an `input.bad_value` error, and so
  does a number where a string belongs (except `id`). `null` counts as absent.
- **One business per line.** If a row really holds two businesses, split it.
- **Give the most specific thing you have.** A branch's own page, a postcode or a phone number
  pins down one place. A chain's home page with no location returns the head office.

The minimum is a name with a location (postcode, address or phone), or a URL, or a phone number,
or a place ID. A name alone needs Brave to find the website.

## Running a batch

Cost it first. A dry run makes no calls and reports the most metered calls each line could make:

```sh
compfinder find --input=leads.jsonl --dry-run --output=json > plan.jsonl
```

The summary on stderr gives the total. Then run it with a ceiling on the whole batch:

```sh
compfinder find --input=leads.jsonl --output=json --no-download \
  --concurrency=4 --max-metered-calls-total=500 > results.jsonl 2> run.log
```

- **stdout** gets exactly one JSON line per input line, in input order. Match results back to
  rows by `id`.
- **stderr** gets logs and a closing summary: `Batch: N lines, E with errors, M metered calls.`
  `E` counts every line with `ok: false`: bad input, and every line whose `error` is set.
- **Exit code**: a batch exits 0 when it ran, even if some lines had errors. Per-line problems
  are in each line's `ok` and `error`. Exit 2 means the command itself was wrong (a bad option,
  an unreadable input file), and exit 3 means the configuration is invalid.
- **`--no-download`** skips saving logo images to disk. The logo's URL is still returned.
  Leave it off only if you want the image files.
- **`--concurrency`** (1 to 16) is the number of lookups in flight. Each lookup reads its site
  one page at a time, but separate lookups don't wait for each other, even on the same site. For
  a list where many rows share one website (a chain's branches), keep it at 1 or 2, so the site
  sees a few requests at a time rather than a burst. For rows on different sites, 4 is a
  reasonable start.
- **The budget**: once `--max-metered-calls-total` is spent, Google, Brave and Apollo are skipped with
  reason `over budget` and `web-fetch` carries on. Re-run those lines later rather than
  treating them as not found.
- **Re-running is cheap for sites**: pages are cached for an hour, so a re-run within the hour
  costs no fetches. Google, Brave and Apollo answers aren't cached, so a re-run costs those calls again.

`--input=-` reads the JSONL from stdin.

## Reading a result

Each output line is the JSON result described in [output.md](output.md), with `id` and `ok` at
the front. The parts that matter for a decision:

| Path | What it tells you |
|---|---|
| `ok`, `error.code` | Whether the lookup ran. `ok: false` is a broken line or a total failure, not "not found" |
| `identity.confidence` | 0 to 100: how sure compfinder is that the evidence is about the business in your row |
| `identity.rules` | Why: the rule IDs behind that number (below) |
| `identity.candidates` | When several places tied, all of them |
| `fields.<field>.value` | The best value for each of `name`, `website`, `address`, `phone`, `email`, `logo`, `place_id`, `socials` |
| `fields.<field>.confidence` | How well the sources agree on that value. Never higher than the identity |
| `fields.<field>.sources` | Which providers gave it. `query` means your own input |
| `fields.<field>.conflicts` | The values that lost, with their sources: an old phone number, a moved address |
| `warnings` | Sentences written for you to read: a business Google lists as closed, a name that doesn't match, a head office returned for a chain |
| `providers[].status` | What each provider did: `ok`, `skipped` (with `reason`), or a failure such as `blocked` |

Match on codes and rule IDs, never on the wording of messages, reasons or warnings. Those can
change; the codes are versioned.

### What the scores mean

The numbers are agreement between independent sources, not a probability and not a measure of
how good a lead is. The ones you'll see most:

| Score | Typically means | A sensible default |
|---|---|---|
| 100 | Two independent sources agree (the site and Google), or a source confirms something you supplied | Use it. For a branch of a chain, check `identity.rules`: `identity.input-confirmed` means your branch page, postcode or phone was confirmed, which is the strongest answer |
| 60 | One source, from structured data. Usually the site alone, which nothing else has confirmed | Usable. Check it if it matters |
| 40 | One source from loose page content, or a name mismatch (below) | Read the reasons before using it |
| 30 | A branch was asked for, but the value only came from the head office | Treat it as the head office's, not the branch's |
| 20 | Only your own input; nothing confirmed it | Unverified |
| 0 | Nothing found | Not found, or not findable from what you gave |

Some fields are usually lower by nature: Google never gives emails, so an email from the site is
60 at best, and socials usually come from the site alone too.

### The identity rules to act on

| Rule in `identity.rules` | What happened | What to do |
|---|---|---|
| `identity.input-confirmed` | A place ID, phone, postcode or branch page from your row was confirmed | Trust the identity |
| `identity.independent-agreement` | The site and Google describe the same place | Trust the identity |
| `identity.single-structured` | Only one source (usually the site) | Fine for most uses; Google would confirm it |
| `identity.name-mismatch` | The website you gave is confirmed, but the name isn't, even allowing for typos. Capped at 40 | Often a trading name, a rebrand or a parent company. Compare your name with `fields.name.value` and decide |
| `identity.tie` | Several places match equally, for example two branches when you gave no location | Look at `identity.candidates`, then re-run with a postcode, phone or branch URL. A tie from a place search lists at most five, and its reason says there may be more. When the URL you gave is an area page listing several branches, a warning says so, and the candidates are the branches it links to that Google found: pick one, or split the row |
| `identity.chain` | You gave a chain's home page, no location, and several of its places match (or only a branch's Google listing does) | The row is the whole chain. Use the brand fields (name, website, logo, socials), which keep the site's confidence; address, phone and place ID are empty, and `identity.candidates` lists some of its places. `identity.confidence` is low because no one place is meant, not because the business is in doubt |
| `identity.co-listed` | Several listings are one place: they share one address and phone (a branch's sales and lettings listings), or one name and website page close together | Treat it as one place: it is. The first listing provides the fields |
| `identity.unlinked-listing` | A name-only lookup found one Google listing for the name, but it has no website, and nothing on the site ties it to the business. Capped at 30 | Often the right place with an incomplete Google profile, but check: the address and phone are Google's alone, and may be stale or another business's. The warning names the listing |
| `identity.site-brand-only` | You gave an inner page (an agent's profile on a franchise network's site), but all it gives is the site's own brand: a name and logo, no address or phone. Capped at 40 | The name is often the network's, not the business's. Keep the row's own name; look for the business's own listing |
| `identity.head-office-only` | You asked about a branch, but the site only describes its head office (an online agent's town page) | The address and phone are the head office's. Don't store them as the branch's; look for the branch's own listing, or keep the row with only the brand fields |
| `identity.head-office` | You gave a chain's home page and no location | The result is the head office, scored as usual (60 from the site alone, 100 when Google agrees). For a branch, give its page or postcode |
| `identity.none` | Nothing matched, or everything found contradicted your row | Check the input. A wrong URL or a stale phone is the usual cause |

## Branches of one business

For a list of branches that share one website:

- Give each branch's **own page** as `url` when you have it
  (`https://example.com/branches/reading/`). That's the strongest key there is.
- Otherwise give the chain's site with the branch's **postcode** or **phone**. compfinder reads
  the site's branch listings and picks the matching branch.
- Give the **branch's name** as the row has it ("Example Estates Reading"). The chain's name alone
  matches every branch equally.
- A home page with no location returns the **head office**, with the `identity.head-office`
  rule and a warning. If you meant a branch, that row needs more location data.
- A value that only the head office supplies is capped at 30 for a branch query, so you can tell
  the head office's switchboard from a branch's own number.

## When a line fails

| What you see | Cause | What to do |
|---|---|---|
| `error.code: input.bad_json` | The line isn't valid JSON | Fix the line |
| `error.code: input.bad_value` | An unknown key, a non-string value, or a value that can't be read (a URL that isn't one, a phone number that isn't valid) | `problems` lists each one |
| `error.code: input.no_query` | Nothing to look up | The row has no name, url, address, postcode, phone or place_id |
| `error.code: lookup.no_provider` | No configured provider can work from this row, for example a name with no location and no Brave key | Add data to the row, or configure the missing provider |
| `error.code: lookup.all_failed` | Every provider that ran failed | Look at `providers[].status` and `cause` |
| `error.code: lookup.internal_error` | A bug, or a failing disk (the cache directory full or unwritable) | `detail` says why. Re-run the line, and report it if it happens again |
| `web-fetch` failed with `cause` `dns`, `tls_certificate`, `connection_refused` or `http_404` | The website on record is dead: the domain lapsed, the certificate expired, or the branch page was removed | Treat it as a stale website, not "not found". Google may still have found the business: check `identity` before failing the row |
| `identity.business_status` is `closed_permanently` | Google lists the place as closed for good | For onboarding, a reject: the business (or this branch) no longer trades there. `closed_temporarily` may be a refurbishment |
| A warning that a page "seems to be gone" | The branch page you gave redirects to another page on the site (the branch list, the home page) | The branch may have closed or moved. Google's answer, if any, is under the branch's name, and may say it's closed |
| A warning that a page redirected and "is read as the page asked about" | The branch page you gave now redirects to a renamed page for the same branch | Nothing: `fields.website` is the new page. Update your row's URL |
| `web-fetch` status `blocked` | The site refused automated requests (Cloudflare and similar) | Nothing to fix on the site. Google can still give a result: with only a URL, it searches the domain's name and keeps only places on that site (or with no website on Google, at low confidence), which works for a branch page but often gives a tie for a chain's home page. Sending the name and a location too gives the best result |
| `web-fetch` status `unreadable` | The site builds its pages with JavaScript, so there's nothing to read | As above |
| `skipped`, reason `over budget` | The batch's metered budget ran out | Re-run those lines with a new budget |
| `timeout` on `web-fetch` or `google-places-api` | The site or Google was too slow this time (`timeouts.request_ms`, `timeouts.lookup_ms`) | It isn't "not found". Re-run the line later. The other providers' results still stand, and an unread branch page doesn't count against Google's answer |
| `auth_failed`, `quota_exceeded` | A key was rejected, or a provider's quota was used up | Stop and report it: every later line will hit it too |
| A warning that the site "lists N phone number(s)" | The site shows many branches' details without marking which is which, so none was taken as this business's | Give the branch's postcode, phone or own page, or a name with its town for Google to search |

## What compfinder won't do

- **Guess.** A value nothing supports isn't returned, and an unconfirmed one is scored low.
- **Return people's details you didn't ask for.** People come back only in `people`, at the
  depth set by `people` or `--people` ([people.md](people.md)), and `query.people` says which
  depth ran. What the business publishes about itself is returned in `fields`, marked so you
  can decide what to keep (below).
- **Get past bot protection** or log in anywhere. It identifies itself, follows `robots.txt`,
  and reads at most a few pages per site.
- **Fetch private or local addresses.** A URL that resolves to one is refused. See
  [security.md](security.md).

### Addresses and profiles that may be a person's

`fields.email` carries every address the site gives. A role address (`info@`, `hello@`,
`sales@`) has `kind: role` and is preferred. Any other address, such as `jane.smith@` or an
unrecognised role like `salesprogression@`, has `kind: possibly-personal`: it's the value only
when the site gives no role address, and otherwise sits in `conflicts`.

`fields.socials` carries every profile the site links to. A LinkedIn `/in/` profile has
`kind: person`. Linked from a business's own site, it's usually the owner's or a sole trader's.
Every other profile has `kind: business`. Whether to use either is your decision.
