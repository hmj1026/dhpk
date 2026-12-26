#!/usr/bin/env python3
"""Graduation scan for the stop-advisory-dispatch.sh Stop hook.

Counts the auto-memory entries a session transcript cites, keeps a cross-session
count and confidence score per entry, and rewrites the AUTO-GENERATED region of
the graduation-candidates report. The scoring design is described in the
graduation-scan block of stop-advisory-dispatch.sh.

Usage: graduation_scan.py <transcript> <counts_json> <candidates_md> <repo_root>

Environment overrides:
    CLAUDE_HOOK_MEMORY_DIR          memory directory (default: the auto-memory
                                    directory of <repo_root>)
    CLAUDE_HOOK_MIN_SPAN_HOURS      time-span gate, hours (default 24)
    CLAUDE_HOOK_MIN_DISTINCT_DATES  time-span gate, distinct dates (default 3)
"""
import datetime
import hashlib
import json
import os
import pathlib
import re
import sys

DEFAULT_MIN_SPAN_HOURS = 24
DEFAULT_MIN_DISTINCT_DATES = 3
WINDOW_BASE = 20
MAX_COUNTED_SESSIONS = 200
PRUNE_DECAY = 0.3
CONFIDENCE_UP = 0.1
CONFIDENCE_DOWN = 0.2

START = "<!-- AUTO-GENERATED:START -->"
END = "<!-- AUTO-GENERATED:END -->"

CITATION = re.compile(r"memory/([a-z0-9][a-z0-9_-]*)\.md", re.IGNORECASE)

# Phase B trap re-occurrence heuristic.
RE_OCCUR_SIGNAL = re.compile(
    r"[踩又再](?!到頂|到底).{0,30}(trap|bug|錯|錯誤|fail|regression|崩|壞|錯掉|噴|warning)",
    re.IGNORECASE,
)
WEAK_SIGNAL = re.compile(
    r"(?:又|再|還是|仍).{0,5}(?:踩(?!到頂|到底)|錯|fail)",
    re.IGNORECASE,
)

ORPHAN_NOTES = (
    "Source memory file missing — renamed / deleted / never written (e.g. smoke-test residue).",
    "Confidence −0.3 once per session, then count −1, finally tombstoned.",
    "",
)


def env_int(name, default):
    """Return the integer value of an env override; default when unset or invalid."""
    try:
        return int(os.environ.get(name, default))
    except ValueError:
        return default


def compute_claude_memory_slug(repo_root):
    """Mirror Claude Code's project-dir naming: '/' → '-', '_' → '-',
    keep leading dash. e.g. /home/u/projects/foo_bar -> -home-u-projects-foo-bar"""
    return str(pathlib.Path(repo_root).resolve()).replace("/", "-").replace("_", "-")


def resolve_memory_dir(repo_root):
    """The env override wins so tests can isolate from the real ~/.claude tree."""
    override = os.environ.get("CLAUDE_HOOK_MEMORY_DIR")
    if override:
        return pathlib.Path(override)
    return pathlib.Path.home() / ".claude" / "projects" / compute_claude_memory_slug(repo_root) / "memory"


def memory_entry_exists(memory_dir, entry):
    return (memory_dir / f"{entry}.md").is_file()


def passes_time_gate(rec):
    fs, ls = rec.get("first_seen"), rec.get("last_seen")
    if not fs or not ls:
        return False
    try:
        d_fs = datetime.datetime.fromisoformat(fs)
        d_ls = datetime.datetime.fromisoformat(ls)
    except ValueError:
        return False
    min_span_hours = env_int("CLAUDE_HOOK_MIN_SPAN_HOURS", DEFAULT_MIN_SPAN_HOURS)
    if (d_ls - d_fs).total_seconds() < min_span_hours * 3600:
        return False
    sd = rec.get("seen_dates") or [fs[:10], ls[:10]]
    return len(set(sd)) >= env_int("CLAUDE_HOOK_MIN_DISTINCT_DATES", DEFAULT_MIN_DISTINCT_DATES)


def load_state(counts_path):
    """Return (state, stored): the state in schema v2, and its JSON as read
    (None when there was no usable file)."""
    state = {"schema_version": 2, "updated_at": "", "entries": {}}
    stored = None
    try:
        with open(counts_path, "r", encoding="utf-8") as f:
            loaded = json.load(f)
        if isinstance(loaded, dict) and isinstance(loaded.get("entries"), dict):
            stored = json.dumps(loaded)
            state = loaded
            state.setdefault("schema_version", 1)
    except (FileNotFoundError, ValueError):
        pass

    # Schema v1 → v2 migration: synthesize seen_dates from first/last_seen.
    if state.get("schema_version", 1) < 2:
        for rec in state["entries"].values():
            dates = {(rec.get("first_seen") or "")[:10], (rec.get("last_seen") or "")[:10]}
            dates.discard("")
            rec.setdefault("seen_dates", sorted(dates))
        state["schema_version"] = 2
    return state, stored


