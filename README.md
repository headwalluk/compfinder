# compfinder

![Node](https://img.shields.io/badge/node-%3E%3D22-brightgreen) ![Licence: MIT](https://img.shields.io/badge/licence-MIT-blue)

compfinder is a command-line tool that takes a few facts about a business (a name, a web
address, a postcode) and finds out what it can about it: its website, address, phone number,
email, logo, social profiles and Google place ID, and, if you ask, the people of interest there
(owners, founders, directors). Every value comes with the sources it came
from and a confidence score, so you, or a script or an AI agent calling the tool, can decide
what's good enough to use.

It gathers evidence from built-in providers. `web-fetch` reads the business's own pages and
needs no key. Google Places, Brave Search and Apollo.io each add detail and confidence once you give
them an API key. compfinder is deterministic: it makes no LLM calls, and the same provider responses
always give the same answer.

**Status:** 1.0. `web-fetch`, Google Places and Brave Search have all been checked against the
live services, and the output follows semantic versioning ([docs/output.md](docs/output.md#versioning)).
Apollo.io and people ([docs/people.md](docs/people.md)) are new in 1.2, and have been checked against the live service.

```sh
npm install -g @headwall/compfinder
compfinder find "Example Estates" --url https://example.com/branches/reading/
compfinder find --url example.com --output=json      # for scripts and agents
compfinder config init        # writes ~/.config/compfinder/config.toml, for API keys
```

It works as a library too, returning the same result as `--output=json` (without the CLI's
`ok` and `exitCode` envelope):

```ts
import { createFinder } from '@headwall/compfinder';

const finder = createFinder({ variables: { COMPFINDER_GOOGLE_PLACES_API_KEY: process.env.GOOGLE_PLACES_API_KEY } });
const result = await finder.find({ name: 'Example Estates', postcode: 'RG1 1AA' });
```

## Documentation

For people running compfinder:

- [Documentation index](docs/README.md)
- [Configuration](docs/configuration.md): the config file, every setting, environment overrides
- [Command line](docs/cli.md): every command and option, output formats, exit codes
- [Providers](docs/providers.md): what each provider reads, needs and costs
- [Security](docs/security.md): network behaviour, refused addresses, untrusted content, personal data

For scripts and agents reading the output:

- [Using compfinder from an AI agent](docs/agents.md): input, batches, budgets, and reading results
- [Output](docs/output.md): the JSON result and its schema
- [Confidence](docs/confidence.md): what the scores mean

For developers using compfinder in their own code:

- [Library](docs/library.md): `createFinder`, settings in code, errors, and examples

For developers working on compfinder:

- [Development](docs/development.md): setup, layout, how a lookup flows, adding a provider, tests
- [Changelog](CHANGELOG.md)

## Licence

MIT. See [LICENSE](LICENSE).
