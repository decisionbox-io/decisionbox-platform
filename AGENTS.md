# AGENTS.md

Notes for AI coding agents working in this repository. Humans should read [CONTRIBUTING.md](CONTRIBUTING.md) first — it is the authority on standards, testing and the pull request process, and this file does not repeat it.

## What this is

DecisionBox's open-source core, AGPL, developed in the open.

**This repository is public.** Everything written here — code, comments, commit messages, issue and PR bodies, test fixtures — is readable by anyone, permanently, and editing later does not undo it. Never include a customer name, a figure from customer data, a document or item code, a source-table name that identifies a customer's system, or verbatim output from a real run.

Code contributions require a CLA. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Layout

- `services/agent` — the autonomous discovery agent. `services/api` — the backend API.
- `providers/{llm,embedding,secrets,warehouse}` — pluggable backends behind interfaces. A new backend goes here, behind the existing interface, not inline in a service.
- `libs/go-common` — shared code, used by both services and by other DecisionBox repositories.
- `ui` — the dashboard. Also `domain-packs`, `helm-charts`, `terraform`, `docs`.

## Building and testing

`make help` lists every target. The common ones are `make build`, `make test-go` and `make test-ui`.

Integration tests are deliberately split into separate targets — `test-postgres`, `test-mssql`, `test-qdrant`, `test-k8s`, `test-docker-runner`, `test-litellm`, `test-ollama` and others. Most need Docker; some need credentials supplied through environment variables. Run the ones your change actually touches rather than the whole set, and say in the pull request which you ran and what happened.

## Things that will catch you out

**Other repositories build against this one through a sibling checkout and `go.work`, with no module version pin.** A breaking change to an exported signature in `libs/` or `providers/` compiles cleanly here and breaks those repositories later, with nothing to warn you. If you change an exported API, say so plainly in the pull request.

**Token accounting has a convention you must convert for.** `libs/go-common/llm/anthropicwire` returns `InputTokens` as the *whole* prompt — uncached plus cache-write plus cache-read — with the cache split carried alongside it. Fresh input is therefore `InputTokens − CacheReadTokens − CacheWriteTokens`. Cloud provider metrics generally count only the uncached part, so the two never agree unless you convert first. Real cost and usage bugs have come from this one line.

**The agent is non-deterministic.** Any test that asserts on model wording will be flaky. Assert on structure, on schema conformance, and on the queries the agent issues — never on the text it produces.
