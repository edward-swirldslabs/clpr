#!/usr/bin/env bash
# Self-contained test suite for the sibling-repo ref resolution + checkout
# helpers in shared/scripts/helpers/helpers.sh:
#   load_e2e_refs, resolve_ref, e2e_repo_slug, e2e_repo_name, e2e_hiero_component_tag,
#   checkout_ref, create_work_clones, sync_all_refs
#
# No live GitHub needed — checkout_ref is exercised against local bare repos
# used as "origin". Uses a fixture refs dir (e2e_refs_file / e2e_refs_local_file
# are redefined after sourcing to point at it).
#
# Usage:
#   bash shared/test/e2e-refs.test.sh [-v]
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
MONO_ROOT="$(cd "$REPO_ROOT/../../.." && pwd)"  # the workflows live at the mono-repo root
HELPERS="$REPO_ROOT/shared/scripts/helpers/helpers.sh"

VERBOSE=false
[[ "${1:-}" == "-v" ]] && VERBOSE=true

PASS=0; FAIL=0
_log() { $VERBOSE && echo "    $*" || true; }
ok()   { echo "  ✅  $1"; PASS=$((PASS+1)); }
bad()  { echo "  ❌  $1"; shift; for l in "$@"; do echo "     $l"; done; FAIL=$((FAIL+1)); }

