#!/usr/bin/env python3
"""Render topology and work context by ascending directory paths only."""

from __future__ import annotations

import argparse
import datetime as dt
import errno
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path
from typing import TYPE_CHECKING, NamedTuple, TypedDict

if TYPE_CHECKING:
    from typing_extensions import TypeGuard

_QUOTED_MIN_LENGTH = 2
_EXCERPT_LIMIT = 800

SHELVES = {"rigs", "pods", "seats", "missions", "slices"}
# The daemon's exact current-work refusal meaning "this seat holds no in-progress typed baton"
# (daemon domain/current-work.js, NO_TYPED_IN_PROGRESS). Only this exact text earns the work-root
# fallback. Compare by equality, not prefix: the sibling refusal "no typed in-progress work
# resolved to a work node" is a resolution failure and must stay a named gap. If the daemon's
# If wording changes, equality fails toward a named gap, never a silent fallback.
NO_CURRENT_BATON_BASIS = (
    "no typed in-progress work (only in-progress rows are considered; a typed row that is "
    "pending or blocked is not current work)"
)
# The daemon's session-name character set and human-class refs (domain/session-name.ts:
# validateSessionName, isHumanSeatSessionRef).
SESSION_CHARS = re.compile(r"[A-Za-z0-9\-_.@]+")
HUMAN_CLASS_SESSION = re.compile(
    r"human(?:-[A-Za-z0-9._-]+)?@(?:kernel|host)|[A-Za-z0-9._:-]+@external"
)


class Candidate(TypedDict, total=False):
    """A work candidate from queue evidence."""

    mission: str | None
    slice: str | None
    intent: str | None
    source: str | None
    unresolved: str | None
    kind: str | None
    workNodePath: str | None


class QueueRow(TypedDict, total=False):
    """A held, pending, or unresolved queue row."""

    qitemId: str | None
    summary: str | None
    blockedOn: str | None
    continuation: str | None
    reason: str | None
    missions: list[str] | None


class WorkEvidence(TypedDict, total=False):
    """Queue evidence used to render the work trace."""

    candidates: list[Candidate]
    unknown: list[QueueRow]
    held: list[QueueRow]
    next: list[QueueRow]
    heldTruncated: bool
    nextTruncated: bool
    heldAndNextTruncated: bool
    missionsRoot: str | None
    missionsOnHost: list[str]
    missionsOnHostTruncated: bool


def _is_dict(value: object) -> TypeGuard[dict[object, object]]:
    return isinstance(value, dict)


def _is_list(value: object) -> TypeGuard[list[object]]:
    return isinstance(value, list)


def _object_map(value: object) -> dict[str, object] | None:
    if not _is_dict(value):
        return None
    out: dict[str, object] = {}
    for key, item in value.items():
        if not isinstance(key, str):
            return None
        out[key] = item
    return out


def _string_list(value: object) -> bool:
    if not _is_list(value):
        return False
    return all(isinstance(item, str) for item in value)


def _row_list(value: object, fields: tuple[str, ...], *, missions: bool = False) -> bool:
    if not _is_list(value):
        return False
    for item in value:
        row = _object_map(item)
        if row is None:
            return False
        for key in fields:
            field = row.get(key)
            if field is not None and not isinstance(field, str):
                return False
        if missions and row.get("missions") is not None and not _string_list(row["missions"]):
            return False
    return True


def _work_evidence(value: object) -> TypeGuard[WorkEvidence]:
    data = _object_map(value)
    candidate_fields = (
        "mission",
        "slice",
        "intent",
        "source",
        "unresolved",
        "kind",
        "workNodePath",
    )
    row_fields = ("qitemId", "summary", "blockedOn", "continuation", "reason")
    if data is None or not _row_list(data.get("candidates", []), candidate_fields):
        return False
    for key in ("unknown", "held", "next"):
        if key in data and not _row_list(data[key], row_fields, missions=True):
            return False
    for key in (
        "heldTruncated",
        "nextTruncated",
        "heldAndNextTruncated",
        "missionsOnHostTruncated",
    ):
        if key in data and not isinstance(data[key], bool):
            return False
    if (
        "missionsRoot" in data
        and data["missionsRoot"] is not None
        and not isinstance(data["missionsRoot"], str)
    ):
        return False
    return "missionsOnHost" not in data or _string_list(data["missionsOnHost"])


