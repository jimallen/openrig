#!/usr/bin/env python3
"""compose.py — leaf-to-root chain composition and subtree renders.

SUPERSEDED FOR REFOCUS: the public core reorientation trace lives at
../../refocusing/scripts/trace-to-root.py. This general composer remains the
compatibility surface for down/progress and historical up invocations.

  up   <start-dir> --name FILE [--name FILE ...] [--root DIR]
       Walk from start-dir up to root (default: filesystem stops at a dir
       containing .compose-root, or at --root). Emit the chain ROOT-FIRST
       (defaults, then overrides) with provenance headers, and a MISSING-LINK
       report for altitudes without the file — the scream is output, not error.

  down <root-dir> --name FILE [--name FILE ...] [--exclude GLOB ...]
       Gather every instance of the named files under root-dir.

  progress <root-dir> --name FILE [--name FILE ...] [--exclude GLOB ...]
       THE DERIVED PROGRESS VIEW (the PROGRESS.md prototype done right):
       count markdown checkboxes in the named files (the mark level), roll
       counts UP the tree, and print a walk-map-shaped tree with done/total
       per level. Never stored in any file — the render is the only home.
       Gather every instance of the named files under root-dir (the subtree
       render; run at the topology root = THE TRUNK RENDER). Sorted by path.

Composed output is GENERATED, NEVER EDITED (fragments are the source of truth).
Seals/locks bind to a render's bytes, not to fragments. Stdlib only.
"""

from __future__ import annotations

import argparse
import collections
import datetime as dt
import fnmatch
import os
import pathlib
import re
import shutil
import subprocess
import sys
from typing import TYPE_CHECKING, NamedTuple

if TYPE_CHECKING:
    from collections.abc import Callable

    from typing_extensions import TypeAlias, TypeGuard

_yaml_loader: Callable[[str], object] | None
try:
    from yaml import safe_load as _load_yaml
except ImportError:
    _yaml_loader = None
else:
    _yaml_loader = _load_yaml

# A SHELF holds instances of an altitude; it is not a position and carries no chain file.
# Both trees have them: missions/ slices/ (work) and rigs/ pods/ seats/ (topology). Without
# this list the trace reports every shelf as a gap and the audit tells you to scaffold one —
# which is litter that inflates the map to a clean-looking 5/5 while adding nothing. Extend
# with --shelf for a tree that names them differently.
SHELF_NAMES = {"missions", "slices", "seats", "pods", "rigs"}

_TPL_DIR = pathlib.Path(__file__).absolute().parent / ".." / "templates"


def _timestamp() -> str:
    return (
        dt.datetime.now(tz=dt.timezone.utc)
        .astimezone()
        .replace(tzinfo=None)
        .isoformat(timespec="minutes")
    )


def _absolute(path: str) -> str:
    return os.path.normpath(str(pathlib.Path(path).absolute()))


def _template_bytes(name: str) -> bytes | None:
    try:
        return (_TPL_DIR / name).read_bytes()
    except OSError:
        return None


def read_state(path: str) -> tuple[str, str]:
    """Detect state by template bytes first and declared status second.

    Detection never relies on memory:
    1. byte-identical to the shipped template  -> 'unseeded' (nobody had to remember anything)
    2. `status: UNSEEDED` marker on content that DIFFERS from the template -> 'conflicted':
       render the content AND scream — real work is never hidden behind a stale field,
       and the disagreement is its own reported state (third-state law).
    3. otherwise -> 'seeded'. Every residual failure mode shows too much plus a scream,
       never hides work and never silently trusts a field.

    Returns:
        The file state and its content or scaffold owner.

    """
    raw = pathlib.Path(path).read_bytes()
    tpl = _template_bytes(pathlib.Path(path).name)
    body = raw.decode("utf-8", errors="replace")
    head = "\n".join(body.splitlines()[:15])
    marked = re.search(r"^status:\s*UNSEEDED", head, re.MULTILINE)
    if tpl is not None and raw == tpl:
        m = re.search(r"^owners?:\s*(.+)$", head, re.MULTILINE)
        return "unseeded", (m.group(1).strip() if m else "owner unknown — untouched scaffold")
    if marked:
        return "conflicted", body
    return "seeded", body


def hdr(title: str) -> str:
    """Build a provenance heading.

    Returns:
        The resulting value.

    """
    return f"\n\n<!-- ═══ {title} ═══ -->\n\n## ⟦{title}⟧\n"


