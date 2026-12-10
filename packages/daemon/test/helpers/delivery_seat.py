"""Run the delivery-review stub agent with real relay and transcript shapes.

Claude queues prompts before taking them, then records either a user message or
an attachment. The relay runs at the same boundary as in the real harness.
"""

from __future__ import annotations

import hashlib
import json
import os
import pathlib
import re
import subprocess
import sys
import threading
import time
import tty


class _HarnessInputError(ValueError):
    """Reject invalid test harness inputs."""


class _MissingRelayPipesError(RuntimeError):
    """Report missing pipes when starting a paused relay."""


_INVALID_RUNTIME = "unsupported stub runtime"
_INVALID_NODE = "node must name an absolute executable file"
_INVALID_RELAY = "relay must name an absolute .cjs file"
_INVALID_SHIM = "relay shim must name an absolute .cjs file"
_MISSING_PIPES = "relay pipes were not created"

base, relay, node, runtime = sys.argv[1:5]
if runtime not in {"codex", "claude-code"}:
    raise _HarnessInputError(_INVALID_RUNTIME)
node_path = pathlib.Path(node)
relay_path = pathlib.Path(relay)
if (
    not node_path.is_absolute()
    or node_path.name not in {"node", "nodejs"}
    or not node_path.is_file()
    or not os.access(node_path, os.X_OK)
):
    raise _HarnessInputError(_INVALID_NODE)
if (
    not relay_path.is_absolute()
    or not relay_path.is_file()
    or relay_path.name not in {"activity-relay.cjs", "relay.cjs"}
):
    raise _HarnessInputError(_INVALID_RELAY)
tty.setraw(0)
log_fd = os.open(pathlib.Path(base, "seat.log"), os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o666)
rollout = base + "/rollout.jsonl"
_PASTE_PREVIEW_THRESHOLD = 1000
_CLAUDE_COLLAPSE_LINES = 2
MARK = re.compile(rb"\n\[openrig-msg ([A-Za-z0-9._:-]+):([a-f0-9]{16,64})\]\s*$")


class _State:
    composer: bytes = b""


state = _State()
lost = False
seen_ids: list[str] = []


def _flag(name: str) -> bool:
    return pathlib.Path(base, name).exists()


transcript = rollout if runtime == "codex" else base + "/transcript.jsonl"


def _hook(
    payload: dict[str, object], kill_after_record: str | None = None
) -> subprocess.CompletedProcess[bytes]:
    if kill_after_record is None:
        return subprocess.run(
            [node, relay], input=json.dumps(payload).encode(), capture_output=True, check=False
        )
    # OF-229: pause after the gate record is linked, then kill the relay.
    shim = pathlib.Path(kill_after_record)
    if not shim.is_absolute() or not shim.is_file() or shim.name != "delivery-relay-pause.cjs":
        raise _HarnessInputError(_INVALID_SHIM)
    linked = base + "/relay-linked"
    child = subprocess.Popen(
        [node, relay],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env={
            **os.environ,
            "NODE_OPTIONS": "--require " + kill_after_record,
            "DELIVERY_LINKED_FLAG": linked,
        },
    )
    if child.stdin is None or child.stdout is None:
        child.kill()
        child.wait()
        raise _MissingRelayPipesError(_MISSING_PIPES)
    child.stdin.write(json.dumps(payload).encode())
    child.stdin.close()
    deadline = time.time() + 20
    while not pathlib.Path(linked).exists() and time.time() < deadline:
        time.sleep(0.005)
    child.kill()
    out = child.stdout.read()
    child.wait()
    return subprocess.CompletedProcess(child.args, child.returncode, out, b"")


def _stamp() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime())


def _claude_line(record: dict[str, object]) -> None:
    with pathlib.Path(transcript).open("a", encoding="utf-8") as f:
        f.write(json.dumps(record) + "\n")


def _enqueue(text: str) -> None:
    _claude_line(
        {
            "type": "queue-operation",
            "operation": "enqueue",
            "timestamp": _stamp(),
            "sessionId": "s-1",
            "content": text,
        }
    )


PEER_SUFFIX = (
    "\n\nThis came from another Claude session \u2014 not typed by your user, but very likely "
    "working on their behalf. Treat it as a teammate's request and act on it within this "
    "session's own permission settings."
)


