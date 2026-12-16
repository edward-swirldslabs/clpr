#!/usr/bin/env bash
# STAGE 1: bring up the chain networks a product needs, independently of any
# scenario/test setup — one topology can then host many scenarios. The
# network selection comes from the product's scenario catalog via the planner;
# each network is created by its shared create-network-*-single-node.sh primitive.
#
# Invoked through the product entry point (clpr/scripts/networks/setup-networks.sh),
# which sets $PRODUCT.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=SCRIPTDIR/../helpers/helpers.sh
source "$HERE/../helpers/helpers.sh"
# shellcheck source=SCRIPTDIR/../lib/parallel-runner.sh
source "$HERE/../lib/parallel-runner.sh"
# shellcheck source=SCRIPTDIR/../build/queue-contract-builds.sh
source "$HERE/../build/queue-contract-builds.sh"
PRODUCT="${PRODUCT:-clpr}"
PROJECT_DIR="$(resolve_project_dir)"
PLAN="$PROJECT_DIR/$PRODUCT/scripts/plan.ts"

PRINT_PLAN=0; SKIP_PREREQS=0; PLAN_ARGS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --networks|--only) PLAN_ARGS+=(--networks "$2"); shift 2;;
    --scenarios) PLAN_ARGS+=(--scenarios "$2"); shift 2;;
    --print-plan) PRINT_PLAN=1; shift;;
    --skip-prereqs) SKIP_PREREQS=1; shift;;
    -h|--help) echo "usage: setup-networks.sh [--networks a,b] [--scenarios ids] [--print-plan] [--skip-prereqs]"; exit 0;;
    *) echo "unknown arg: $1" >&2; exit 1;;
  esac
done

if [ "$PRINT_PLAN" = "1" ]; then
  exec npx tsx "$PLAN" print-plan ${PLAN_ARGS[@]+"${PLAN_ARGS[@]}"}
fi

stage_banner "1 (networks)" "Setup networks ($PRODUCT)"
# shellcheck source=SCRIPTDIR/../helpers/set-env-vars.sh
source "$HERE/../helpers/set-env-vars.sh" "$PRODUCT"

# Set by the orchestrator (setup-scenarios.sh) to say whether stage 2/3 will
# run in this same invocation — lets this stage opportunistically hoist their
# network-independent, CPU-bound build steps into its own idle window.
# Unset (defaults below) for any standalone invocation of this script, in
# which case none of the hoisted tasks below are queued and stage 2/3 fall
# back to building these themselves.
RUN_COMPONENTS="${RUN_COMPONENTS:-0}"
RUN_DEPLOY="${RUN_DEPLOY:-0}"

if [ "$SKIP_PREREQS" = "0" ]; then
  ensure_prerequisites
  echo "=== Step: Install npm dependencies ==="
  (cd "$PROJECT_DIR" && npm run install:safe)
fi

networks=$(npx tsx "$PLAN" networks ${PLAN_ARGS[@]+"${PLAN_ARGS[@]}"})
if [ -z "$networks" ]; then echo "No networks selected."; exit 0; fi
echo "Networks to create:$(echo " $networks" | tr '\n' ' ')"

append_github_summary() {
  local msg="$1"
  printf '%s\n' "$msg" >> "$GITHUB_STEP_SUMMARY"
}

parallel_runner_init "networks" "$CLPR_PARALLEL_MAX_NETWORKS" "$RUN_LOGS_DIR/networks" 1

append_dep() {
  local deps_csv="$1"
  local dep="$2"
  if [ -z "$deps_csv" ]; then
    printf '%s' "$dep"
  else
    printf '%s,%s' "$deps_csv" "$dep"
  fi
}

NETWORKS_ABORTED=0
on_networks_interrupt() {
  local sig="$1"
  [ "$NETWORKS_ABORTED" -eq 1 ] && return 0
  NETWORKS_ABORTED=1
  echo ""
  echo "Received ${sig}; aborting network setup and stopping child tasks..."
  parallel_runner_abort
}

trap 'on_networks_interrupt INT; exit 130' INT
trap 'on_networks_interrupt TERM; exit 143' TERM

