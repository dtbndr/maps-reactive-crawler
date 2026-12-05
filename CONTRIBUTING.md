# Contributing

Contributions are welcome. Discuss substantial changes in an issue before investing in them, and keep pull requests focused on the [first-release happy path](docs/happy-path.md) or an agreed issue, using [SDLC priorities](docs/sdlc-priorities.md) to avoid unnecessary complexity.

1. Install [mise](https://mise.jdx.dev/) (which pins Node `26.13.1` in [mise.toml](mise.toml)), then run `mise trust`, `mise install`, and `mise exec -- npm ci`.
2. Make your change with zero new runtime dependencies (or discuss any dependency addition first) and add offline tests using synthetic fixtures or synthetic transports.
3. Run `mise exec -- npm run check` (runs `typecheck`, `build`, and the offline `node --test` suite).
4. Describe the change, validation, coverage/contract limitations, and any external-service or paid-test requirements in your pull request.

Never commit credentials, real provider responses, location caches, private datasets, or local checkpoints. Live provider calls must be explicitly authorized by the operator who will incur charges. Do not file public issues for security vulnerabilities or exposed credentials; follow [SECURITY.md](SECURITY.md). Participation is governed by [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
