# shared/scripts/utils

Small helpers for the staged pipeline (`shared/scripts/setup-scenarios.sh` → `clpr/scripts/tests/run-clpr-tests.sh` → `.github/workflows/e2e-report-clpr.yml`).

## `run-stage-task.sh`

The wrapper the parallel runner (`../lib/parallel-runner.sh`) runs each stage task through: `run-stage-task.sh <product> -- <command> [args...]`.

## `smoke-interruption.sh`

A standalone smoke for the parallel runner's interruption semantics: one task fails quickly, fail-fast cancels a long-running sibling, and no marker process remains alive afterward. Not part of the pipeline.

```bash
bash shared/scripts/utils/smoke-interruption.sh
```
