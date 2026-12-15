#!/usr/bin/env bash
# The pipeline orchestrator. Runs the six stages in order, each a distinct step
# with its own scripts (a stage never calls another stage's scripts; data is
# handed forward through the generated.json state store):
#   1 networks     — bring up the chain networks
#   2 components   — build the relay image + install the relay releases
#   3 deploy       — deploy the CLPR service contracts
#   4 init         — initialize the deployed services (ledger/economic config,
#                    endpoint registration, funding)
#   5 connections  — create the CLPR connections/connectors + wire the relays
#   6 tests        — run the selected scenarios' suites
# Which stages run is controlled by --start-at / --stop-after / --skip-networks /
# --skip-components; --prepare-contracts runs only the forge contract builds of
# stage 3, for a caller that wants them ahead of the stages (CI, with
# CONTRACTS_PREBUILT=1 so stage 1 doesn't queue them too); --pipeline-start says where the whole run began when it is
# split across several invocations (CI runs one stage per workflow step);
# which scenarios by --scenarios (default: the product's enabled set). The set of
# networks the selected scenarios need decides which services/connections are built.
#
# Invoked through the product entry point (clpr/scripts/setup-scenarios.sh), which
# sets $PRODUCT.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=SCRIPTDIR/helpers/helpers.sh
source "$HERE/helpers/helpers.sh"
# shellcheck source=SCRIPTDIR/lib/parallel-runner.sh
source "$HERE/lib/parallel-runner.sh"
# shellcheck source=SCRIPTDIR/lib/stage-window.sh
source "$HERE/lib/stage-window.sh"
PRODUCT="${PRODUCT:-clpr}"
PROJECT_DIR="$(resolve_project_dir)"
PLAN="$PROJECT_DIR/$PRODUCT/scripts/plan.ts"

START_AT="networks"; STOP_AT=""; PIPELINE_START=""; SKIP_PREAMBLE=0; SKIP_NETWORKS=0; SKIP_COMPONENTS=0; RUN_TESTS=1; PRINT_PLAN=0; PREPARE_CONTRACTS=0
SCEN_CSV=""; PLAN_ARGS=()

SETUP_ABORTED=0
on_setup_interrupt() {
  local sig="$1"
  [ "$SETUP_ABORTED" -eq 1 ] && return 0
  SETUP_ABORTED=1
  echo ""
  echo "Received ${sig}; stopping setup and child stage tasks..."
  parallel_runner_abort || true
  pkill -TERM -P $$ 2>/dev/null || true
  sleep 0.2
  pkill -KILL -P $$ 2>/dev/null || true
}

trap 'on_setup_interrupt INT; exit 130' INT
trap 'on_setup_interrupt TERM; exit 143' TERM

while [ $# -gt 0 ]; do
  case "$1" in
    --scenarios) SCEN_CSV="$2"; PLAN_ARGS+=(--scenarios "$2"); shift 2;;
    --networks|--only) PLAN_ARGS+=(--networks "$2"); shift 2;;
    --start-at) START_AT="$2"; shift 2;;
    --stop-after) STOP_AT="$2"; shift 2;;
    --pipeline-start) PIPELINE_START="$2"; shift 2;;
    --skip-preamble) SKIP_PREAMBLE=1; shift;;
    --skip-networks) SKIP_NETWORKS=1; shift;;
    --skip-components) SKIP_COMPONENTS=1; shift;;
    --no-run-tests) RUN_TESTS=0; shift;;
    --print-plan) PRINT_PLAN=1; shift;;
    --prepare-contracts) PREPARE_CONTRACTS=1; shift;;
    -h|--help) echo "usage: setup-scenarios.sh [--scenarios ids] [--networks a,b] [--start-at STAGE] [--stop-after STAGE] [--pipeline-start STAGE] [--skip-preamble] [--skip-networks] [--skip-components] [--no-run-tests] [--print-plan] [--prepare-contracts]"; exit 0;;
    *) echo "unknown arg: $1" >&2; exit 1;;
  esac