def _is_mapping(value: object) -> TypeGuard[dict[object, object]]:
    return isinstance(value, dict)


def _is_list(value: object) -> TypeGuard[list[object]]:
    return isinstance(value, list)


class FrontmatterLoadError(Exception):
    """Preserve the parser exception name at the frontmatter boundary."""


def _load_frontmatter(loader: Callable[[str], object], text: str) -> object:
    try:
        return loader(text)
    except Exception as error:
        raise FrontmatterLoadError(error.__class__.__name__) from error


def frontmatter(payload: str) -> tuple[object | None, str | None]:
    """Parse frontmatter, returning either its fields or an explanation of the gap.

    Returns:
        The frontmatter mapping and an optional diagnostic.

    """
    if not payload:
        return None, "no content"
    match = re.match(r"^---\n(.*?)\n---\n", payload, re.DOTALL)
    if not match:
        return None, "no frontmatter"
    if _yaml_loader is None:
        return None, "frontmatter did not parse (ModuleNotFoundError)"
    try:
        parsed: object = _load_frontmatter(_yaml_loader, match.group(1))
        if not parsed:
            parsed = {}
    except FrontmatterLoadError as error:
        return None, f"frontmatter did not parse ({error})"
    if not _is_mapping(parsed):
        return parsed, None
    return {key: value for key, value in parsed.items() if isinstance(key, str)}, None


def _frontmatter_mapping(value: object) -> dict[str, object]:
    if _is_mapping(value):
        return {key: item for key, item in value.items() if isinstance(key, str)}
    message = "frontmatter must be a mapping"
    raise AttributeError(message)


def field_of(payload: str, field: str) -> tuple[str | None, str | None]:
    """Extract one frontmatter field.

    A chain walked by FIELD composes intent without dragging bodies: three sentences
    unfurl, not three documents. A level whose file exists but lacks the field is a
    real gap and is reported as such — never silently skipped.

    Returns:
        The extracted value and an optional diagnostic.

    Raises:
        TypeError: A non-mapping frontmatter value cannot provide the requested field.

    """
    fm, note = frontmatter(payload)
    if fm is None:
        return None, note
    if not _is_mapping(fm):
        if (isinstance(fm, str) or _is_list(fm)) and field not in fm:
            return None, f"no `{field}:` field"
        message = "frontmatter must be a mapping"
        raise TypeError(message)
    if field not in fm:
        return None, f"no `{field}:` field"
    v = fm[field]
    return (" ".join(str(v).split()) if v is not None else None), None


