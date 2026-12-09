"""Credential-free framed-input peer with recorded, gated late painting."""
import json
import os
from pathlib import Path
import select
import sys
import time
import tty

tty.setraw(0)
fixture, jsonl = Path(sys.argv[1]), Path(sys.argv[2])
frames = [fixture.joinpath(f'{i:04}.bin').read_bytes() for i in range(11)]
times = json.loads(fixture.joinpath('timing.json').read_text())

def empty():
    for frame in frames[:7]:
        os.write(1, frame)

empty()
buffer = b''
payload = None
written = 0
consumed = 0
paint_at = None
next_frame = 7
while True:
    if paint_at is not None:
        elapsed = time.monotonic() - paint_at
        if next_frame < 11 and elapsed >= times[next_frame] - times[6]:
            if next_frame != 10 or Path('release').exists():
                os.write(1, frames[next_frame])
                next_frame += 1
                if next_frame == 11:
                    paint_at = None
    ready, _, _ = select.select([0], [], [], 0.01)
    if not ready:
        continue
    c = os.read(0, 1)
    if not c:
        break
    with open('keys.bin', 'ab') as log:
        log.write(c)
    if c == b'\r' and not buffer:
        with open('enters', 'ab') as log:
            log.write(b'1')
        if payload is not None:
            consumed += 1
            Path(f'accepted-{consumed}.bin').write_bytes(payload)
            # Real ClaudeJSONL decoder and supervisor consumption path.
            with jsonl.open('a') as log:
                log.write(json.dumps({'type': 'user', 'message': {'role': 'user', 'content': payload.decode()}}) + '\n')
                log.write(json.dumps({'type': 'assistant', 'message': {'role': 'assistant', 'content': [{'type': 'text', 'text': 'OK'}], 'stop_reason': 'end_turn'}}) + '\n')
            payload = None
            empty()
    else:
        buffer += c
        if buffer.endswith(b'\x1b[201~'):
            assert buffer.startswith(b'\x1b[200~'), repr(buffer)
            payload = buffer[6:-6]
            buffer = b''
            written += 1
            Path(f'written-{written}.bin').write_bytes(payload)
            if written == 1:
                paint_at = time.monotonic()
            else:
                os.write(1, frames[10])