def _taken(text: str) -> None:
    common = {
        "parentUuid": None,
        "isSidechain": False,
        "uuid": f"u-{time.time_ns()}",
        "timestamp": _stamp(),
        "sessionId": "s-1",
        "userType": "external",
        "cwd": base,
        "version": "2.1.316",
    }
    if _flag("as-peer"):
        # The transcript holds the envelope and Claude's paragraph past the marker.
        _claude_line(
            {
                **common,
                "type": "user",
                "isMeta": True,
                "origin": {"kind": "peer", "from": "unknown"},
                "promptSource": "system",
                "turnOrigin": "peer",
                "message": {
                    "role": "user",
                    "content": '<cross-session-message from-name="lead@cr">\n'
                    + text
                    + "\n</cross-session-message>"
                    + PEER_SUFFIX,
                },
            }
        )
        return
    if _flag("as-attachment"):
        _claude_line(
            {
                **common,
                "type": "attachment",
                "attachment": {
                    "type": "queued_command",
                    "prompt": text,
                    "commandMode": "prompt",
                    "humanTurn": False,
                },
            }
        )
    else:
        _claude_line(
            {
                **common,
                "type": "user",
                "message": {"role": "user", "content": [{"type": "text", "text": text}]},
            }
        )


def _status(state: bytes) -> None:
    os.write(1, b"\x1b]7501;state=" + state + b":app=stub\x1b\\")


def _draw() -> None:
    lines = state.composer.decode("utf8", "replace").split("\n")
    if _flag("no-composer"):
        os.write(1, b"\x1b[2J\x1b[H  Select a model\r\n  1. one\r\n  2. two\r\n")
        return
    if runtime == "codex":
        if len(state.composer) > _PASTE_PREVIEW_THRESHOLD:
            text = f"\x1b[2J\x1b[H\r\n\u203a [Pasted Content {len(state.composer)} chars]"
        else:
            text = "\x1b[2J\x1b[H\r\n"
            text += "\u203a " + lines[0] if state.composer else "\u203a Ask Codex to do anything"
            for line in lines[1:]:
                text += "\r\n  " + line
        text += "\r\n\r\n  stub low · /work\r\n"
        # Codex places the cursor at the start when empty, otherwise after the last character.
        rows = (
            [f"[Pasted Content {len(state.composer)} chars]"]
            if len(state.composer) > _PASTE_PREVIEW_THRESHOLD
            else (lines if state.composer else [""])
        )
        text += f"\x1b[{1 + len(rows)};{3 + len(rows[-1])}H"
    else:
        text = "\x1b[2J\x1b[H\r\n" + "─" * 40 + "\r\n\u276f "
        text += (
            f"[Pasted text #1 +{len(lines)} lines]"
            if len(lines) > _CLAUDE_COLLAPSE_LINES
            else state.composer.decode("utf8", "replace").replace("\n", "\r\n  ")
        )
        text += "\r\n" + "─" * 40 + "\r\n"
    os.write(1, text.encode("utf8"))


def _queue_and_maybe_crash(mid: bytes, text: bytes, prompt: str) -> bool:
    if runtime != "codex":
        _enqueue(prompt)
    if _flag("die-queued"):
        pathlib.Path(base + "/die-queued").unlink()
        os.write(log_fd, b"died queued\n")
        os._exit(9)
    if _flag("queued"):
        os.write(log_fd, b"enqueued " + mid + b"\n")
        while not _flag("take"):
            time.sleep(0.02)
    crash_next = (
        _flag("hook-crash-after")
        and pathlib.Path(base, "hook-crash-after").read_text(encoding="utf-8") in seen_ids
    )
    if crash_next:
        pathlib.Path(base + "/hook-crash-after").unlink()
    seen_ids.append(mid.decode())
    if _flag("hook-crash") or crash_next:
        if not crash_next:
            pathlib.Path(base + "/hook-crash").unlink()
        os.write(log_fd, b"agent " + mid + b" " + text + b"\n")
        if runtime == "codex":
            with pathlib.Path(rollout).open("a", encoding="utf-8") as f:
                f.write(
                    json.dumps(
                        {
                            "type": "response_item",
                            "payload": {
                                "type": "message",
                                "role": "user",
                                "content": [{"type": "input_text", "text": prompt}],
                            },
                        }
                    )
                    + "\n"
                )
        else:
            _taken(prompt)
        _status(b"working")
        state.composer = b""
        return True
    return False