def _cut_at_boundary(s: str, n: int) -> str:
    """Cut to at most n characters without splitting a token.

    Prefer paragraph, line, then word boundaries. Drop a single unbroken token
    that exceeds the budget; a partial path or identifier looks valid but is not.

    Returns:
        The safely truncated text.

    """
    if len(s) <= n:
        return s
    head = s[:n]
    if s[n : n + 1].isspace():  # n already sits on a boundary
        return head.rstrip()
    for sep, floor in (("\n\n", n // 2), ("\n", n // 2), (" ", 0)):
        i = head.rfind(sep)
        if i > floor:
            return head[:i].rstrip()
    return ""  # one unbroken token — drop it, never cut into it


def _short(s: object, n: int = 52) -> str:
    text = " ".join(str(s).split())
    if len(text) <= n:
        return text
    return _cut_at_boundary(text, n - 1).rstrip(" ,;:.-—") + "…"


_ARTIFACT_KEYS = ("outputs", "output", "artifacts", "artifact")


def dep_artifacts(
    dep_dir: str, names: list[str], dep_fm: dict[str, object] | None
) -> tuple[list[str], str]:
    """Find the dependency output files, not merely its completion state.

    Frontmatter first if the node declares it (`outputs:`/`output:`/`artifacts:`/`artifact:`),
    because a declaration outranks a guess. Otherwise the directory itself: everything beside
    the node file, which for a built slice IS its output (MAP.md, PROOF.md, the script). No
    prose parsing — a `## Output` section is written for humans and reading it would make the
    trace confidently wrong exactly where it is trying to stop being that.

    Returns:
        The artifact names and their source.

    """
    for k in _ARTIFACT_KEYS:
        v = (dep_fm or {}).get(k)
        if v:
            return [" ".join(str(x).split()) for x in (v if _is_list(v) else [v])], "declared"
    try:
        entries = sorted(entry.name for entry in pathlib.Path(dep_dir).iterdir())
    except OSError:
        return [], "unreadable"
    out = [
        e + ("/" if pathlib.Path(str(pathlib.Path(dep_dir) / e)).is_dir() else "")
        for e in entries
        if not e.startswith(".") and e not in set(names)
    ]
    return out, "on disk"


_ARTIFACT_LIMIT = 8


def _dependency_lines(deps: object, lvl: str, names: list[str]) -> list[str]:
    shelf = str(pathlib.Path(lvl).parent)
    lines = ["depends:"]
    for raw_dep in deps if _is_list(deps) else [deps]:
        dep = " ".join(str(raw_dep).split())
        dep_dir = str(pathlib.Path(shelf) / dep)
        if not pathlib.Path(dep_dir).is_dir():
            lines.append(
                f"    {dep} — ⚠ UNRESOLVED: no directory `{dep}` under {shelf}"
                f" (nothing to point you at — check the id)"
            )
            continue
        state, dfm = None, None
        for n in names:
            cand = str(pathlib.Path(dep_dir) / n)
            if pathlib.Path(cand).is_file():
                st, body = read_state(cand)
                raw_fm = frontmatter(body)[0] if st != "unseeded" else None
                dfm = _frontmatter_mapping(raw_fm) if raw_fm else None
                state = _short((dfm or {}).get("status") or st)
                break
        lines.extend(
            (
                f"    {dep} ({state})"
                if state
                else f"    {dep} (⚠ no {'/'.join(names)} — state unknown)",
                f"      path: {_absolute(dep_dir)}",
            )
        )
        arts, how = dep_artifacts(dep_dir, names, dfm)
        if arts:
            shown = arts[:_ARTIFACT_LIMIT]
            more = f" (+{len(arts) - _ARTIFACT_LIMIT} more)" if len(arts) > _ARTIFACT_LIMIT else ""
            lines.append(f"      artifacts ({how}): " + " · ".join(shown) + more)
        else:
            lines.append(
                "      artifacts: ⚠ none found — the dependency has produced no output file yet"
            )
    return lines


def blocking_state(payload: str, lvl: str, names: list[str]) -> str | None:
    """Return leaf status and dependency facts beside its intent, or None.

    Intent alone does not say whether work may start or where dependency outputs
    live. Resolve dependencies on disk and report state, absolute path, and
    artifacts; leave ancestors to carry purpose.

    Returns:
        The dependency summary, if one is available.

    """
    fm, _ = frontmatter(payload)
    if not fm:
        return None
    fm = _frontmatter_mapping(fm)
    parts: list[str] = []
    if fm.get("status") is not None:
        parts.append(f"status: {_short(fm['status'], 88)}")
    deps = fm.get("depends")
    if deps:
        lines = _dependency_lines(deps, lvl, names)
        parts.append("\n".join(lines))  # lines 2+ carry their own indent; the caller indents line 1
    return "\n  ".join(parts) or None


def operates_on(payload: str) -> list[str] | None:
    """Return the roots a work node declares it operates on.

    The tree being walked need not be the tree the work changes. This cannot be
    inferred safely, so render `operates_on` verbatim and omit it when unstated.

    Returns:
        The declared roots, if any.

    """
    fm, _ = frontmatter(payload)
    if not fm:
        return None
    fm = _frontmatter_mapping(fm)
    roots = fm.get("operates_on")
    if not roots:
        return None
    return [" ".join(str(r).split()) for r in (roots if _is_list(roots) else [roots])]


# Preserve contract and scope sections ahead of rationale and history when the
# leaf body exceeds its cap. Unknown headings remain middle priority so new shapes
# degrade without being silently privileged or discarded.
_PRI_CONTRACT = re.compile(
    r"(done when|what done looks like|scope fence|outputs?\b|inputs?\b|depends on|"
    r"what must be built|how we will know|acceptance|payload|deliverable)",
    re.IGNORECASE,
)
_PRI_DISCUSSION = re.compile(
    r"^(why\b|the problem|the evidence|the finding|result\b|also\b|related\b|triage\b|"
    r"background\b|history\b|what is already done|new evidence|measured\b|answered\b|"
    r"where this spec was wrong|notes for|the counter-argument|the asset|the mechanism|"
    r"this mission is the acceptance criteria)",
    re.IGNORECASE,
)


def _priority(heading: str | None) -> int:
    """0 = preamble (never dropped) · 1 = contract · 2 = unclassified · 3 = discussion.

    Returns:
        The heading priority.

    """
    if heading is None:
        return 0
    if _PRI_CONTRACT.search(heading):
        return 1
    if _PRI_DISCUSSION.match(heading):
        return 3
    return 2


def _sections(body: str) -> list[tuple[str | None, str]]:
    """Split a node body at LEVEL-2 headings into [(heading|None, chunk), ...].

    Chunk 0 is the preamble — the `# Title` and its lede — and carries heading None. `###`
    stays inside its parent section: in these specs it is a sub-step of the section above it,
    and splitting there would let half a section survive its own heading.

    Returns:
        The preamble and headed sections.

    """
    starts = [m.start() for m in re.finditer(r"^## +.*$", body, re.MULTILINE)]
    if not starts:
        return [(None, body)]
    out: list[tuple[str | None, str]] = [(None, body[: starts[0]])]
    for i, s in enumerate(starts):
        chunk = body[s : starts[i + 1] if i + 1 < len(starts) else len(body)]
        out.append((chunk.splitlines()[0].lstrip("# ").strip(), chunk))
    return out


def leaf_body(payload: str, cap: int) -> str | None:
    """Render the leaf body, truncating by semantic priority rather than position.

    Ancestors can compose by stable intent fields, but the leaf carries the nouns,
    boundaries, outputs, and completion conditions. When over budget, retain
    contract and scope sections before explanatory history.

    Returns:
        The body or its prioritized truncated form.

    """
    if not payload:
        return None
    m = re.match(r"^---\n.*?\n---\n", payload, re.DOTALL)
    body = (payload[m.end() :] if m else payload).strip()
    if not body:
        return None
    if len(body) <= cap:
        return body
    secs = _sections(body)
    if len(secs) == 1:  # headingless prose — nothing to prioritise
        kept = _cut_at_boundary(body, cap)
        return (
            kept + "\n\n[… " + str(len(body) - len(kept)) + " more chars, no further "
            "headings — prose tail]" + "\n(read the node file for these)"
        )
    # Drop the lowest-priority, largest sections first to preserve more short,
    # decisive sections. The title and lede preamble are never candidates.
    keep, size = set(range(len(secs))), len(body)
    for i in sorted(range(1, len(secs)), key=lambda i: (-_priority(secs[i][0]), -len(secs[i][1]))):
        if size <= cap:
            break
        keep.discard(i)
        size -= len(secs[i][1])
    kept = "".join(secs[i][1] for i in sorted(keep)).rstrip()
    if len(kept) > cap:  # preamble alone overflows; cut it safely, never mid-token
        kept = _cut_at_boundary(kept, cap)
    dropped = [secs[i][0] or "" for i in range(1, len(secs)) if i not in keep]
    # Name omitted headings so truncation is visible to the reader.
    tail = (
        "\n\nOMITTED FROM THIS RENDER — "
        + str(len(body) - len(kept))
        + " chars, sections: "
        + " · ".join(dropped)
        if dropped
        else "\n\n[… "
        + str(len(body) - len(kept))
        + " more chars, no further headings — prose tail]"
    )
    return kept + tail + "\n(read the node file for these)"


def resolve_roots() -> dict[str, str | None]:
    """Resolve work and topology roots from configuration or explicit environment.

    A library copy may derive topology from its own real path; a projected plugin
    copy must be configured rather than guessing. Resolution follows environment,
    configuration, then derived location.

    Returns:
        The configured work and topology roots.

    """
    out: dict[str, str | None] = {}
    out["work_root"] = os.environ.get("OPENRIG_WORKSPACE_ROOT") or rig_config("workspace.root")

    t = os.environ.get("OPENRIG_TOPOLOGY_ROOT") or rig_config("topology.root")
    if not t:
        # Resolve symlinks before walking upward; otherwise a projection ascends
        # its own tree rather than the shared-docs source.
        here = os.path.realpath(__file__)
        for _ in range(6):  # scripts/ skill/ skills/ skill-canon/ -> shared-docs/
            here = str(pathlib.Path(here).parent)
            cand = str(pathlib.Path(here) / "rigs")
            if pathlib.Path(cand).is_dir():
                t = cand
                break
    out["topology_root"] = t
    return out


def rig_config(key: str) -> str | None:
    """Read an allowed rig configuration value.

    Returns:
        The resulting value.

    """
    if key not in {"workspace.root", "workspace.slices_root", "topology.root"}:
        return None
    executable = shutil.which("rig")
    if not executable:
        return None
    try:
        p = subprocess.run(
            [str(pathlib.Path(executable).resolve()), "config", "get", key],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    v = (p.stdout or "").strip()
    return v if p.returncode == 0 and v else None


class _UpOptions(NamedTuple):
    field: str | None
    prefer: bool
    shelves: list[str]
    leaf_cap: int


_ChainRow: TypeAlias = "tuple[str, str, str, str | None, str | None, str | None]"
_GLYPH = {
    "seeded": "✓ seeded",
    "unseeded": "⟂ UNSEEDED",
    "conflicted": "⚠ stale marker",
    "absent": "✗ absent",
    "shelf": "· shelf",
}


def _levels(start: str, root: str | None) -> list[str]:
    levels: list[str] = []
    d = start
    while True:
        levels.append(d)
        if root and pathlib.Path(d).samefile(root):
            break
        if not root and pathlib.Path(str(pathlib.Path(d) / ".compose-root")).exists():
            break
        parent = str(pathlib.Path(d).parent)
        if parent == d:
            break
        d = parent
    levels.reverse()  # root first: defaults, then overrides
    return levels


def _root_warning(start: str) -> str | None:
    cfg = [
        c for c in (rig_config("workspace.slices_root"), resolve_roots().get("topology_root")) if c
    ]
    here = _absolute(start)
    root_warning = None
    if cfg and not any(here == _absolute(c) or here.startswith(_absolute(c) + os.sep) for c in cfg):
        root_warning = (
            "  ⚠ THIS IS NOT A CONFIGURED TREE. Trees on this instance: "
            + " · ".join(cfg)
            + "\n    A walk renders just as cleanly from a stray or"
            " fixture tree — verify before acting on it."
        )
    return root_warning


def _chain(
    levels: list[str], group: list[str], shelf_names: set[str], field: str | None
) -> tuple[list[_ChainRow], dict[str, str]]:
    chain: list[tuple[str, str, str, str | None, str | None, str | None]] = []
    hits: dict[str, str] = {}
    for lvl in levels:
        p = None
        for n in group:
            cand = str(pathlib.Path(lvl) / n)
            if pathlib.Path(cand).is_file():
                p, hits[lvl] = cand, n
                break
        where = os.path.relpath(lvl, levels[0]) or "."
        # A SHELF is a path segment, not an altitude. The chain has three rungs — project,
        # mission, slice — and rendering `missions/` and `slices/` as rungs implies five.
        # Any file living at a shelf is ordinary folder documentation, NOT a chain link:
        # ignore it rather than flagging it. `README.md` does double duty as a legacy node
        # name and as a plain readme, and only the level it sits at can tell them apart.
        is_shelf = pathlib.Path(lvl).name in shelf_names
        if is_shelf:
            state, payload, p = "shelf", None, None
            hits.pop(lvl, None)
        elif p:
            state, payload = read_state(p)
        else:
            state, payload = "absent", None
        # Resolve the field HERE so the map can tell the truth. A map keyed on file
        # presence says ✓ for a level that composes nothing — the exact reading that
        # lets a trace certify the drift it exists to catch.
        fval, fnote = (
            field_of(payload, field)
            if (field and state == "seeded" and payload is not None)
            else (None, None)
        )
        chain.append((lvl, where, state, payload, fval, fnote))
    return chain, hits


def _trace(
    levels: list[str],
    group: list[str],
    chain: list[_ChainRow],
    hits: dict[str, str],
    context: tuple[str | None, str | None],
) -> list[str]:
    field, root_warning = context
    out: list[str] = []
    rungs: list[tuple[str, tuple[str, str, str, str | None, str | None, str | None]]] = []
    pending: list[str] = []
    for idx, row in enumerate(chain):
        if row[2] == "shelf" and idx != len(chain) - 1:
            pending.append(pathlib.Path(row[0]).name or row[0])
            continue
        label = "/".join([*pending, pathlib.Path(row[0]).name or row[0]])
        rungs.append((label, row))
        pending = []
    leads = [
        ("" if i == 0 else "   " * (i - 1) + "└─ ") + rungs[i][0] + "/" for i in range(len(rungs))
    ]
    width = max(len(lead) for lead in leads) + 2
    # Name the walked root and chain so readers do not confuse the tree being
    # shown with the tree the work will change.
    out.append(f"\nTRACE · root {levels[0]} · chain {' → '.join(group)}")
    # Warn on an unconfigured root: an arbitrary lookalike tree can render a
    # clean chain.
    if root_warning:
        out.append(root_warning)
    for i, (_label, (lvl, _where, state, payload, fval, _fnote)) in enumerate(rungs):
        note = f" (owner: {payload})" if state == "unseeded" and payload else ""
        here = "   ← you are here" if i == len(rungs) - 1 else ""
        glyph = f"⟂ no {field}" if (field and state == "seeded" and not fval) else _GLYPH[state]
        # In precedence mode, name WHICH file answered at each level — a mixed tree is
        # readable state, not noise, and hiding it is how a rename looks like corruption.
        via = f" [{hits[lvl]}]" if len(group) > 1 and lvl in hits and state != "shelf" else ""
        out.append(f"  {leads[i]:<{width}}{glyph}{via}{note}{here}")
    return out


def _leaf_details(payload: str, lvl: str, group: list[str], where: str, leaf_cap: int) -> list[str]:
    out: list[str] = []
    blocked = blocking_state(payload, lvl, group)
    if blocked:
        out.append(f"  {blocked}")
    roots = operates_on(payload)
    if roots:
        out.append("  operates on: " + " · ".join(roots))
    body = leaf_body(payload, leaf_cap) if leaf_cap else None
    if body:
        out.extend((f"\n─── {where} · node body ───", body))
    return out


def _content(
    chain: list[_ChainRow], group: list[str], field: str | None, leaf_cap: int
) -> tuple[list[str], list[str], list[str]]:
    name = group[0]
    out: list[str] = []
    missing: list[str] = []
    unseeded: list[str] = []
    found = 0
    for lvl, where, state, payload, fval, fnote in chain:
        if state == "shelf":
            continue  # a path segment, not a position — contributes nothing, flags nothing
        if state == "unseeded":
            out.append(
                f"\n⟂ {name} @ {where} — UNSEEDED (scaffold only, not rendered; seed it: {payload})"
            )
            unseeded.append(f"{name} @ {where} (owner: {payload})")
        elif state == "conflicted" and payload is not None:
            found += 1
            out.extend(
                (
                    hdr(
                        f"{name} @ {where} — ⚠ carries status: UNSEEDED "
                        "but content differs from template"
                    ),
                    payload.rstrip(),
                )
            )
            unseeded.append(
                f"{name} @ {where} — MARKER/CONTENT DISAGREE: "
                "rendered anyway; owner should clear the stale status line"
            )
        elif state == "seeded" and payload is not None:
            found += 1
            if field:
                if fval:
                    out.append(f"\n{where}:  {fval}")
                else:
                    out.append(f"\n{where}:  ⚠ {fnote}")
                    unseeded.append(f"{name} @ {where} — {fnote}")
                if lvl == chain[-1][0]:
                    out.extend(_leaf_details(payload, lvl, group, where, leaf_cap))
            else:
                out.extend((hdr(f"{name} @ {where}"), payload.rstrip()))
        else:
            missing.append(f"{name} @ {where}")
    if not found:
        out.append(f"\n⚠ NO seeded instances of {name} on this walk.")
    return out, missing, unseeded


def _audit(out: list[str], missing: list[str], unseeded: list[str]) -> None:
    if unseeded or missing:
        out.append(
            "\n\n# ⚠ CHAIN AUDIT (the walk screams once, here — "
            "never by breaking, never by template litter)"
        )
        if unseeded:
            out.append(
                "UNSEEDED (file exists, template only — the owner writes the first true version):"
            )
            out += [f"- {m}" for m in unseeded]
        if missing:
            out.append(
                "ABSENT (no file at a POSITION — scaffold it, or report to the level owner "
                "if absence looks wrong):"
            )
            out += [f"- {m}" for m in missing]


def compose_up(
    start: str,
    names: list[str],
    root: str | None,
    options: _UpOptions,
) -> str:
    """Render the configured chain from root to the start directory.

    Returns:
        The complete generated chain and audit.

    """
    field = options.field
    shelf_names = SHELF_NAMES | set(options.shelves)
    start = _absolute(start)
    levels = _levels(start, _absolute(root) if root else None)
    altitude_count = sum(1 for level in levels if pathlib.Path(level).name not in shelf_names)
    out = [
        f"<!-- GENERATED by compose.py up · {_timestamp()} -->",
        f"<!-- start: {start} · altitudes: {altitude_count} ({len(levels)} path segments)"
        f" · chains: {', '.join(names)}" + (f" · FIELD: {field}" if field else "") + " -->",
        "<!-- Composed view — never edit; edit the fragments. -->",
    ]
    missing: list[str] = []
    unseeded: list[str] = []
    warning = _root_warning(start)
    groups = [list(names)] if options.prefer else [[name] for name in names]
    for group in groups:
        out.append(
            f"\n\n# CHAIN: {' → '.join(group)} (root → leaf)"
            + (" · precedence: first match wins per level" if len(group) > 1 else "")
        )
        chain, hits = _chain(levels, group, shelf_names, field)
        out.extend(_trace(levels, group, chain, hits, (field, warning)))
        contents, group_missing, group_unseeded = _content(chain, group, field, options.leaf_cap)
        out.extend(contents)
        missing.extend(group_missing)
        unseeded.extend(group_unseeded)
    _audit(out, missing, unseeded)
    return "\n".join(out)


def compose_down(root: str, names: list[str], excludes: list[str]) -> str:
    """Render all chain files beneath the root.

    Returns:
        The resulting value.

    """
    root = _absolute(root)
    hits: list[str] = []
    for dirpath, dirs, files in os.walk(root):
        dirs[:] = [
            x
            for x in dirs
            if not x.startswith(".")
            and x != "node_modules"
            and not any(fnmatch.fnmatch(str(pathlib.Path(dirpath) / x), g) for g in excludes)
        ]
        hits.extend(str(pathlib.Path(dirpath) / name) for name in names if name in files)
    hits.sort()
    out = [
        f"<!-- GENERATED by compose.py down · {_timestamp()} -->",
        f"<!-- root: {root} · files: {len(hits)} · chains: {', '.join(names)} -->",
        "<!-- Subtree render (trunk render at a tree root). Never edit. -->",
    ]
    unseeded: list[str] = []
    for p in hits:
        state, payload = read_state(p)
        rel = os.path.relpath(p, root)
        if state == "unseeded":
            unseeded.append(f"{rel} (owner: {payload})")
        elif state == "conflicted":
            out.extend((hdr(f"{rel} — ⚠ stale UNSEEDED marker on real content"), payload.rstrip()))
            unseeded.append(
                f"{rel} — MARKER/CONTENT DISAGREE: rendered anyway; clear the stale status line"
            )
        else:
            out.extend((hdr(rel), payload.rstrip()))
    if unseeded:
        out.append("\n\n# ⚠ UNSEEDED under this root (scaffold only — collapsed, not rendered)")
        out += [f"- {u}" for u in unseeded]
    if not hits:
        out.append("\n⚠ no chain files under this root — unfurl first?")
    return "\n".join(out)


def _progress_marks(
    root: str, names: list[str], excludes: list[str]
) -> collections.defaultdict[str, list[int]]:
    direct: collections.defaultdict[str, list[int]] = collections.defaultdict(
        lambda: [0, 0]
    )  # dir -> [done, total] from its own files
    for dirpath, dirs, files in os.walk(root):
        dirs[:] = [
            x
            for x in dirs
            if not x.startswith(".")
            and x != "node_modules"
            and not any(fnmatch.fnmatch(str(pathlib.Path(dirpath) / x), g) for g in excludes)
        ]
        for name in names:
            if name in files:
                txt = (pathlib.Path(dirpath) / name).read_text(encoding="utf-8", errors="replace")
                done = len(re.findall(r"^\s*[-*] \[[xX]\]", txt, re.MULTILINE))
                open_ = len(re.findall(r"^\s*[-*] \[ \]", txt, re.MULTILINE))
                if done + open_:
                    direct[dirpath][0] += done
                    direct[dirpath][1] += done + open_
    return direct


def _rollup_progress(
    direct: collections.defaultdict[str, list[int]], root: str
) -> collections.defaultdict[str, list[int]]:
    agg: collections.defaultdict[str, list[int]] = collections.defaultdict(
        lambda: [0, 0]
    )  # dir -> rolled-up [done, total]
    for d, (dn, tt) in direct.items():
        cur = d
        while True:
            agg[cur][0] += dn
            agg[cur][1] += tt
            if pathlib.Path(cur).samefile(root):
                break
            cur = str(pathlib.Path(cur).parent)
    return agg


def compose_progress(root: str, names: list[str], excludes: list[str]) -> str:
    """Render checkbox progress beneath the root.

    Returns:
        The resulting value.

    """
    root = _absolute(root)
    direct = _progress_marks(root, names, excludes)
    agg = _rollup_progress(direct, root)
    out = [
        f"<!-- GENERATED by compose.py progress · {_timestamp()} -->",
        "<!-- Derived from the mark level at render time. Never store this in a file. -->",
        (
            f"\nPROGRESS MAP ({', '.join(names)} — checkbox = the one mark level; "
            "everything above derives):"
        ),
    ]
    if not agg:
        out.append(
            "  (no checkboxes found in the named files under this root — nothing is marked here)"
        )
        return "\n".join(out)
    keys = sorted(agg, key=lambda d: os.path.relpath(d, root))
    leads: list[str] = []
    for d in keys:
        rel = os.path.relpath(d, root)
        depth = 0 if rel == "." else rel.count(os.sep) + 1
        label = pathlib.Path(root).name if rel == "." else pathlib.Path(d).name
        leads.append(("" if depth == 0 else "   " * (depth - 1) + "└─ ") + label)
    width = max(len(lead) for lead in leads) + 2
    for i, d in enumerate(keys):
        dn, tt = agg[d]
        pct = 100 * dn // tt if tt else 0
        glyph = "✓" if dn == tt else ("◐" if dn else "○")
        own = " ·" if d in direct else "  "  # · = has marks of its own (vs pure roll-up)
        out.append(f"  {leads[i]:<{width}}{glyph} {dn}/{tt} ({pct}%){own}")
    return "\n".join(out)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("mode", choices=["up", "down", "progress", "roots"])
    ap.add_argument("path", nargs="?")
    ap.add_argument("--name", action="append")
    ap.add_argument("--root", default=None)
    ap.add_argument(
        "--prefer",
        action="store_true",
        help="treat --name as a PRECEDENCE list (first match wins per level) rather "
        "than separate chains — for a tree mid-rename: --name SPEC.md --name README.md --prefer",
    )
    ap.add_argument("--exclude", action="append", default=[])
    ap.add_argument(
        "--field",
        default=None,
        help="compose ONE frontmatter field up the chain (e.g. --field intent) "
        "instead of whole bodies",
    )
    ap.add_argument(
        "--leaf-cap",
        type=int,
        default=2400,
        metavar="N",
        help="with --field: also render the LEAF's body, capped at N chars (0 = off). "
        "Ancestors compress; the leaf is where the nouns are.",
    )
    ap.add_argument(
        "--shelf",
        action="append",
        default=[],
        help=f"extra directory name that HOLDS instances rather than being a position, so "
        f"its absence of a chain file is correct (defaults: {', '.join(sorted(SHELF_NAMES))})",
    )
    a = ap.parse_args()
    if a.mode == "roots":
        r = resolve_roots()
        for k in ("work_root", "topology_root"):
            v = r.get(k)
            if v:
                sys.stdout.write(f"{k}={v}\n")
            else:
                key = "workspace.root" if k == "work_root" else "topology.root"
                sys.stderr.write(f"# {k} UNRESOLVED — set it: rig config set {key} <path>\n")
        sys.exit(0 if all(r.values()) else 3)
    if not a.name:
        ap.error("--name is required for up/down/progress")
    if a.mode == "up":
        sys.stdout.write(
            compose_up(
                a.path,
                a.name,
                a.root,
                _UpOptions(a.field, a.prefer, a.shelf, a.leaf_cap),
            )
            + "\n"
        )
    elif a.mode == "down":
        sys.stdout.write(compose_down(a.path, a.name, a.exclude) + "\n")
    else:
        sys.stdout.write(compose_progress(a.path, a.name, a.exclude) + "\n")
