#!/usr/bin/env python3
"""Record Claude CLI terminal output via iTerm2 Python API.

Spawns Claude CLI in a new iTerm2 tab, captures rendered screen contents
at each phase (trust dialog, startup, working, shutdown), and saves them
as fixture files. Unlike raw PTY capture, this gives properly rendered
text with correct spacing.

Usage:
    ./tests/.venv/bin/python tests/record_iterm.py

Requires: iTerm2 Python API enabled (Preferences > General > Magic > Enable Python API)
"""

import asyncio
import os
import sys
import tempfile
import time

import iterm2

FIXTURE_DIR = os.path.join(os.path.dirname(__file__), "fixtures")
os.makedirs(FIXTURE_DIR, exist_ok=True)


def save_fixture(name: str, text: str):
    path = os.path.join(FIXTURE_DIR, f"{name}.txt")
    with open(path, "w") as f:
        f.write(text)
    print(f"  saved {path} ({len(text)} bytes)")


async def get_screen_text(session) -> str:
    """Capture the full rendered screen content from an iTerm2 session."""
    contents = await session.async_get_screen_contents()
    lines = []
    for i in range(contents.number_of_lines):
        line = contents.line(i)
        lines.append(line.string)
    # Strip trailing empty lines
    while lines and not lines[-1].strip():
        lines.pop()
    return "\n".join(lines)


async def wait_for_text(session, predicate, timeout_s=60, poll_s=0.5) -> str:
    """Poll screen until predicate(text) is true or timeout."""
    start = time.time()
    last_text = ""
    while time.time() - start < timeout_s:
        text = await get_screen_text(session)
        if text != last_text:
            last_text = text
        if predicate(text):
            return text
        await asyncio.sleep(poll_s)
    return last_text


async def wait_stable(session, stable_s=3.0, poll_s=0.5, timeout_s=90) -> str:
    """Wait until screen content stops changing for stable_s seconds."""
    start = time.time()
    last_text = ""
    last_change = time.time()
    while time.time() - start < timeout_s:
        text = await get_screen_text(session)
        if text != last_text:
            last_text = text
            last_change = time.time()
        elif time.time() - last_change >= stable_s:
            return text
        await asyncio.sleep(poll_s)
    return last_text


async def main(connection):
    app = await iterm2.async_get_app(connection)
    window = app.current_window
    if not window:
        print("ERROR: No current iTerm2 window found")
        return

    # Create a temp git repo for the working directory
    tmpdir = tempfile.mkdtemp(prefix="claude-record-")
    os.system(f"git init {tmpdir} 2>/dev/null")
    print(f"Working directory: {tmpdir}")

    # Create a new tab and run Claude CLI
    cmd = f"claude --permission-mode bypassPermissions"
    print(f"\nSpawning: {cmd}")
    print(f"  in: {tmpdir}\n")

    tab = await window.async_create_tab()
    session = tab.current_session
    await session.async_send_text(f"cd {tmpdir} && {cmd}\n")

    # Phase 1: Wait for trust dialog
    print("Phase 1: Waiting for trust dialog...")
    text = await wait_for_text(
        session,
        lambda t: "trust" in t.lower() and "enter" in t.lower(),
        timeout_s=30,
    )
    save_fixture("iterm_trust_dialog", text)
    print(f"  screen:\n{text}\n")

    if "trust" in text.lower():
        print("  → Pressing Enter to confirm trust...")
        await session.async_send_text("\r")
        await asyncio.sleep(1)

    # Phase 2: Check for bypass permissions dialog
    print("Phase 2: Checking for bypass permissions dialog...")
    text = await wait_for_text(
        session,
        lambda t: "bypass" in t.lower() or "❯" in t,
        timeout_s=30,
    )

    if "bypass" in text.lower() and "accept" in text.lower() and "No, exit" in text:
        save_fixture("iterm_bypass_dialog", text)
        print(f"  bypass dialog detected")
        print(f"  screen:\n{text}\n")
        # Navigate: Down arrow to "Yes, I accept", then Enter
        print("  → Down + Enter to accept...")
        await session.async_send_text("\x1b[B")
        await asyncio.sleep(0.3)
        await session.async_send_text("\r")
        await asyncio.sleep(1)

    # Phase 3: Wait for REPL idle prompt
    print("Phase 3: Waiting for REPL idle prompt...")
    text = await wait_stable(session, stable_s=3, timeout_s=60)
    save_fixture("iterm_startup", text)
    print(f"  screen:\n{text}\n")

    # Phase 4: Send a prompt, capture working → idle
    print("Phase 4: Sending prompt...")
    await session.async_send_text("Reply with only the word: pong")
    await asyncio.sleep(0.3)
    await session.async_send_text("\r")
    print("  sent: 'Reply with only the word: pong' + Enter")

    # Wait for response to appear
    await asyncio.sleep(2)

    # Capture working state (spinner)
    working_text = await get_screen_text(session)
    save_fixture("iterm_working_snapshot", working_text)
    print(f"  working snapshot:\n{working_text}\n")

    # Wait for idle again
    text = await wait_stable(session, stable_s=3, timeout_s=90)
    save_fixture("iterm_after_response", text)
    print(f"  after response:\n{text}\n")

    # Phase 5: Send /exit
    print("Phase 5: Sending /exit...")
    await session.async_send_text("/exit")
    await asyncio.sleep(0.3)
    await session.async_send_text("\r")

    text = await wait_stable(session, stable_s=3, timeout_s=15)
    save_fixture("iterm_shutdown", text)
    print(f"  shutdown:\n{text}\n")

    print(f"\n=== Done. Fixtures saved to {FIXTURE_DIR} ===")
    print("Fixture files:")
    for f in sorted(os.listdir(FIXTURE_DIR)):
        if f.startswith("iterm_"):
            print(f"  {f}")


iterm2.run_until_complete(main)