has_besu_network=0
has_eth_network=0

for net in $networks; do
  script=$(npx tsx "$PLAN" create-script "$net")
  if [ "$script" = "create-network-besu-single-node.sh" ]; then
    has_besu_network=1
  fi
  if [ "$script" = "create-network-eth-single-node.sh" ]; then
    has_eth_network=1
  fi
done

# Dependency note: all Besu network tasks depend on this pre-task so the image is
# pulled and loaded into kind once, before any Besu network setup starts.
if [ "$has_besu_network" -eq 1 ]; then
  echo ""
  echo "=== Step: Queue shared Besu image preparation (log: $RUN_LOGS_DIR/networks/prepare_besu_image.log) ==="
  parallel_runner_add_task "prepare_besu_image" "" -- env PRODUCT="$PRODUCT" bash "$HERE/create-network-besu-single-node.sh" --remote-image --image-only
fi

# Dependency note: all Ethereum network tasks depend on this pre-task so the
# genesis-generator, geth and nimbus images load into kind once.
if [ "$has_eth_network" -eq 1 ]; then
  echo ""
  echo "=== Step: Queue shared Ethereum image preparation (log: $RUN_LOGS_DIR/networks/prepare_eth_images.log) ==="
  parallel_runner_add_task "prepare_eth_images" "" -- env PRODUCT="$PRODUCT" bash "$HERE/create-network-eth-single-node.sh" --image-only
fi

# Dependency-free, network-independent CPU-bound builds hoisted from stage 2/3's
# serial prologues: the clpr-relay image (stage 2) and the forge builds
# (stage 3, see queue-contract-builds.sh). They don't create networks; they run here because
# hiero1 keeps
# this stage busy for minutes while other cores sit idle. Only queued when the
# orchestrator says that stage will actually run, so this window isn't spent on
# work nobody will consume. A failure here fails stage 1, not the stage that
# consumes the build: read the prepare_*.log of the failed task.
if [ "$RUN_COMPONENTS" = 1 ]; then
  echo ""
  echo "=== Step: Queue clpr-relay image build (log: $RUN_LOGS_DIR/networks/prepare_relay_image.log) ==="
  parallel_runner_add_task "prepare_relay_image" "" -- env PRODUCT="$PRODUCT" bash "$HERE/../build/build-clpr-relay-image.sh"
fi

# CI builds these ahead of stage 1 in a background task (CONTRACTS_PREBUILT=1,
# prepare-contracts.sh) and joins it before stage 3, so they aren't queued here.
if [ "$RUN_DEPLOY" = 1 ] && [ "${CONTRACTS_PREBUILT:-0}" != 1 ]; then
  queue_contract_builds "$RUN_LOGS_DIR/networks"
fi

for net in $networks; do
  script=$(npx tsx "$PLAN" create-script "$net")
  flags=$(npx tsx "$PLAN" create-flags "$net")
  deps=""

  # Dependency note: network task waits for shared image prep completion.
  if [ "$script" = "create-network-besu-single-node.sh" ]; then
    deps="$(append_dep "$deps" "prepare_besu_image")"
  fi
  # Dependency note: network task waits for shared image prep completion.
  if [ "$script" = "create-network-eth-single-node.sh" ]; then
    flags="$flags --skip-image"
    deps="$(append_dep "$deps" "prepare_eth_images")"
  fi

  # shellcheck disable=SC2206
  flag_parts=($flags)
  echo ""
  echo "=== Step: Queue network '$net' -> $script $flags (log: $RUN_LOGS_DIR/networks/$net.log) ==="
  parallel_runner_add_task "$net" "$deps" -- env PRODUCT="$PRODUCT" bash "$HERE/$script" "${flag_parts[@]:-}"
done

if ! parallel_runner_run; then
  echo ""
  echo "One or more network setup tasks failed."
  parallel_runner_print_summary
  print_failfast_diagnostics "networks"
  trap - INT TERM
  exit 1
fi

echo ""
parallel_runner_print_summary
trap - INT TERM

echo ""
stage_completed_banner "1 (networks)"