def cited_entries(transcript_text):
    """Cited entry names, without the MEMORY index and names under 4 characters."""
    cited = {name.lower() for name in CITATION.findall(transcript_text)}
    return {name for name in cited if name != "memory" and len(name) >= 4}


def is_trap_reoccurred(entry_name, lines):
    margin = max(5, min(WINDOW_BASE, len(lines) // 4 or WINDOW_BASE))
    boundary_re = re.compile(r"\b" + re.escape(entry_name) + r"\b", re.IGNORECASE)
    for ref_idx, line in enumerate(lines):
        if not boundary_re.search(line):
            continue
        window = "\n".join(lines[max(0, ref_idx - margin):ref_idx + margin])
        if RE_OCCUR_SIGNAL.search(window) or WEAK_SIGNAL.search(window):
            return True
    return False


# === Counted sessions ===
# Keyed by the session digest, least recently used first. Each record holds the
# entries the session was counted for, with the positive confidence change
# applied (null once the negative one applies), and the orphan entries it
# already decayed.

def read_sessions(raw):
    """Keep the usable part of the stored records; drop damaged ones."""
    sessions = {}
    for key, item in (raw if isinstance(raw, dict) else {}).items():
        if not isinstance(item, dict):
            continue
        entries, decayed = item.get("entries"), item.get("decayed")
        sessions[key] = {
            "entries": {
                # The range also rejects NaN and infinity; the type rejects booleans.
                name: change if type(change) in (int, float) and 0 <= change <= 1 else None
                for name, change in (entries if isinstance(entries, dict) else {}).items()
            },
            "decayed": [n for n in decayed if isinstance(n, str)] if isinstance(decayed, list) else [],
        }
    return sessions


def session_digest(transcript_path):
    return hashlib.sha256(os.fsencode(os.path.realpath(transcript_path))).hexdigest()


def prune_orphans(entries, session, memory_dir):
    """Orphan entries decay once per session, then tombstone."""
    for entry, rec in list(entries.items()):
        if memory_entry_exists(memory_dir, entry):
            rec.pop("orphan", None)
            continue
        rec["orphan"] = True
        if entry in session["decayed"]:
            continue
        session["decayed"].append(entry)
        rec["confidence"] = round(max(0.0, float(rec.get("confidence", 0.5)) - PRUNE_DECAY), 2)
        if rec["confidence"] <= 0.0:
            rec["count"] = max(0, int(rec.get("count", 0)) - 1)
        if rec.get("count", 0) <= 0:
            del entries[entry]


def change_confidence(rec, delta):
    cur = float(rec.get("confidence", 0.5)) + delta
    rec["confidence"] = round(min(1.0, max(0.0, cur)), 2)
    rec["decay_warning"] = (rec["confidence"] <= 0.2)


def count_citations(entries, counted, cited, lines, now_iso):
    """Count each cited entry once for this session and record today's date."""
    today = now_iso[:10]
    for entry in sorted(cited):
        rec = entries.get(entry)
        if entry not in counted:
            rec = rec or {
                "count": 0,
                "first_seen": now_iso,
                "confidence": 0.5,
                "seen_dates": [],
            }
            rec["count"] = int(rec.get("count", 0)) + 1
            rec["last_seen"] = now_iso
            rec.setdefault("first_seen", now_iso)
            before = float(rec.get("confidence", 0.5))
            trap = is_trap_reoccurred(entry, lines)
            change_confidence(rec, -CONFIDENCE_DOWN if trap else CONFIDENCE_UP)
            counted[entry] = None if trap else round(rec["confidence"] - before, 2)
            entries[entry] = rec
        elif rec is None:
            continue  # tombstoned since this session was counted
        elif counted[entry] is not None and is_trap_reoccurred(entry, lines):
            change_confidence(rec, -counted[entry] - CONFIDENCE_DOWN)
            counted[entry] = None

        seen_dates = rec.setdefault("seen_dates", [])
        if today not in seen_dates:
            seen_dates.append(today)
            rec["last_seen"] = now_iso


def update_state(state, transcript_path, transcript_text, memory_dir, now_iso):
    """Apply one Stop run of the transcript's session to the state."""
    key = session_digest(transcript_path)
    sessions = read_sessions(state.get("sessions"))
    session = sessions.pop(key, None) or {"entries": {}, "decayed": []}

    prune_orphans(state["entries"], session, memory_dir)
    cited = {e for e in cited_entries(transcript_text) if memory_entry_exists(memory_dir, e)}
    count_citations(state["entries"], session["entries"], cited, transcript_text.splitlines(), now_iso)

    if session["entries"] or session["decayed"]:
        sessions[key] = session  # last: the one used most recently
    if sessions or "sessions" in state:
        state["sessions"] = dict(list(sessions.items())[-MAX_COUNTED_SESSIONS:])


def write_atomically(path, text):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(text)
    os.replace(tmp, path)


def serialized_form(data):
    """Keys sorted, except in `sessions`, whose order is the eviction order."""
    document = json.loads(json.dumps(data, sort_keys=True))
    if "sessions" in data:
        document["sessions"] = data["sessions"]
    return document


def save_state(counts_path, state, stored, now_iso):
    """Rewrite the counts file only when the state differs from the stored one."""
    if json.dumps(serialized_form(state)) == stored:
        return
    state["updated_at"] = now_iso
    write_atomically(counts_path, json.dumps(serialized_form(state), ensure_ascii=False, indent=2))


def suggested_target(entry, rec, memory_dir):
    if rec.get("orphan") or not memory_entry_exists(memory_dir, entry):
        return "orphan"
    if rec["count"] < 3:
        return None
    if rec["confidence"] <= 0.2:
        return "decay"
    if not passes_time_gate(rec):
        return None
    if rec["confidence"] >= 0.7:
        return "rule"
    return "skill"


def fmt_iso(s):
    return (s or "")[:10]


def build_active_section(rows):
    if not rows:
        return "## Active Candidates\n\n(No candidates yet — accrue 3+ cross-session references)\n"
    out = ["## Active Candidates", ""]
    out.append("| Entry | Count | First Seen | Last Seen | Confidence | Suggested Target |")
    out.append("|---|---|---|---|---|---|")
    for entry, rec, target in rows:
        out.append(
            f"| {entry} | {rec['count']} | {fmt_iso(rec.get('first_seen'))} | "
            f"{fmt_iso(rec.get('last_seen'))} | {rec['confidence']:.2f} | {target} |"
        )
    out.append("")
    return "\n".join(out)


def build_warning_section(title, notes, rows):
    if not rows:
        return f"## {title}\n\n(None)\n"
    out = [f"## {title}", "", *notes]
    out.append("| Entry | Count | Last Seen | Confidence |")
    out.append("|---|---|---|---|")
    for entry, rec, _target in rows:
        out.append(
            f"| {entry} | {rec['count']} | {fmt_iso(rec.get('last_seen'))} | "
            f"{rec['confidence']:.2f} |"
        )
    out.append("")
    return "\n".join(out)


def build_report_block(entries, memory_dir):
    """Return the AUTO-GENERATED region, markers included."""
    ordered = sorted(entries.items(), key=lambda kv: (-kv[1].get("count", 0), -kv[1].get("confidence", 0)))
    rows = [(entry, rec, suggested_target(entry, rec, memory_dir)) for entry, rec in ordered]
    return (
        START + "\n\n"
        + build_active_section([r for r in rows if r[2] in ("rule", "skill")]) + "\n"
        + build_warning_section("Orphan Entries", ORPHAN_NOTES, [r for r in rows if r[2] == "orphan"]) + "\n"
        + build_warning_section("Decay Warnings", (), [r for r in rows if r[2] == "decay"]) + "\n"
        + END
    )


def update_report(candidates_path, entries, memory_dir):
    """Rewrite the AUTO-GENERATED region of an existing report; never create one."""
    try:
        with open(candidates_path, "r", encoding="utf-8") as f:
            md_text = f.read()
    except FileNotFoundError:
        return
    i = md_text.find(START)
    j = md_text.find(END)
    if i < 0 or j < i:
        return
    write_atomically(candidates_path, md_text[:i] + build_report_block(entries, memory_dir) + md_text[j + len(END):])


def scan(transcript_path, counts_path, candidates_path, repo_root):
    try:
        with open(transcript_path, "r", encoding="utf-8", errors="replace") as f:
            transcript_text = f.read()
    except OSError:
        return
    memory_dir = resolve_memory_dir(repo_root)
    now_iso = datetime.datetime.now().astimezone().replace(microsecond=0).isoformat()
    state, stored = load_state(counts_path)
    update_state(state, transcript_path, transcript_text, memory_dir, now_iso)
    save_state(counts_path, state, stored, now_iso)
    update_report(candidates_path, state["entries"], memory_dir)


def main(argv):
    if len(argv) != 5 or not all(argv[1:]):
        sys.stderr.write("usage: graduation_scan.py <transcript> <counts_json> <candidates_md> <repo_root>\n")
        return 2
    scan(*argv[1:])
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
