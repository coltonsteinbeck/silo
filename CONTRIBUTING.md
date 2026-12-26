# Contributing to Silo

Use a branch from `main` and a descriptive Conventional Commit. Keep reviews respectful. Report security issues privately through [SECURITY.md](SECURITY.md).

## Make one change reviewable

Describe the user or operator behavior that should change. Put its implementation, regression, and necessary documentation in the same pull request. Split independently shippable behavior into separate PRs. Keep a migration with the change that depends on it and explain upgrade order and rollback compatibility. Leave already-applied migration files intact.

Use the existing command, provider, database, and telemetry boundaries. Every tool call needs a budget. Check Discord permissions before acting and moderate generated content before delivery and persistence. Use structured, redacted logging. The [agent contract](AGENTS.md) and [runtime map](docs/agentic/project-map.md) identify the sensitive paths.

## Verify locally

Install the Bun version in `.bun-version` and run `bash scripts/install-locked.sh`. Start with the test for the behavior you changed. Before submitting, run the relevant CI checks.

```sh
bun run test:regression
bun run type-check
bun run lint
bun run format:check
bun run build
git diff --check
```

While iterating, `bun run style:local` runs ESLint and Prettier in parallel. Both
tools recheck changed files by content and store results under
`node_modules/.cache/silo-style/`. The first run and changes to the lockfile,
package manifests, TypeScript projects, style configuration or ignore files
start with fresh caches. Keep the uncached checks above for submission.

For schema, quota, ingress, or provider SDK changes, run the database suite with a local Docker daemon and the PostgreSQL client. It starts a disposable PostgreSQL container, replays the migrations, and removes that container afterward.

```sh
bash scripts/run-regression-postgres.sh --pr
# Full release suite, including connection recovery
bash scripts/run-regression-postgres.sh
```

Use synthetic inputs and real application entry points. For provider adapters, intercept the SDK transport and assert the serialized request and user-visible result. Cover the failure, permission denial, or retry that matters. The [headless regression guide](docs/CONTRIBUTING.md) lists the focused commands. Verify live Discord, provider quality, and voice playback separately when they change.

## Turn production evidence into a regression

| Signal | Maintainer action |
| --- | --- |
| Supabase reports a security advisory | Identify the object, effective role, and intended access. Check permissions in a disposable database and add the missing allow or deny assertion. Record the reason for any accepted finding. |
| A database query slows down | Compare calls and total execution time over comparable traffic windows. Inspect its plan with representative synthetic data. Recheck latency and connection usage after the fix. |
| Langfuse shows errors, fallback, or failed delivery | Filter by environment and deployed revision. Compare failed requests with successful requests on the same route. Turn one recurring failure into a redacted fixture with an expected outcome. |
| A prompt or model changes | Compare the candidate with the deployed version on the same cases. Keep safety and delivery checks deterministic. Review representative outputs for quality and record the observed difference. |
| Code scanning or Dependabot reports an alert | Assign a maintainer, check reachability at the reported commit, and record a fix or reviewed disposition. Verify the alert state on the merged revision. |

At release, record the Git SHA and deployed artifact, readiness, and a representative outcome. Review new alerts and failure clusters weekly and after releases. Keep private traces, tokens, identifiers, and database exports out of public issues. Public reports can include a synthetic example, release SHA, expected result, and observed result.

For the database metrics and evaluation methods, see [Supabase database inspection](https://supabase.com/docs/guides/observability/inspect) and [Langfuse error analysis](https://langfuse.com/guides/cookbook/error-analysis-llm-applications).
