# Late Claude composer

First 11 output records from a recorded session, replayed at 250 columns × 50 rows. Each `.bin` is an ordered delta, including an escape sequence split across records 6–7. Unrelated printable ASCII above the composer is replaced by spaces; controls, composer, footer and output boundaries are preserved. `timing.json` contains original elapsed output timestamps.

Records 6–7 establish the empty composer at 14.592 s. Records 8–10 contain controls only. Record 11 paints `[Pasted text #1]` at 26.562 s, approximately 11.970 s later and beyond the nominal 5.6-second confirmation window. The cast records outputs, not the exact input-write time. The original input is 1,769 UTF-8 bytes on one line; the test uses an inert payload of the same size.

The export reports runtime version 0.1.0 without a commit; the owner confirms current PTY code parity. The scripted peer proves runtime framing/recovery and exact captured payload, not undocumented real-provider buffering behavior. The ignored real-Claude test remains the provider-level check.