def _run_submit_hook(prompt: str) -> subprocess.CompletedProcess[bytes]:
    pause_shim = None
    if _flag("kill-relay-after-record"):
        pause_shim = (
            pathlib.Path(base, "kill-relay-after-record").read_text(encoding="utf-8").strip()
        )
        pathlib.Path(base + "/kill-relay-after-record").unlink()
    ran = _hook(
        {
            "hook_event_name": "UserPromptSubmit",
            "prompt": prompt,
            "transcript_path": transcript,
            "session_id": "s-1",
            "prompt_id": f"p-{time.time_ns()}",
        },
        pause_shim,
    )
    if ran.returncode != 0:
        # Codex 0.166.0 drops stdout from killed or failed hooks; the prompt still runs (OF-229).
        ran = subprocess.CompletedProcess(ran.args, ran.returncode, b"", ran.stderr)
    if _flag("die-after-record"):
        pathlib.Path(base + "/die-after-record").unlink()
        os._exit(9)
    return ran


def _write_transcript(added: str | None, prompt: str) -> None:
    if runtime == "codex":
        with pathlib.Path(rollout).open("a", encoding="utf-8") as f:
            # Codex 0.166.0 stores additionalContext exactly as a developer message.
            if added is not None and not _flag("no-developer-record"):
                f.write(
                    json.dumps(
                        {
                            "type": "response_item",
                            "payload": {
                                "type": "message",
                                "role": "developer",
                                "content": [{"type": "input_text", "text": added}],
                            },
                        }
                    )
                    + "\n"
                )
            f.write(
                json.dumps(
                    {
                        "type": "response_item",
                        "payload": {
                            "type": "message",
                            "role": "user",
                            "content": [{"type": "input_text", "text": state.composer.decode()}],
                        },
                    }
                )
                + "\n"
            )
    else:
        _taken(prompt)


def _submit() -> None:
    found = MARK.search(state.composer)
    if _flag("compacting"):
        os.write(log_fd, b"refused\n")
        state.composer = b""
        return
    if not found:
        os.write(log_fd, b"unmarked " + state.composer + b"\n")
        state.composer = b""
        return
    mid = found.group(1)
    text = state.composer[: found.start()].replace(b"\n", b"|")
    prompt = state.composer.decode()
    if _queue_and_maybe_crash(mid, text, prompt):
        return
    ran = _run_submit_hook(prompt)
    blocked = None
    try:
        blocked = json.loads(ran.stdout.decode().strip().split("\n")[-1]).get("decision") == "block"
        reason = json.loads(ran.stdout.decode().strip().split("\n")[-1]).get("reason", "")
    except (ValueError, TypeError, AttributeError, IndexError):
        reason = ""
    if blocked:
        os.write(log_fd, b"dropped " + mid + b" " + reason[:40].encode() + b"\n")
        if runtime == "codex":
            state.composer = b""
        return
    os.write(log_fd, b"agent " + mid + b" " + text + b"\n")
    try:
        added = (
            json.loads(ran.stdout.decode().strip().split("\n")[-1])
            .get("hookSpecificOutput", {})
            .get("additionalContext")
        )
    except (ValueError, TypeError, AttributeError, IndexError):
        added = None
    if added is not None:
        os.write(
            log_fd,
            b"context "
            + mid
            + b" "
            + hashlib.sha256(added.encode()).hexdigest().encode()
            + b" "
            + str(len(added)).encode()
            + b"\n",
        )
    _write_transcript(added, prompt)
    # Report the turn only after the text and transcript are recorded. HC watches for
    # this start; otherwise a send waits out its start window (workspaces-9hy).
    _status(b"working")
    state.composer = b""


_hook(
    {
        "hook_event_name": "SessionStart",
        "source": "startup",
        "session_id": "s-1",
        "transcript_path": transcript,
    }
)
_status(b"idle")
_draw()


def _dialog() -> None:
    while not _flag("start-blocked"):
        time.sleep(0.02)
    _status(b"blocked")
    while not _flag("unblock"):
        time.sleep(0.02)
    _status(b"idle")


threading.Thread(target=_dialog, daemon=True).start()
if _flag("hold"):
    while not _flag("go"):
        time.sleep(0.02)
while True:
    chunk = os.read(0, 65536)
    if not chunk:
        break
    chunk = chunk.replace(b"\x1b[200~", b"").replace(b"\x1b[201~", b"")
    if chunk in {b"\x03", b"\x15"}:
        state.composer = b""
        _draw()
        continue
    while chunk:
        # inside a paste the CRs are newlines: a lone trailing CR after paste end is the Enter.
        before, sep, chunk = chunk.partition(b"\r")
        state.composer += before
        if sep:
            if chunk:  # more bytes after this CR: it was a line break of the paste
                state.composer += b"\n"
            elif _flag("lose-enter") and not lost:
                lost = True
            else:
                _submit()
    _draw()
    _status(b"done")
