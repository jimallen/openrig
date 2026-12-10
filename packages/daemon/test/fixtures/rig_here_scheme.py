"""Preserve the rig-here placement scheme as a behavioral parity fixture.

Adapted from scripts/rig-here at agents commit 55b7dae046b41010a05a2789f56e2650dc3eafe6.
The names, labels and placement decisions must stay aligned with the source scheme.
"""

from __future__ import annotations

import hashlib
import re
from typing import TypedDict

SEAT_LABEL = "openrig.seat"
SPACE_LABEL = "herdr.space"
TAB_LABEL = "herdr.tab"
LEAD_TAB = "cos"
LEGACY_TABS = ("team",)
COS_PREFIX = "exec-cos@"


class _SeatIdentity(TypedDict):
    canonicalSessionName: str


class Seat(_SeatIdentity, total=False):
    """The fields of a rig ps row used by placement."""

    podNamespace: str


class AppError(RuntimeError):
    """Refuse names that cannot form unambiguous placement labels."""

    def __init__(self, rig: str, tab: str) -> None:
        """Describe the rejected names."""
        super().__init__(f"rig {rig!r} and tab {tab!r} must be non-empty names without '/'")


def hc_name(seat: str) -> str:
    """Return the bounded HC terminal name.

    Returns:
        The digest-based name for the canonical seat.

    """
    return "s-" + hashlib.sha256(seat.encode()).hexdigest()[:24]


def workspace_label(rig: str) -> str:
    """Return the workspace label.

    Returns:
        The rig workspace label.

    """
    return f"rig:{rig}"


def tab_label(rig: str, tab: str) -> str:
    """Return the tab label.

    Returns:
        The rig and tab label.

    """
    return f"rig:{rig}/{tab}"


def placement_labels(rig: str, tab: str) -> dict[str, str]:
    """Return labels for a valid rig and tab.

    Returns:
        The workspace and tab labels.

    Raises:
        AppError: If either name is empty or contains a separator.

    """
    if not rig or "/" in rig or not tab or "/" in tab:
        raise AppError(rig, tab)
    return {SPACE_LABEL: workspace_label(rig), TAB_LABEL: tab_label(rig, tab)}


def seat_pod(seat: Seat | str) -> str:
    """Return the pod naming a seat's tab.

    Returns:
        The pod from the row or canonical name.

    """
    name = seat if isinstance(seat, str) else seat["canonicalSessionName"]
    local = name.split("@", 1)[0]
    pod = None if isinstance(seat, str) else seat.get("podNamespace")
    if isinstance(pod, str) and pod and local.startswith(pod + "-"):
        return pod
    return local.split("-", 1)[0]


def rig_tabs(alive: list[Seat], cos: set[str] | None = None) -> list[tuple[str, list[str]]]:
    """Return the lead's tab followed by pods.

    Returns:
        Tab names and seat names in first-appearance order.

    """
    lead, rest = split_seats(alive, cos)
    pods: dict[str, list[str]] = {}
    for node in rest:
        pods.setdefault(seat_pod(node), []).append(node["canonicalSessionName"])
    return [(LEAD_TAB, [lead["canonicalSessionName"], *pods.pop(LEAD_TAB, [])]), *pods.items()]


def pick_lead(alive: list[Seat], cos: set[str] | None = None) -> Seat:
    """Return the named CoS, a lead-like seat, or the first seat.

    Returns:
        The selected lead seat.

    """
    if cos is None:
        cos = {
            node["canonicalSessionName"]
            for node in alive
            if node["canonicalSessionName"].startswith(COS_PREFIX)
        }
    return (
        next((node for node in alive if node["canonicalSessionName"] in cos), None)
        or next(
            (
                node
                for node in alive
                if re.search(r"(^|[.-])(exec|cos|lead|orch)[.-]", node["canonicalSessionName"])
            ),
            None,
        )
        or alive[0]
    )


def split_seats(alive: list[Seat], cos: set[str] | None = None) -> tuple[Seat, list[Seat]]:
    """Return the lead and other seats without changing their order.

    Returns:
        The selected lead and the remaining seats.

    """
    lead = pick_lead(alive, cos)
    return lead, [node for node in alive if node is not lead]
