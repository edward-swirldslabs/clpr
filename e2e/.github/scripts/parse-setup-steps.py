"""Parse a setup log into step records appended to steps.jsonl.

Usage: parse-setup-steps.py <log> <steps.jsonl> <setup_exit> <line_offset>

setup.sh prints `=== Step <id>: <name> ===` on its own line at the start of
each step; each record spans one marker up to the next. The last step in the
log is implicitly the failing step if setup_exit != 0; every other step is
assumed complete.

<log> may be one per-stage slice of setup.log: <line_offset> is the number of
setup.log lines preceding it, so line_start/line_end point into setup.log.
Records are always appended; run-setup.sh truncates steps.jsonl at the start
of a run.
"""
import json, re, sys
from pathlib import Path

log_path = Path(sys.argv[1])
out_path = Path(sys.argv[2])
setup_exit = int(sys.argv[3])
line_offset = int(sys.argv[4])

text = log_path.read_text(errors="replace").splitlines(keepends=False)

marker_re = re.compile(r"^=== (?:[^:=]*?)(?:Step|STAGE)(?:\s+([^:=]+?))?\s*:\s*(.+?)\s*(?:===)?\s*$")
task_summary_header_re = re.compile(r"^===\s+(.+?)\s+task summary\s+===\s*$", re.IGNORECASE)
task_summary_line_re = re.compile(r"^\s*-\s+([^:]+):\s+([a-zA-Z-]+)(?:\s+in\s+\d+s)?\s+\(log:\s+(.+?)\)\s*$")
markers = []
for i, line in enumerate(text):
    m = marker_re.match(line)
    if m:
        markers.append({"line": i, "id": (m.group(1) or ""), "name": (m.group(2) or "").strip()})

steps = []
for idx, mk in enumerate(markers):
    start = mk["line"]
    end = markers[idx + 1]["line"] - 1 if idx + 1 < len(markers) else len(text) - 1
    body = text[start + 1:end + 1]
    # Determine status:
    # - If this is the last marker AND setup_exit != 0, this step failed.
    # - Otherwise the step is assumed to have completed; we surface warning
    #   signals (Error/FATAL/CrashLoopBackOff/etc.) as flaky annotations.
    is_last = idx + 1 == len(markers)
    if is_last and setup_exit != 0:
        status = "failed"
    else:
        status = "passed"

    warn_re = re.compile(r"(?i)\b(error|fatal|failed|crashloopbackoff|imagepullbackoff|exception|denied|refused|cannot|unable to|not active)\b")

    # Known-benign false positives: lines that match warn_re only because a
    # trigger word appears descriptively, not because anything failed. Each rule
    # is CONTEXT-AWARE — it inspects the matching line AND its neighbours so a
    # phrase is only suppressed when the surrounding lines confirm it's benign;
    # the same words appearing in a genuine error context are still reported.
    # A rule takes (idx, lines) and returns True to suppress lines[idx].
    def _gradle_banner_highlight(idx, lines):
        # "Building Docker images" (Step 1) runs gradle, which on a cold start
        # prints its release banner listing feature highlights, e.g.:
        #     Welcome to Gradle 9.3.1!
        #     Here are the highlights of this release:
        #      - Test reporting improvements
        #      - Error and warning improvements   <-- matches warn_re on "Error"
        #      - Build authoring improvements
        # Only suppress when the line IS that bullet AND a directly adjacent
        # line is a sibling "... improvements" highlight bullet — i.e. it's part
        # of the banner, not a standalone error that happens to share the words.
        if not re.search(r"(?i)^\s*-\s*error and warning improvements\s*$", lines[idx]):
            return False
        bullet_re = re.compile(r"(?i)^\s*-\s+.*\bimprovements\s*$")
        prev_line = lines[idx - 1] if idx > 0 else ""
        next_line = lines[idx + 1] if idx + 1 < len(lines) else ""
        return bool(bullet_re.match(prev_line) or bullet_re.match(next_line))

    def _debconf_frontend_noise(idx, lines):
        # Docker/apt occasionally prints non-fatal debconf fallback noise during
        # image builds even when the install succeeds. Keep the whole family of
        # frontend fallback chatter out of the warning summary so passing builds
        # do not get a flaky banner.
        return bool(re.search(
            r"(?i)^#\d+\s+\d+\.\d+\s+debconf: (?:"
            r"unable to initialize frontend: (?:Dialog|Readline|Teletype)|"
            r"falling back to frontend: (?:Readline|Teletype|Noninteractive)|"
            r"delaying package configuration, since apt-utils is not installed|"
            r"\(TERM is not set, so the dialog frontend is not usable\.\)|"
            r"\(Can't locate Term/ReadLine\.pm .*\)|"
            r"\(This frontend requires a controlling tty\.\)"
            r")$",
            lines[idx],
        ))
    
    def _parallel_runner_noise(idx, lines):
        # Suppress noise from parallel runner output that is known to be benign.
        return bool(re.search(
            r"(?i)^\[.*] progress: .*failed=0.*pending=.*",
            lines[idx],
        ))

    benign_rules = [_gradle_banner_highlight, _debconf_frontend_noise, _parallel_runner_noise]
    def is_benign(idx, lines):
        return any(rule(idx, lines) for rule in benign_rules)
    warnings = [
        line
        for i, line in enumerate(body)
        if warn_re.search(line) and not line.startswith("==") and not is_benign(i, body)
    ]

    # Parse optional parallel-runner summaries emitted by stage scripts, e.g.:
    #   === networks task summary ===
    #     - besu1: success (log: /path/besu1.log)
    task_summaries = []
    current_summary_stage = None
    for line in body:
        header_match = task_summary_header_re.match(line)
        if header_match:
            current_summary_stage = header_match.group(1).strip()
            continue

        task_match = task_summary_line_re.match(line)
        if task_match:
            task_summaries.append({
                "stage": current_summary_stage,
                "task_id": task_match.group(1).strip(),
                "status": task_match.group(2).strip().lower(),
                "log": task_match.group(3).strip(),
            })

    failed_task_summaries = [t for t in task_summaries if t["status"] != "success"]
    head = body[:40]
    tail = body[-60:] if len(body) > 60 else []

    steps.append({
        "id": mk["id"],
        "name": mk["name"],
        "status": status,
        "line_start": line_offset + start + 1,
        "line_end": line_offset + end + 1,
        "head_excerpt": head,
        "tail_excerpt": tail,
        "warning_count": len(warnings),
        "warning_excerpts": warnings[:20],
        "task_summary_count": len(task_summaries),
        "task_failed_count": len(failed_task_summaries),
        "task_summaries": task_summaries,
    })

with out_path.open("a") as f:
    for s in steps:
        f.write(json.dumps(s) + "\n")

print(f"Parsed {len(steps)} step(s). setup_exit={setup_exit}", file=sys.stderr)