assert_eq()       { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1" "got:  $2" "want: $3"; fi; }
assert_exit()     { if [ "$2" = "$3" ]; then ok "$1 (exit $2)"; else bad "$1" "exit $2, wanted $3"; fi; }
assert_contains() { if echo "$2" | grep -qF -- "$3"; then ok "$1"; else bad "$1" "output lacked: $3"; fi; }

# ── Fixtures ────────────────────────────────────────────────────────────────

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t

# A bare "origin" with main + a feature branch; echoes the work-clone path.
# Sets globals: ORIGIN, WORK, MAIN_SHA, FEAT_SHA.
make_repo() {
  ORIGIN="$TMP/origin.git"; WORK="$TMP/work"
  rm -rf "$ORIGIN" "$WORK"
  git init -q --bare "$ORIGIN"
  # init + remote add, not clone: cloning the still-empty origin prints a warning.
  git init -q "$WORK"
  git -C "$WORK" remote add origin "$ORIGIN"
  ( cd "$WORK" || exit 1
    git checkout -q -b main 2>/dev/null || git checkout -q main
    echo one > f.txt; git add f.txt; git commit -qm one
    git push -q origin main
    git checkout -q -b feature
    echo two > f.txt; git commit -qam two
    git push -q origin feature
    git checkout -q main )
  MAIN_SHA="$(git -C "$WORK" rev-parse origin/main)"
  FEAT_SHA="$(git -C "$WORK" rev-parse origin/feature)"
}

# Advance origin/main by one commit and leave WORK behind it (HEAD stays at the
# old tip, refs/remotes/origin/main points at the new one) — the "stale repo
# that must update" state.
advance_origin_main() {
  ( cd "$WORK" || exit 1
    git checkout -q main
    echo more >> f.txt; git commit -qam more
    git push -q origin main
    git reset -q --hard HEAD~1 )
  git -C "$WORK" fetch -q origin
}

# Fixture refs dir; redefine the file locators to point here.
FIXTURE="$TMP/refs"; mkdir -p "$FIXTURE"
write_baseline() { printf '%s\n' "$1" > "$FIXTURE/e2e-refs.json"; }
write_overlay()  { printf '%s\n' "$1" > "$FIXTURE/e2e-refs.local.json"; }
rm_overlay()     { rm -f "$FIXTURE/e2e-refs.local.json"; }

# shellcheck source=/dev/null
source "$HELPERS" >/dev/null
set +e   # helpers.sh enables `set -e`; the assertions inspect exit codes
e2e_refs_file()       { echo "$FIXTURE/e2e-refs.json"; }
e2e_refs_local_file() { echo "$FIXTURE/e2e-refs.local.json"; }

# ── load_e2e_refs / resolve_ref ──────────────────────────────────────────────

echo "load_e2e_refs / resolve_ref:"
write_baseline '{"hiero-consensus-node":"main","other-repo":"main"}'; rm_overlay
load_e2e_refs; assert_exit "valid baseline parses" $? 0
assert_eq "baseline value"            "$(resolve_ref hiero-consensus-node)" "main"

write_overlay '{"hiero-consensus-node":"my-branch"}'
assert_eq "overlay overrides one key" "$(resolve_ref hiero-consensus-node)" "my-branch"
assert_eq "overlay leaves other keys" "$(resolve_ref other-repo)" "main"

write_overlay '{"other-repo":"SKIP"}'
assert_eq "overlay SKIP sentinel"     "$(resolve_ref other-repo)" "SKIP"
rm_overlay

assert_eq "legacy env var wins (HIERO_REF)" \
  "$(HIERO_REF=env-wins resolve_ref hiero-consensus-node)" "env-wins"
assert_eq "SKIP_CHECKOUTS forces SKIP" "$(SKIP_CHECKOUTS=1 resolve_ref hiero-consensus-node)" "SKIP"
( resolve_ref unknown-repo ) 2>/dev/null; assert_exit "a repo the baseline doesn't name fails" $? 1

write_baseline '{bad json'
( load_e2e_refs ) 2>/dev/null; assert_exit "malformed JSON fails fast" $? 1
write_baseline '{"hiero-consensus-node":"main","other-repo":"main"}'

# ── e2e_repo_slug / e2e_hiero_component_tag ──────────────────────────────────

echo "Repo slugs:"
assert_eq "HCN clones from hiero-ledger"      "$(e2e_repo_slug hiero-consensus-node)" "hiero-ledger/hiero-consensus-node"
assert_eq "a repo's name is its key by default" "$(e2e_repo_name hiero-consensus-node)" "hiero-consensus-node"

FORK_BASELINE='{"$repositories":{"hiero-consensus-node":"example-org/hcn-fork"},"hiero-consensus-node":"main","other-repo":"main"}'
write_baseline "$FORK_BASELINE"
assert_eq "\$repositories names HCN's repository" "$(e2e_repo_slug hiero-consensus-node)" "example-org/hcn-fork"
assert_eq "...and its name"                  "$(e2e_repo_name hiero-consensus-node)" "hcn-fork"
assert_eq "a repo it doesn't name keeps its default" "$(e2e_repo_slug other-repo)" "hiero-ledger/other-repo"
write_overlay '{"$repositories":{"hiero-consensus-node":"someone/hiero-consensus-node"}}'
assert_eq "the overlay's \$repositories wins" "$(e2e_repo_slug hiero-consensus-node)" "someone/hiero-consensus-node"
write_overlay '{"hiero-consensus-node":"my-branch"}'
assert_eq "an overlay without \$repositories leaves the baseline's" "$(e2e_repo_slug hiero-consensus-node)" "example-org/hcn-fork"
rm_overlay
write_baseline '{"$repositories":{"hiero-consensus-node":"hcn-fork"},"hiero-consensus-node":"main"}'
( e2e_repo_slug hiero-consensus-node ) 2>/dev/null; assert_exit "a \$repositories name with no owner fails" $? 1
write_baseline '{"hiero-consensus-node":"main","other-repo":"main"}'

echo "Hiero-dependent component tags:"
assert_eq "Mirror v0.166.0-rc1"                "$(e2e_hiero_component_tag mirror)" "v0.166.0-rc1"
assert_eq "block node v0.45.0-rc4"             "$(e2e_hiero_component_tag block-node)" "v0.45.0-rc4"
( e2e_hiero_component_tag relay ) 2>/dev/null; assert_exit "an unknown component fails" $? 1
[ -f "$REPO_ROOT/shared/fixtures/hiero-single-node-tss/genesis-network.json.gz" ]
assert_exit "the TSS genesis fixture exists" $? 0

# ── checkout_ref ─────────────────────────────────────────────────────────────

echo "checkout_ref:"
make_repo
out="$(checkout_ref "$WORK" main test 2>&1)"; rc=$?
assert_exit "branch: exit 0" $rc 0
assert_eq   "branch: HEAD at origin/main tip" "$(git -C "$WORK" rev-parse HEAD)" "$MAIN_SHA"
assert_eq   "branch: attached (not detached)" "$(git -C "$WORK" rev-parse --abbrev-ref HEAD)" "main"

make_repo
out="$(checkout_ref "$WORK" "$FEAT_SHA" test 2>&1)"; rc=$?
assert_exit "sha pin: exit 0" $rc 0
assert_eq   "sha pin: HEAD at pinned sha" "$(git -C "$WORK" rev-parse HEAD)" "$FEAT_SHA"
assert_eq   "sha pin: detached HEAD" "$(git -C "$WORK" rev-parse --abbrev-ref HEAD)" "HEAD"

make_repo
echo dirty >> "$WORK/f.txt"
out="$(checkout_ref "$WORK" "$FEAT_SHA" test 2>&1)"; rc=$?
assert_exit "sha pin (move) over dirty tree: aborts" $rc 1
assert_contains "sha pin over dirty: actionable msg" "$out" "SKIP_CHECKOUTS=1"

# Already at the pinned SHA + dirty → idempotent no-op (re-run must not abort).
make_repo
git -C "$WORK" checkout -q --detach "$FEAT_SHA"
echo dirty >> "$WORK/f.txt"
out="$(checkout_ref "$WORK" "$FEAT_SHA" test 2>&1)"; rc=$?
assert_exit "sha pin at-target + dirty: idempotent, exit 0" $rc 0
assert_eq   "sha pin at-target + dirty: HEAD unchanged" "$(git -C "$WORK" rev-parse HEAD)" "$FEAT_SHA"

# Already at the tip + dirty → idempotent no-op (setup dirties tracked files
# every run; a re-run must not abort). HEAD unchanged, dirt preserved.
make_repo
echo dirty >> "$WORK/f.txt"
out="$(checkout_ref "$WORK" main test 2>&1)"; rc=$?
assert_exit "branch at-tip + dirty: idempotent, exit 0" $rc 0
assert_eq   "branch at-tip + dirty: HEAD unchanged" "$(git -C "$WORK" rev-parse HEAD)" "$MAIN_SHA"
assert_contains "branch at-tip + dirty: keeps local edit" "$(cat "$WORK/f.txt")" "dirty"

# Behind the tip + dirty → ABORTS (can't update over a dirty tree; could be work).
make_repo
advance_origin_main
echo dirty >> "$WORK/f.txt"
out="$(checkout_ref "$WORK" main test 2>&1)"; rc=$?
assert_exit "branch behind + dirty: aborts" $rc 1
assert_contains "branch behind + dirty: actionable msg" "$out" "SKIP"

# ...but SKIP on that same behind+dirty tree leaves it exactly as-is.
DIRTY_HEAD="$(git -C "$WORK" rev-parse HEAD)"
out="$(SKIP_CHECKOUTS=1 checkout_ref "$WORK" main test 2>&1)"; rc=$?
assert_exit "SKIP over dirty tree: no-op exit 0" $rc 0
assert_eq   "SKIP leaves dirty tree untouched" "$(git -C "$WORK" rev-parse HEAD)" "$DIRTY_HEAD"

# Behind the tip + clean → updates to origin tip.
make_repo
advance_origin_main
NEW_TIP="$(git -C "$WORK" rev-parse origin/main)"
out="$(checkout_ref "$WORK" main test 2>&1)"; rc=$?
assert_exit "branch behind + clean: updates, exit 0" $rc 0
assert_eq   "branch behind + clean: HEAD advanced to tip" "$(git -C "$WORK" rev-parse HEAD)" "$NEW_TIP"

make_repo
out="$(SKIP_CHECKOUTS=1 checkout_ref "$WORK" "$FEAT_SHA" test 2>&1)"; rc=$?
assert_exit "SKIP_CHECKOUTS no-ops" $rc 0
assert_eq   "SKIP_CHECKOUTS leaves HEAD on main" "$(git -C "$WORK" rev-parse HEAD)" "$MAIN_SHA"

out="$(checkout_ref "$TMP/nonexistent" main test 2>&1)"; rc=$?
assert_exit "missing repo dir: exit 1" $rc 1
assert_contains "missing repo dir: says to clone it" "$out" "clone it first"

# local branch carrying commits not on origin now ABORTS (refuse to discard).
make_repo
( cd "$WORK" || exit 1; git checkout -q main; echo local > g.txt; git add g.txt; git commit -qm "local only" )
out="$(checkout_ref "$WORK" main test 2>&1)"; rc=$?
assert_exit "local-ahead branch: aborts" $rc 1
assert_contains "local-ahead abort: names the cause" "$out" "not on origin"

# A tag that no fetched branch reaches is fetched by name.
make_repo
git clone -q -b main "$ORIGIN" "$TMP/tagger"
( cd "$TMP/tagger" || exit 1; git checkout -q --detach; echo t > t.txt; git add t.txt; git commit -qm tagged
  git tag v-detached; git push -q origin v-detached )
TAG_SHA="$(git -C "$ORIGIN" rev-parse 'v-detached^{commit}')"; rm -rf "$TMP/tagger"
out="$(checkout_ref "$WORK" v-detached test 2>&1)"; rc=$?
assert_exit "tag off every branch: exit 0" $rc 0
assert_eq   "tag off every branch: HEAD at the tag" "$(git -C "$WORK" rev-parse HEAD)" "$TAG_SHA"

# ── checkout_ref: the origin must be the repository the refs files name ──────
# OFFLINE_MODE=1 throughout: these origins are GitHub URLs, never fetched.

echo "checkout_ref origin:"
write_baseline "$FORK_BASELINE"
make_repo
git -C "$WORK" remote set-url origin git@github.com:hiero-ledger/hiero-consensus-node.git
out="$(OFFLINE_MODE=1 checkout_ref "$WORK" main hiero-consensus-node 2>&1)"; rc=$?
assert_exit "an HCN checkout for the fork repository: refused" $rc 1
assert_contains "the refusal names both repositories" "$out" "is a checkout of hiero-ledger/hiero-consensus-node, but the refs files build hiero-consensus-node from example-org/hcn-fork"
git -C "$WORK" remote set-url origin https://github.com/hiero-ledger/hiero-consensus-node
out="$(OFFLINE_MODE=1 checkout_ref "$WORK" main hiero-consensus-node 2>&1)"; rc=$?
assert_exit "an https origin is read the same way" $rc 1
git -C "$WORK" remote set-url origin https://github.com/example-org/hcn-fork.git
out="$(OFFLINE_MODE=1 checkout_ref "$WORK" main hiero-consensus-node 2>&1)"; rc=$?
assert_exit "a checkout of the named repository: accepted" $rc 0
git -C "$WORK" remote set-url origin git@github.com:someone/Hcn-Fork.git
out="$(OFFLINE_MODE=1 checkout_ref "$WORK" main hiero-consensus-node 2>&1)"; rc=$?
assert_exit "a fork of the same name, any case: accepted" $rc 0
git -C "$WORK" remote set-url origin git@github.com:example-org/other-repo.git
out="$(OFFLINE_MODE=1 checkout_ref "$WORK" main clpr-relay 2>&1)"; rc=$?
assert_exit "a label that isn't a repo key: not checked" $rc 0
write_baseline '{"hiero-consensus-node":"main","other-repo":"main"}'

# ── create_work_clones ───────────────────────────────────────────────────────
# Two repositories with the same release branch and tag and different commits, like
# HCN and a fork of it, each checked out next to a fixture mono-repo. Their origins are
# GitHub URLs that OFFLINE_MODE=1 never fetches.

echo "create_work_clones:"
PARENT="$TMP/parent"; WC="$TMP/wc"; STATE="$TMP/state.json"
make_github_repo() {  # <bare name> <checkout dir> <github owner/name>; echoes the commit
  local bare="$TMP/$1.git" seed="$TMP/seed-$1"
  rm -rf "$bare" "$seed" "$2"
  git init -q --bare "$bare"
  git init -q "$seed"
  ( cd "$seed" || exit 1; git checkout -q -b release/0.80; echo "$1" > f.txt; git add f.txt; git commit -qm "$1"
    git tag v0.80.0-rc.4; git remote add origin "$bare"; git push -q origin release/0.80 v0.80.0-rc.4 )
  rm -rf "$seed"
  git clone -q -b release/0.80 "$bare" "$2"
  git -C "$2" remote set-url origin "git@github.com:$3.git"
  git -C "$2" rev-parse HEAD
}
mkdir -p "$PARENT/clpr/test/e2e/cross-ledger"
PUB_SHA="$(make_github_repo pub "$PARENT/hiero-consensus-node" hiero-ledger/hiero-consensus-node)"
FORK_SHA="$(make_github_repo fork "$PARENT/hcn-fork" example-org/hcn-fork)"
# The Hiero repo is the only one cloned.
work_refs() {  # <hiero ref> [<$repositories json>]
  local r
  r="{\"hiero-consensus-node\":\"$1\"${2:+,\"\$repositories\":$2}"
  write_baseline "$r}"
}
# [HIERO_DIR], by default the path set-env-vars.sh exports. Runs in a subshell, since
# state_set_value exports HIERO_DIR.
run_work_clones() {
  ( export HIERO_DIR="${1:-$PARENT/hiero-consensus-node}"
    PROJECT_DIR="$PARENT/clpr/test/e2e/cross-ledger" CLPR_E2E_WORK_DIR="$WC" STATE_FILE="$STATE" OFFLINE_MODE=1 create_work_clones 2>&1 )
}
state_hiero_dir() { jq -r '.values.HIERO_DIR // ""' "$STATE"; }
FORK_REPOS='{"hiero-consensus-node":"example-org/hcn-fork"}'

rm -rf "$WC" "$STATE"; work_refs release/0.80
out="$(run_work_clones)"; rc=$?
assert_exit "no \$repositories: exit 0" $rc 0
assert_eq   "no \$repositories: builds the public checkout" "$(git -C "$WC/hiero-consensus-node" rev-parse HEAD)" "$PUB_SHA"

work_refs release/0.80 "$FORK_REPOS"
out="$(run_work_clones)"; rc=$?
assert_exit "fork: exit 0" $rc 0
assert_contains "fork: clones from the fork checkout, not ../hiero-consensus-node" "$out" "cloning from $PARENT/hcn-fork"
assert_eq   "fork: its work clone is at the fork commit" "$(git -C "$WC/hcn-fork" rev-parse HEAD)" "$FORK_SHA"
assert_eq   "fork: HIERO_DIR names that work clone" "$(state_hiero_dir)" "$WC/hcn-fork"
assert_eq   "fork: the HCN work clone is left alone" "$(git -C "$WC/hiero-consensus-node" rev-parse HEAD)" "$PUB_SHA"

out="$(run_work_clones "$WC/hiero-consensus-node")"; rc=$?
assert_exit "a HIERO_DIR left at the public work clone: exit 0" $rc 0
assert_contains "...is not an override: the fork work clone is reused" "$out" "unchanged at ${FORK_SHA:0:12}"
assert_eq   "...and HIERO_DIR moves to it" "$(state_hiero_dir)" "$WC/hcn-fork"

work_refs v0.80.0-rc.4 "$FORK_REPOS"
out="$(run_work_clones)"; rc=$?
assert_exit "tag pin: exit 0" $rc 0
assert_contains "tag pin: an unchanged work clone is reused" "$out" "unchanged at ${FORK_SHA:0:12}"

git clone -q "$PARENT/hiero-consensus-node" "$TMP/override"
git -C "$TMP/override" remote set-url origin git@github.com:hiero-ledger/hiero-consensus-node.git
work_refs release/0.80 "$FORK_REPOS"
out="$(run_work_clones "$TMP/override")"; rc=$?
assert_exit "an override that checks out hiero-ledger's repository: refused" $rc 1
assert_contains "...naming it" "$out" "is a checkout of hiero-ledger/hiero-consensus-node"
git -C "$TMP/override" remote set-url origin git@github.com:someone/hcn-fork.git
out="$(run_work_clones "$TMP/override")"; rc=$?
assert_exit "an override that is a fork of the named repository: accepted" $rc 0
assert_contains "...and cloned as an override" "$out" "cloning from $TMP/override"
rm -rf "$TMP/override"
write_baseline '{"hiero-consensus-node":"main","other-repo":"main"}'

# ── sync_all_refs ─────────────────────────────────────────────────────────────

echo "sync_all_refs:"
assert_exit "SKIP_CHECKOUTS short-circuits" "$(SKIP_CHECKOUTS=1 sync_all_refs >/dev/null 2>&1; echo $?)" 0

# Point sync at a single fixture repo with a real `origin` (a local bare repo)
# so we exercise the update against its authenticated origin without network —
# mirroring how CI syncs siblings against their origin.
make_repo
# shellcheck disable=SC2034  # read by sync_all_refs (helpers.sh)
E2E_REPOS="fixture-repo"
# shellcheck disable=SC2329  # called by sync_all_refs (helpers.sh)
e2e_repo_dir() { echo "$WORK"; }

write_baseline '{"fixture-repo":"main"}'; rm_overlay
assert_exit "clean branch repo syncs to origin tip"  "$(sync_all_refs >/dev/null 2>&1; echo $?)" 0
assert_eq   "synced to origin/main tip" "$(git -C "$WORK" rev-parse HEAD)" "$MAIN_SHA"
write_baseline '{"fixture-repo":"no-such-branch"}'
assert_exit "missing branch aborts"                  "$(sync_all_refs >/dev/null 2>&1; echo $?)" 1
write_baseline "{\"fixture-repo\":\"$FEAT_SHA\"}"
assert_exit "40-hex pin syncs (detached)"            "$(sync_all_refs >/dev/null 2>&1; echo $?)" 0
assert_eq   "synced to pinned SHA" "$(git -C "$WORK" rev-parse HEAD)" "$FEAT_SHA"

# A stale (behind) + dirty repo aborts the sync up front.
make_repo
# shellcheck disable=SC2329  # called by sync_all_refs (helpers.sh)
e2e_repo_dir() { echo "$WORK"; }
advance_origin_main
echo dirty >> "$WORK/f.txt"
write_baseline '{"fixture-repo":"main"}'
assert_exit "stale+dirty repo aborts sync early"     "$(sync_all_refs >/dev/null 2>&1; echo $?)" 1

# ...but a dirty repo ALREADY at the tip syncs fine (idempotent re-run).
make_repo
# shellcheck disable=SC2329  # called by sync_all_refs (helpers.sh)
e2e_repo_dir() { echo "$WORK"; }
echo dirty >> "$WORK/f.txt"
write_baseline '{"fixture-repo":"main"}'
assert_exit "at-tip+dirty repo syncs (idempotent)"   "$(sync_all_refs >/dev/null 2>&1; echo $?)" 0

e2e_repo_dir() { echo "$TMP/not-cloned"; }
write_baseline '{"fixture-repo":"main"}'
assert_exit "uncloned repo is skipped, not failed"   "$(sync_all_refs >/dev/null 2>&1; echo $?)" 0

# ── Workflow ref inputs must not shadow e2e-refs.json ────────────────────────
# On workflow_dispatch, GitHub populates every declared input with its default,
# and a non-empty ref input outranks shared/e2e-refs.json (see resolve-refs.ts
# precedence). A default of "main"/"clpr" therefore makes a bare dispatch silently
# ignore the pins in shared/e2e-refs.json. Defaults must stay
# empty so blank means "use the file" and only an explicit -f overrides. The
# overrides are now one `refs` JSON input; `*_ref` is still matched in case a
# per-repo input comes back.
echo ""
_E2E_WORKFLOWS=(.github/workflows/e2e-report-clpr.yml .github/workflows/e2e-report-reusable.yml)
for _wf in "${_E2E_WORKFLOWS[@]}"; do
  _found=$(grep -cE '^      (refs|[a-z_]+_ref):$' "$MONO_ROOT/$_wf" || true)
  assert_eq "$(basename "$_wf"): declares exactly one ref-override input" "$_found" "1"
  _bad=$(awk '/^      (refs|[a-z_]+_ref):$/{n=$1; f=1} f && /^        default:/{if ($2 != "\"\"") print n, $2; f=0}' \
    "$MONO_ROOT/$_wf")
  assert_eq "$(basename "$_wf"): the ref-override input defaults to empty" "$_bad" ""
done

# ── Sibling checkouts stay driven by the resolver ────────────────────────────
# Adding a sibling must not need a workflow edit, so no e2e workflow may name a
# sibling in a checkout, and the reusable workflow's fixed checkout slots must
# match the count its "Validate refs" guard enforces — and hold every repo.
_RW="$MONO_ROOT/.github/workflows/e2e-report-reusable.yml"
_literal=$(cd "$MONO_ROOT" && grep -nE 'repository: [a-z-]+/[a-z]' "${_E2E_WORKFLOWS[@]}" || true)
assert_eq "no e2e workflow hardcodes a sibling checkout" "$_literal" ""
_slots=$(grep -cE '^      - name: Checkout sibling [0-9]+ ' "$_RW" || true)
_declared=$(awk '/^          CHECKOUT_SLOTS:/{print $2; exit}' "$_RW")
assert_eq "CHECKOUT_SLOTS matches the number of checkout steps" "$_declared" "$_slots"
_repo_count=$(jq -r 'keys[] | select(startswith("$") | not)' "$REPO_ROOT/shared/e2e-refs.json" | wc -l | tr -d ' ')
assert_eq "there are enough checkout slots for every sibling" \
  "$([ "$_slots" -ge "$_repo_count" ] && echo yes || echo "no: $_slots slots, $_repo_count repos")" "yes"
assert_contains "e2e-report-clpr.yml: runs the reusable workflow" \
  "$(cat "$MONO_ROOT/.github/workflows/e2e-report-clpr.yml")" "uses: ./.github/workflows/e2e-report-reusable.yml"
assert_contains "e2e-report-clpr.yml: e2e job's check name is \"e2e-clpr\"" \
  "$(cat "$MONO_ROOT/.github/workflows/e2e-report-clpr.yml")" "    name: e2e-clpr"

# ── Summary ──────────────────────────────────────────────────────────────────

echo ""
echo "  $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