done

PIPELINE_START="${PIPELINE_START:-$START_AT}"
validate_stage_window "$PIPELINE_START" "$START_AT" "$STOP_AT" || exit 1

if [ "$PRINT_PLAN" = "1" ]; then
  pp_args=(print-plan ${PLAN_ARGS[@]+"${PLAN_ARGS[@]}"} --start-at "$START_AT")
  [ "$SKIP_NETWORKS" = 1 ] && pp_args+=(--skip-networks)
  [ "$SKIP_COMPONENTS" = 1 ] && pp_args+=(--skip-components)
  exec npx tsx "$PLAN" "${pp_args[@]}"
fi

# Whether a stage runs in this invocation.
should_run() { stage_in_range "$1" "$START_AT" "$STOP_AT"; }
# Whether a stage runs at all in the pipeline this invocation belongs to,
# including in a later invocation.
pipeline_runs() { stage_in_range "$1" "$PIPELINE_START"; }

# shellcheck source=SCRIPTDIR/helpers/set-env-vars.sh
source "$HERE/helpers/set-env-vars.sh" "$PRODUCT"

# Resolve the selected scenarios' test suites before provisioning anything. The
# planner refuses a suite id that is unmapped, maps to "", or names a missing
# file, and finding that out here costs seconds. Otherwise CI (which runs setup
# with --no-run-tests) would only hit it at stage 6, after a full setup.
if ! npx tsx "$PLAN" suites ${PLAN_ARGS[@]+"${PLAN_ARGS[@]}"} >/dev/null \
  || ! npx tsx "$PLAN" suites --non-gating ${PLAN_ARGS[@]+"${PLAN_ARGS[@]}"} >/dev/null; then
  echo "Error: the selected scenarios declare test suites that don't resolve (see above)." >&2
  exit 1
fi

# Networks the selected scenarios need (space-separated).
NETWORKS="$(npx tsx "$PLAN" networks ${PLAN_ARGS[@]+"${PLAN_ARGS[@]}"} | tr '\n' ' ')"

export NETWORKS

# CLPR: the direct pairs the selected presets' scenario instances wire on the wiring primitives, and
# the channels each opens (catalog/topologies.ts). Stages 3–5 wire exactly these, and the relays serve
# exactly these channels (wired_pairs and wired_channels in helpers.sh; pairs.ts for the TS steps).
if [ "$PRODUCT" = "clpr" ]; then
  CLPR_WIRING="$(npx tsx "$PLAN" wiring ${PLAN_ARGS[@]+"${PLAN_ARGS[@]}"})"
  export CLPR_WIRING
fi

# Whether each stage runs anywhere in the pipeline — lets stage 1
# opportunistically hoist network-independent, CPU-bound work (the clpr-relay
# image build, the clpr-smart-contracts / fixtures forge builds) that would otherwise sit serially at
# the head of stage 2/3, into stage 1's idle window, and lets stage 2/3
# skip that build when stage 1 did it. Uses the pipeline window, not this
# invocation's, so a run split into one invocation per stage (--pipeline-start
# networks --start-at X --stop-after X) still hoists. Mirrors the conditions
# used at the stage-dispatch sites below.
RUN_NETWORKS=0;   { pipeline_runs networks   && [ "$SKIP_NETWORKS" = 0 ];   } && RUN_NETWORKS=1
RUN_COMPONENTS=0; { pipeline_runs components && [ "$SKIP_COMPONENTS" = 0 ]; } && RUN_COMPONENTS=1
RUN_DEPLOY=0;     pipeline_runs deploy && RUN_DEPLOY=1
export RUN_NETWORKS RUN_COMPONENTS RUN_DEPLOY

# Only the forge contract builds stage 3 consumes, then stop: CI runs this as a background
# task ahead of stage 1, with CONTRACTS_PREBUILT=1 for the stages (see build/prepare-contracts.sh).
if [ "$PREPARE_CONTRACTS" = 1 ]; then
  exec bash "$HERE/build/prepare-contracts.sh"