def rig_output(*args: str) -> str | None:
    """Run an allowed rig query.

    Returns:
        The stripped output, or None when the query fails.

    """
    allowed = {
        ("whoami", "--json"),
        ("config", "get", "topology.root"),
        ("config", "get", "workspace.root"),
    }
    executable = shutil.which("rig")
    if args not in allowed or executable is None:
        return None
    try:
        result = subprocess.run(
            [executable, *args],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    value = (result.stdout or "").strip()
    return value if result.returncode == 0 and value else None


def configured_root(key: str, env_key: str) -> Path | None:
    """Resolve a configured root.

    Returns:
        The absolute root, or None when it is not configured.

    """
    value = os.environ.get(env_key) or rig_output("config", "get", key)
    return Path(value).expanduser().resolve() if value else None


def under_root(path: Path, root: Path) -> bool:
    """Check whether a path lies under a root.

    Returns:
        Whether the path is inside the root.

    """
    try:
        path.relative_to(root)
    except ValueError:
        return False
    else:
        return True


def ascent(start: Path, root: Path) -> tuple[list[Path] | None, str | None]:
    """Collect non-shelf nodes from the root to the start.

    Returns:
        The nodes and any path-resolution error.

    """
    start = start.expanduser().resolve()
    if not under_root(start, root):
        return None, f"start is outside configured root: {start}"
    nodes: list[Path] = []
    current = start
    while True:
        if current.name not in SHELVES:
            nodes.append(current)
        if current == root:
            break
        parent = current.parent
        if parent == current:
            return None, f"could not reach configured root: {root}"
        current = parent
    return list(reversed(nodes)), None


def read(path: Path) -> str | None:
    """Read text from a path.

    Returns:
        The decoded text, or None if the file is unreadable.

    """
    try:
        return path.read_text(encoding="utf8", errors="replace")
    except OSError:
        return None


def resolve_notes(node: Path) -> tuple[tuple[Path, str] | None, str | None]:
    """Resolve the notes file through the rig command.

    Returns:
        The path and name, or a resolution error.

    """
    executable = shutil.which("rig")
    if executable is None:
        error = FileNotFoundError(errno.ENOENT, os.strerror(errno.ENOENT), "rig")
        return None, f"resolver command could not start: {error}"
    if not node.is_absolute():
        return None, "resolver command could not start"
    try:
        result = subprocess.run(
            [executable, "scope", "resolve-notes", str(node), "--json"],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
    except subprocess.TimeoutExpired:
        return None, "resolver command timed out"
    except OSError as error:
        return None, f"resolver command could not start: {error}"
    if result.returncode != 0:
        detail = (result.stderr or result.stdout or "").strip().splitlines()
        suffix = f": {detail[0]}" if detail else ""
        return None, f"resolver command exited {result.returncode}{suffix}"
    return _parse_notes_result(result.stdout)


def _parse_notes_result(raw: str) -> tuple[tuple[Path, str] | None, str | None]:
    try:
        payload = _object_map(json.loads(raw))
    except (json.JSONDecodeError, TypeError):
        return None, "resolver command returned malformed JSON"
    if payload is None or payload.get("ok") is not True or "resolution" not in payload:
        return None, "resolver command returned an invalid success shape"
    resolution = payload["resolution"]
    if resolution is None:
        return None, None
    resolution_map = _object_map(resolution)
    if resolution_map is None:
        return None, "resolver command returned an invalid resolution shape"
    resolved_path = resolution_map.get("path")
    resolved_name = resolution_map.get("name")
    if not isinstance(resolved_path, str) or not isinstance(resolved_name, str):
        return None, "resolver command returned an invalid resolution shape"
    return (Path(resolved_path), resolved_name), None


def intent(text: str | None) -> str | None:
    """Extract the intent field from frontmatter.

    Returns:
        The readable intent, or None when absent.

    """
    if not text or not text.startswith("---"):
        return None
    match = re.match(r"^---\s*\n(.*?)\n---(?:\s*\n|$)", text, re.DOTALL)
    if not match:
        return None
    lines = match.group(1).splitlines()
    for index, line in enumerate(lines):
        found = re.match(r"^intent:\s*(.*)$", line)
        if not found:
            continue
        return _intent_value(found.group(1).strip(), lines[index + 1 :])
    return None


def _intent_value(value: str, following: list[str]) -> str | None:
    if value in {"|", ">", "|-", ">-", "|+", ">+"}:
        block: list[str] = []
        for later in following:
            if later and not later[0].isspace():
                break
            block.append(later.strip())
        return " ".join(part for part in block if part)
    if len(value) >= _QUOTED_MIN_LENGTH and value[0] == value[-1] and value[0] in {"'", '"'}:
        if value[0] == '"':
            try:
                decoded: object = json.loads(value)
                if isinstance(decoded, str):
                    return decoded
            except json.JSONDecodeError:
                pass
        return value[1:-1]
    return value or None


def light_learned(text: str | None) -> str:
    """Bound a learned-context excerpt.

    Returns:
        The excerpt, with a marker when it is truncated.

    """
    if not text:
        return ""
    body = re.sub(r"^---\s*\n.*?\n---\s*\n", "", text, count=1, flags=re.DOTALL).strip()
    if len(body) <= _EXCERPT_LIMIT:
        return body
    boundary = body.rfind("\n", 0, _EXCERPT_LIMIT)
    return (
        body[: boundary if boundary > 0 else _EXCERPT_LIMIT].rstrip()
        + "\n[… use --depth full for the rest]"
    )


# OPR.0.7.0.12 — the refocus packet (--packet). Duties and notes are carried as text by
# conventional section, with an honest "not found" and a bounded excerpt otherwise; nobody is
# asked to add headings. Old files are named with their measured age as a cue, not a verdict.
DUTY_HEADINGS = ("my job here", "standing duties")
NOTES_STATE_HEADINGS = ("current state",)
HEADING = re.compile(r"^(#{1,6})\s+(.*?)\s*#*\s*$")
DEFAULT_NOTES_MAX_AGE_DAYS = 14


def heading_sections(text: str | None, wanted: tuple[str, ...]) -> list[tuple[str, str]]:
    """Extract matching Markdown sections.

    Returns:
        Pairs of section titles and their bodies.

    """
    lines = re.sub(r"^---\s*\n.*?\n---\s*\n", "", text or "", count=1, flags=re.DOTALL).splitlines()
    found: list[tuple[str, str]] = []
    for index, line in enumerate(lines):
        match = HEADING.match(line)
        if not match or not match.group(2).strip().lower().startswith(wanted):
            continue
        level = len(match.group(1))
        body: list[str] = []
        for later in lines[index + 1 :]:
            heading = HEADING.match(later)
            if heading and len(heading.group(1)) <= level:
                break
            body.append(later)
        found.append((match.group(2).strip(), "\n".join(body).strip()))
    return found


def by_section(text: str | None, wanted: tuple[str, ...], path: Path) -> str:
    """Render selected sections or an explicit gap.

    Returns:
        The selected text and any missing-section notice.

    """
    found = heading_sections(text, wanted)
    shown = "\n\n".join(f"{title}\n{body}" if body else title for title, body in found)
    missing = [
        phrase
        for phrase in wanted
        if not any(title.lower().startswith(phrase) for title, _ in found)
    ]
    if not missing:
        return shown
    if not found:
        names = " or ".join(f'"{phrase.upper()}"' for phrase in wanted)
        return (
            f"SECTION NOT FOUND — no {names} heading in {path}; bounded excerpt follows\n"
            f"{light_learned(text)}"
        )
    # Some sections matched: name each one that did not, with the same bounded excerpt, so text
    # kept under another heading is not silently dropped.
    names = ", ".join(f'"{phrase.upper()}"' for phrase in missing)
    return (
        f"{shown}\n\nSECTION NOT FOUND — no {names} heading in {path}; "
        f"bounded excerpt follows\n{light_learned(text)}"
    )


def notes_max_age_days() -> float:
    """Read the configured old-notes threshold.

    Returns:
        A positive threshold in days.

    """
    try:
        value = float(
            os.environ.get("OPENRIG_REFOCUS_NOTES_MAX_AGE_DAYS", str(DEFAULT_NOTES_MAX_AGE_DAYS))
        )
    except ValueError:
        return DEFAULT_NOTES_MAX_AGE_DAYS
    return value if value > 0 else DEFAULT_NOTES_MAX_AGE_DAYS


def age_cue(path: Path, text: str | None) -> str | None:
    """Describe stale notes using their update date or mtime.

    Returns:
        An old-notes notice, or None for current or unreadable notes.

    """
    threshold = notes_max_age_days()
    updated, source = None, "mtime"
    match = re.match(r"^---\s*\n(.*?)\n---", text or "", re.DOTALL)
    if match:
        found = re.search(r"^updated:\s*[\"']?(\d{4}-\d{2}-\d{2})", match.group(1), re.MULTILINE)
        if found:
            try:
                updated = dt.datetime.strptime(found.group(1), "%Y-%m-%d").replace(
                    tzinfo=dt.timezone.utc
                )
                source = "updated"
            except ValueError:
                updated = None
    if updated is None:
        try:
            updated = dt.datetime.fromtimestamp(path.stat().st_mtime, dt.timezone.utc)
        except OSError:
            return None
    age = (dt.datetime.now(dt.timezone.utc) - updated).total_seconds() / 86400
    if age <= threshold:
        return None
    return f"OLD NOTES — {path}, {age:.0f} days old, source {source}, threshold {threshold:g} days"


def render_topology(
    start: Path, root: Path, depth: str, failures: list[str], *, packet: bool = False
) -> str:
    """Render the topology chain.

    Returns:
        The chain text with any missing-link notices.

    """
    output = ["## TOPOLOGY TRACE", f"root: {root}", f"start: {start}"]
    nodes, error = ascent(start, root)
    if error:
        failures.append(error)
        return "\n".join([*output, f"TRACE GAP — {error}"])
    if nodes is None:
        return "\n".join([*output, "TRACE GAP — no resolved path"])
    for node in nodes:
        chain_file = node / "LEARNED.md"
        text = read(chain_file)
        label = node.relative_to(root) or Path()
        if text is None:
            output.append(f"\n### {label}\nMISSING LINK — {chain_file}")
            continue
        if depth == "full":
            body = text.strip()
        elif packet and node == nodes[-1]:
            # The seat's own file: its job and standing duties as text.
            body = by_section(text, DUTY_HEADINGS, chain_file)
        else:
            body = light_learned(text)
        output.append(f"\n### {label} · LEARNED.md\n{body}")
        cue = age_cue(chain_file, text) if packet else None
        if cue:
            output.append(cue)
    return "\n".join(output)


class _WorkRenderOptions(NamedTuple):
    packet: bool = False
    fallback: str | None = None


_DEFAULT_WORK_OPTIONS = _WorkRenderOptions()


def _work_spec(node: Path, root: Path, depth: str) -> str:
    label = node.relative_to(root) or Path()
    spec = next((path for path in (node / "SPEC.md", node / "README.md") if path.is_file()), None)
    if spec is None:
        return f"\n### {label}\nMISSING LINK — no SPEC.md or README.md at {node}"
    text = read(spec) or ""
    if depth == "full":
        body = text.strip()
    else:
        value = intent(text)
        body = f"intent: {value}" if value else "MISSING INTENT — no readable intent: field"
    return f"\n### {label} · {spec.name}\n{body}"


def _notes_text(
    path: Path, name: str, depth: str, failures: list[str], *, packet: bool
) -> list[str]:
    if depth != "full" and not packet:
        try:
            size = path.stat().st_size
        except OSError:
            failures.append(f"unreadable notes: {path}")
            return [f"NOTES RESOLUTION GAP — resolved {name} became unreadable at {path}"]
        return [f"NOTES · {name} · {size} bytes · {path}"]
    text = read(path)
    if text is None:
        failures.append(f"unreadable notes: {path}")
        return [f"NOTES RESOLUTION GAP — resolved {name} became unreadable at {path}"]
    body = text.strip() if depth == "full" else by_section(text, NOTES_STATE_HEADINGS, path)
    output = [f"\nNOTES · {name}\n{body}"]
    cue = age_cue(path, text) if packet else None
    if cue:
        output.append(cue)
    return output


def _work_notes(node: Path, depth: str, failures: list[str], *, packet: bool) -> list[str]:
    notes, error = resolve_notes(node)
    if error:
        failures.append(error)
        return [f"NOTES RESOLUTION GAP — {error} at {node}"]
    if notes is None:
        return [f"NOTES GAP — no readable mission notes at {node}"]
    path, name = notes
    return _notes_text(path, name, depth, failures, packet=packet)


def _work_progress(node: Path, depth: str) -> list[str]:
    path = node / "PROGRESS.md"
    text = read(path)
    if text is None:
        return []
    body = text.strip() if depth == "full" else by_section(text, NOTES_STATE_HEADINGS, path)
    output = [f"\nPROGRESS · PROGRESS.md\n{body}"]
    cue = age_cue(path, text)
    if cue:
        output.append(cue)
    return output


def render_work(
    start: Path,
    root: Path,
    depth: str,
    failures: list[str],
    *,
    options: _WorkRenderOptions = _DEFAULT_WORK_OPTIONS,
) -> str:
    """Render the work chain.

    Returns:
        The chain text with notes and progress evidence.

    """
    output = ["## WORK TRACE", f"root: {root}", f"start: {start}"]
    if options.fallback:
        output.append(f"FALLBACK — {options.fallback}")
    nodes, error = ascent(start, root)
    if error:
        failures.append(error)
        return "\n".join([*output, f"TRACE GAP — {error}"])
    if nodes is None:
        return "\n".join([*output, "TRACE GAP — no resolved path"])
    for node in nodes:
        output.append(_work_spec(node, root, depth))
        output.extend(_work_notes(node, depth, failures, packet=options.packet))
        if options.packet:
            output.extend(_work_progress(node, depth))
    return "\n".join(output)


def candidate_line(candidate: Candidate) -> str:
    """Render a queue candidate.

    Returns:
        The candidate summary and any unresolved reason.

    """
    name = candidate.get("mission") or "?"
    if candidate.get("slice"):
        name += f" / {candidate.get('slice')}"
    intent_text = candidate.get("intent") or "no readable intent"
    line = f"- {name} — {intent_text} — source: {candidate.get('source') or 'unknown'}"
    if candidate.get("unresolved"):
        line += f" — UNRESOLVED ON THIS HOST: {candidate.get('unresolved')}"
    return line


def render_held_and_next(evidence: WorkEvidence) -> str:
    """Render held and pending queue rows.

    Returns:
        The held and next sections, if any.

    """
    output: list[str] = []
    held = evidence.get("held") or []
    if held:
        output.append("HELD WORK (blocked; this is not next):")
        output.extend(
            f"- {row.get('qitemId') or 'a row'} — {row.get('summary') or 'no summary'} — "
            f"blocked on {row.get('blockedOn') or 'unknown'} — "
            f"continuation: {row.get('continuation') or 'none recorded'}"
            for row in held
        )
    following = evidence.get("next") or []
    if following:
        output.append("POSSIBLE NEXT WORK (pending; no order implied):")
        for row in following:
            missions = ", ".join(row.get("missions") or [])
            output.append(
                f"- {row.get('qitemId') or 'a row'} — {row.get('summary') or 'no summary'}"
                + (f" [mission: {missions}]" if missions else "")
            )
    if "heldTruncated" in evidence or "nextTruncated" in evidence:
        if evidence.get("heldTruncated"):
            output.append(
                "(the held list was cut; `rig queue list --owned --state blocked` has the rest)"
            )
        if evidence.get("nextTruncated"):
            output.append(
                "(the next list was cut; `rig queue list --owned --state pending` has the rest)"
            )
    elif evidence.get("heldAndNextTruncated"):
        output.append("(held and next lists were cut; `rig queue list` has the rest)")
    return "\n".join(output)


def render_candidates(evidence: WorkEvidence, root: Path, depth: str, failures: list[str]) -> str:
    """Render work candidates without inventing a choice.

    A direct resolved tag can be shown; otherwise every candidate stays visible.

    Returns:
        The selected work trace or an explicit request to name the work.

    """
    candidates = evidence.get("candidates") or []
    unknown = evidence.get("unknown") or []
    if (
        len(candidates) == 1
        and not unknown
        and candidates[0].get("kind") == "tag"
        and candidates[0].get("workNodePath")
        and not candidates[0].get("unresolved")
    ):
        only = candidates[0]
        notes = [
            (
                f"WORK FROM QUEUE EVIDENCE — {only.get('source')}. "
                "If this is stale, say what you are actually doing."
            )
        ]
        if not only.get("slice"):
            notes.append("no slice named")
        work_node_path = only.get("workNodePath")
        if work_node_path is None:
            return "## WORK — name it"
        traced = render_work(
            Path(work_node_path), root, depth, failures, options=_WorkRenderOptions(packet=True)
        )
        head, _, rest = traced.partition("\n")
        return "\n".join([head, *notes, rest])

    missions_root = evidence.get("missionsRoot") or str(root / "missions")
    output = ["## WORK — name it"]
    if not candidates and not unknown:
        output.append(
            "No in-progress queue row names your work. If you are working from messages, "
            "name the mission they belong to; if you have no current work, say so."
        )
    elif len(candidates) > 1:
        output.append(
            f"{len(candidates)} candidates are in flight. "
            "Say which mission you are actually working on."
        )
    else:
        output.append(
            "The queue evidence does not settle your work. "
            "Confirm a candidate or name your mission."
        )
    if candidates:
        output.append("Candidates (evidence, not a verdict; none is adopted for you):")
        output.extend(candidate_line(candidate) for candidate in candidates)
    if unknown:
        output.append("In-progress rows the queue cannot place:")
        output.extend(
            f"- {row.get('qitemId') or 'a row'} — "
            f"{row.get('summary') or 'no summary'}: {row.get('reason')}"
            for row in unknown
        )
    if not candidates:
        names = evidence.get("missionsOnHost") or []
        if names:
            listing = ", ".join(names) + (", …" if evidence.get("missionsOnHostTruncated") else "")
            output.append(f"Missions on this host: {listing}")
    output.extend(
        (
            "Then read that mission's current intent as text:",
            (
                f"  python3 {Path(__file__).resolve()} --trees work --packet "
                f"--work-start {missions_root}/<mission>"
            ),
        )
    )
    orientation = render_work(
        root, root, "light", failures, options=_WorkRenderOptions(packet=True)
    )
    _, _, rest = orientation.partition("\n")
    output.append("\n## ORIENTATION — the project-level chain, not your work\n" + rest.lstrip("\n"))
    return "\n".join(output)


def _rows_would_fail(value: object, *, missions: bool = False) -> bool:
    if not value:
        return False
    if not _is_list(value):
        return True
    for item in value:
        row = _object_map(item)
        if row is None:
            return True
        if missions:
            names: object = row.get("missions") or []
            if isinstance(names, str):
                continue
            if _is_dict(names):
                if not all(isinstance(key, str) for key in names):
                    return True
            elif not _string_list(names):
                return True
    return False


def _candidate_rows_would_fail(candidates: list[object], unknown: object) -> bool:
    if len(candidates) == 1 and not unknown:
        row = _object_map(candidates[0])
        if row is None:
            return True
        path = row.get("workNodePath")
        if row.get("kind") == "tag" and path and not row.get("unresolved"):
            return not isinstance(path, str)
    for item in candidates:
        row = _object_map(item)
        if row is None:
            return True
        name = row.get("mission") or "?"
        if row.get("slice") and not isinstance(name, str) and not _is_list(name):
            return True
    return False


def _legacy_evidence_would_fail(data: dict[str, object], *, candidates_used: bool) -> bool:
    if _rows_would_fail(data.get("held")) or _rows_would_fail(data.get("next"), missions=True):
        return True
    if not candidates_used:
        return False
    candidates: object = data.get("candidates") or []
    unknown: object = data.get("unknown") or []
    if _rows_would_fail(unknown) or not _is_list(candidates):
        return True
    if _candidate_rows_would_fail(candidates, unknown):
        return True
    names: object = data.get("missionsOnHost") or []
    return bool(
        not candidates
        and not isinstance(names, str)
        and not _string_list(names)
        and not _is_dict(names)
    )


def _normalise_legacy_rows(value: object, fields: tuple[str, ...]) -> list[dict[str, object]]:
    if not _is_list(value):
        return []
    rows: list[dict[str, object]] = []
    for item in value:
        row = _object_map(item) or {}
        for field in fields:
            entry = row.get(field)
            if entry is not None and not isinstance(entry, str):
                row[field] = str(entry) if entry else None
        if "missions" in row:
            missions: object = row["missions"] or []
            if isinstance(missions, str):
                row["missions"] = list(missions)
            elif _is_dict(missions):
                row["missions"] = [key for key in missions if isinstance(key, str)]
            elif not _string_list(missions):
                row["missions"] = []
        rows.append(row)
    return rows


def _normalise_legacy_evidence(data: dict[str, object]) -> WorkEvidence | None:
    result = dict(data)
    candidate_fields = (
        "mission",
        "slice",
        "intent",
        "source",
        "unresolved",
        "kind",
        "workNodePath",
    )
    row_fields = ("qitemId", "summary", "blockedOn", "continuation", "reason")
    for key in ("candidates", "unknown", "held", "next"):
        if key in data:
            result[key] = _normalise_legacy_rows(
                data[key], candidate_fields if key == "candidates" else row_fields
            )
    for key in (
        "heldTruncated",
        "nextTruncated",
        "heldAndNextTruncated",
        "missionsOnHostTruncated",
    ):
        if key in data:
            result[key] = bool(data[key])
    if "missionsRoot" in data:
        result["missionsRoot"] = str(data["missionsRoot"]) if data["missionsRoot"] else None
    if "missionsOnHost" in data:
        names = data["missionsOnHost"]
        if isinstance(names, str):
            result["missionsOnHost"] = list(names)
        elif _is_dict(names):
            result["missionsOnHost"] = [key for key in names if isinstance(key, str)]
        elif not _string_list(names):
            result["missionsOnHost"] = []
    return result if _work_evidence(result) else None


def read_candidates(
    source: str, *, candidates_used: bool
) -> tuple[WorkEvidence | None, str | None, bool]:
    """Read queue evidence from a file or stdin.

    Returns:
        The validated evidence and any read error.

    Raises:
        ValueError: Evidence contains invalid nested values.

    """
    try:
        raw = sys.stdin.read() if source == "-" else Path(source).read_text(encoding="utf8")
        evidence = json.loads(raw)
    except (OSError, json.JSONDecodeError) as error:
        return None, f"work candidates unreadable: {error}", True
    data = _object_map(evidence)
    if data is None or not _is_list(data.get("candidates", [])):
        return None, "work candidates have an invalid shape", True
    if not _work_evidence(evidence):
        if _legacy_evidence_would_fail(data, candidates_used=candidates_used):
            message = "work candidates have an invalid shape"
            raise ValueError(message)
        normalised = _normalise_legacy_evidence(data)
        if normalised is None:
            return None, "work candidates have an invalid shape", False
        return normalised, None, False
    return evidence, None, False


def canonical_seat(session: str | None) -> tuple[str, str] | None:
    """Parse a canonical seat session name.

    Mirrors the daemon session-name parser and refuses human-class references.

    Returns:
        The member and rig, or None for an uncertain name.

    """
    if (
        not session
        or not SESSION_CHARS.fullmatch(session)
        or HUMAN_CLASS_SESSION.fullmatch(session)
    ):
        return None
    member, at, rig = session.partition("@")
    return (member, rig) if at and member and rig else None


def derive_topology_start(root: Path) -> Path | None:
    """Resolve the current topology node.

    Returns:
        The node path, or None if the seat cannot be resolved.

    """
    explicit = os.environ.get("OPENRIG_REFOCUS_TOPOLOGY_NODE")
    if explicit:
        return Path(explicit)
    # A stale session name (one left over from a seat swap) can name a seat that has no folder;
    # only an existing seat directory is trusted, otherwise `rig whoami` decides.
    seat = canonical_seat(os.environ.get("OPENRIG_SESSION_NAME"))
    if seat:
        member, rig = seat
        candidate = root / "rigs" / rig / "seats" / member
        if candidate.is_dir():
            return candidate
    raw = rig_output("whoami", "--json")
    if not raw:
        return None
    return _identity_topology_start(root, raw)


def _identity_topology_start(root: Path, raw: str) -> Path | None:
    try:
        payload = _object_map(json.loads(raw))
    except json.JSONDecodeError:
        return None
    if payload is None:
        message = "whoami response must be an object"
        raise ValueError(message)
    identity = _object_map(payload.get("identity", {}))
    if identity is None:
        message = "whoami identity must be an object"
        raise ValueError(message)
    identity_rig = identity.get("rigName")
    identity_session = identity.get("sessionName")
    if not identity_rig or not identity_session:
        return None
    member_name = str(identity_session).split("@", 1)[0]
    return root / "rigs" / str(identity_rig) / "seats" / member_name


def derive_work_start(root: Path) -> Path | None:
    """Find the nearest current work node.

    Returns:
        The node path, or None when no work node is found.

    """
    explicit = os.environ.get("OPENRIG_REFOCUS_WORK_NODE")
    if explicit:
        return Path(explicit)
    current = Path.cwd().resolve()
    if not under_root(current, root):
        return None
    while under_root(current, root):
        if (current / "SPEC.md").is_file() or (current / "README.md").is_file():
            return current
        if current == root:
            break
        current = current.parent
    return None


def _argument_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--trees",
        choices=("topology", "work", "both"),
        default=os.environ.get("OPENRIG_REFOCUS_TREES", "both"),
    )
    parser.add_argument(
        "--depth",
        choices=("light", "full"),
        default=os.environ.get("OPENRIG_REFOCUS_DEPTH", "light"),
    )
    parser.add_argument("--topology-start")
    parser.add_argument("--work-start")
    parser.add_argument("--work-basis", help="the daemon's reason no current work node was named")
    parser.add_argument("--work-unknown", help="why the current work node could not be read")
    parser.add_argument(
        "--check",
        action="store_true",
        help="exit nonzero on trace or notes resolution failure; rendered text is unchanged",
    )
    parser.add_argument(
        "--packet",
        action="store_true",
        help="carry duties and notes as text by section, with old-notes cues",
    )
    parser.add_argument(
        "--work-candidates",
        help=(
            "labelled work evidence as JSON (a path, or - for stdin), "
            "from `rig queue whoami --work-candidates`"
        ),
    )
    return parser


def _gap(text: str, failures: list[str]) -> str:
    failures.append(text)
    return text


def _topology_section(args: argparse.Namespace, failures: list[str]) -> str:
    root = configured_root("topology.root", "OPENRIG_TOPOLOGY_ROOT")
    if root is None:
        return _gap("## TOPOLOGY TRACE\nTRACE GAP — topology.root is unresolved", failures)
    start = Path(args.topology_start) if args.topology_start else derive_topology_start(root)
    if start:
        return render_topology(start, root, args.depth, failures, packet=args.packet)
    return _gap(
        "## TOPOLOGY TRACE\nTRACE GAP — current topology node is unresolved; "
        "pass --topology-start with a literal absolute path "
        "(or configure OPENRIG_REFOCUS_TOPOLOGY_NODE separately)",
        failures,
    )


def _selected_work(
    args: argparse.Namespace, root: Path, evidence: WorkEvidence | None, failures: list[str]
) -> str | None:
    explicit = args.work_start or os.environ.get("OPENRIG_REFOCUS_WORK_NODE")
    options = _WorkRenderOptions(packet=args.packet)
    if explicit:
        return render_work(Path(explicit), root, args.depth, failures, options=options)
    if evidence is not None:
        return render_candidates(evidence, root, args.depth, failures)
    if args.work_candidates:
        return None  # The unreadable-evidence gap is the answer; never fall back.
    return _fallback_work(args, root, failures)


def _fallback_work(args: argparse.Namespace, root: Path, failures: list[str]) -> str:
    options = _WorkRenderOptions(packet=args.packet)
    if args.work_basis == NO_CURRENT_BATON_BASIS:
        fallback = (
            f"no current typed baton ({args.work_basis}). Showing the project-level "
            "chain from the work root: a broad orientation, not evidence of a current mission"
        )
        return render_work(
            root,
            root,
            args.depth,
            failures,
            options=_WorkRenderOptions(packet=args.packet, fallback=fallback),
        )
    if args.work_basis:
        return _gap(
            f"## WORK TRACE\nTRACE GAP — no single current work node: {args.work_basis}", failures
        )
    if args.work_unknown:
        return _gap(
            f"## WORK TRACE\nTRACE GAP — current work node UNKNOWN: {args.work_unknown}", failures
        )
    start = derive_work_start(root)
    if start:
        return render_work(start, root, args.depth, failures, options=options)
    return _gap(
        "## WORK TRACE\nTRACE GAP — current work node is unresolved; pass --work-start "
        "with a literal absolute path (or configure OPENRIG_REFOCUS_WORK_NODE separately)",
        failures,
    )


def _work_sections(args: argparse.Namespace, failures: list[str]) -> list[str]:
    root = configured_root("workspace.root", "OPENRIG_WORKSPACE_ROOT")
    if root is None:
        return [_gap("## WORK TRACE\nTRACE GAP — workspace.root is unresolved", failures)]
    sections: list[str] = []
    evidence: WorkEvidence | None = None
    if args.work_candidates:
        explicit = args.work_start or os.environ.get("OPENRIG_REFOCUS_WORK_NODE")
        evidence, error, counts_as_gap = read_candidates(
            args.work_candidates, candidates_used=not bool(explicit)
        )
        if error:
            text = f"## WORK TRACE\nTRACE GAP — {error}"
            sections.append(_gap(text, failures) if counts_as_gap else text)
    work = _selected_work(args, root, evidence, failures)
    if work is not None:
        sections.append(work)
    held_and_next = render_held_and_next(evidence) if evidence else ""
    if held_and_next:
        sections.append(held_and_next)
    return sections


def main() -> int:
    """Render the requested trace from command-line options.

    Returns:
        Zero, or one when checking reports a gap.

    """
    args = _argument_parser().parse_args()
    sections: list[str] = []
    failures: list[str] = []
    if args.trees in {"topology", "both"}:
        sections.append(_topology_section(args, failures))
    if args.trees in {"work", "both"}:
        sections.extend(_work_sections(args, failures))
    sys.stdout.write("\n\n".join(sections) + "\n")
    return 1 if args.check and failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
