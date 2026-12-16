# CLPR E2E reports

Reports are **GitHub Actions artifacts, not files in this repository**. Nothing is committed here any more — this directory only exists as the scratch location `e2e-report-clpr.yml` writes to before uploading, plus this README.

## Finding a report

Every run of [`e2e-report-clpr.yml`](../../../.github/workflows/e2e-report-clpr.yml) uploads three artifacts:

| Artifact | Contents | Retention |
|---|---|---|
| `e2e-report-<run_id>` | the full markdown report | 30 days |
| `e2e-meta-<workflow>-<lane>-<category>-<status>-<run_id>` | the `.meta.json` sidecar | 90 days |
| `e2e-logs-<run_id>` | setup log, per-pod diagnostics, vitest JSON | 15 days |

The report is also appended to the run's **Summary** page, so for a quick look you usually do not need to download anything.

```bash
gh run download <run_id> -n e2e-report-<run_id>      # the markdown report
gh run list --workflow=e2e-report-clpr.yml --limit 20         # find a run id
```

Note that deleting a run deletes its artifacts, and GitHub deletes runs once they pass the repository's Actions retention setting, so that setting is an upper bound on all of the above regardless of the retention days listed. Nothing in this repo deletes runs itself.

## Categories

Reports are sorted by what triggered the run. The category is a field in the sidecar and a segment of its artifact name.

| Category | Trigger |
|---|---|
| `manual` | `workflow_dispatch` run by a person from the Actions UI/CLI |

Each shard of a run's plan is a job of its own. The `primary` shard is named as above, like the product's single job. Any other shard carries its name in the sidecar's `shard` field and in every artifact name: after the product (`e2e-meta-clpr-full-main-manual-pass-123`), or before the run id (`e2e-report-full-123`, `e2e-logs-full-123`).

## The sidecar

Each report has a small `.meta.json` recording pass/fail, the trigger, the lane and category, and the resolved SHA of every sibling repo the run used.

## Reading a report

1. **Title** — top-line outcome: ✅ all green / ⚠️ passed with warnings / ❌ a setup or test failure (with the failing step/suite).
2. **Run metadata** — which refs of which sibling repos produced the result. Diff this against the previous report when triaging a regression.
3. **Sibling changes since the last green run** — on failures only, the commits that landed in each sibling between the last green run and this one.
4. **Setup steps** — one row per pipeline stage/step: ✅ passed, ⚠️ passed with error-shaped log lines, ❌ failed.
5. **Test suites** — per-scenario suite results with links to the run artifacts.