fi

# Preamble, in-process so ensure_prerequisites' exports (JAVA_HOME, PATH,
# E2E_PREREQS_DONE) reach every stage below. Skipped in per-stage CI mode, where
# a dedicated "prerequisites" workflow step already ran setup-prereqs.sh.
if [ "$SKIP_PREAMBLE" = 0 ]; then
  # Prerequisites (creates/verifies the kind cluster) + npm installs must run
  # BEFORE any stage: the network create scripts run TS (Besu genesis
  # generation) that needs node_modules, as does every stage-3+ TS script.
  ensure_prerequisites
  # Only when a stage that actually uses the siblings will run.
  if { should_run networks && [ "$SKIP_NETWORKS" = 0 ]; } \
    || { should_run components && [ "$SKIP_COMPONENTS" = 0 ]; } \
    || should_run deploy; then
    sync_work_clones
  fi
  install_npm_dependencies
fi

# Record the selected scenarios in the state store when this run provisions anything (stages 1–5).
# With no plan, the test runtime binds cases to what is recorded there (shared/lib/catalog/runtime.ts).
PROVISIONS=0
for stage in networks components deploy init connections; do
  if should_run "$stage"; then PROVISIONS=1; fi
done
if [ "$PROVISIONS" = 1 ]; then
  npx tsx "$PLAN" record-provisioned --state-file "$STATE_FILE" ${PLAN_ARGS[@]+"${PLAN_ARGS[@]}"}
fi

# ── STAGE 1: networks ────────────────────────────────────────────────────────
if should_run networks && [ "$SKIP_NETWORKS" = 0 ]; then
  bash "$PROJECT_DIR/$PRODUCT/scripts/networks/setup-networks.sh" ${PLAN_ARGS[@]+"${PLAN_ARGS[@]}"} --skip-prereqs
elif should_run networks; then
  # in range but explicitly skipped via --skip-networks
  stage_skipped_banner "1 (networks)"
fi

# ── STAGE 2: components (build relay image + install relay releases) ──────────
if should_run components && [ "$SKIP_COMPONENTS" = 0 ]; then
  PRODUCT="$PRODUCT" NETWORKS="$NETWORKS" \
    bash "$HERE/components/setup-components.sh"
  source_generated_values "$STATE_FILE"
elif should_run components; then
  # in range but explicitly skipped via --skip-components
  stage_skipped_banner "2 (components)"
fi

# ── STAGE 3: deploy — deploy the CLPR service contracts ──────────────────────
if should_run deploy; then
  bash "$HERE/deploy/setup-deploy.sh"
  source_generated_values "$STATE_FILE"
fi

# ── STAGE 4: init — initialize the deployed services ─────────────────────────
if should_run init; then
  bash "$HERE/init/setup-init.sh"
  source_generated_values "$STATE_FILE"
fi

# ── STAGE 5: connections — create the CLPR connections/connectors ─────────────
if should_run connections; then
  bash "$HERE/connections/setup-connections.sh"
  source_generated_values "$STATE_FILE"
fi

# ── STAGE 6: tests — run the selected scenarios' suites ───────────────────────
if should_run tests && [ "$RUN_TESTS" = 1 ]; then
  # Stage 6 reads what setup recorded (wiredPairsOf), not the plan's CLPR_WIRING, and the wiring specs assume it unset,
  # as in CI where stage 6 is a step of its own: with it exported, the `unit` track fails them.
  SCEN_CSV="$SCEN_CSV" env -u CLPR_WIRING bash "$HERE/tests/run-tests.sh"
elif should_run tests; then
  # in range but explicitly skipped via --no-run-tests
  stage_skipped_banner "6 (tests)"
fi

echo ""
echo "Pipeline complete ($PRODUCT). Networks: $NETWORKS"
