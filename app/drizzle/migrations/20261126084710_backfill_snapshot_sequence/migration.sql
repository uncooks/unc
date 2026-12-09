-- The initial supersession floor is the persisted applied sequence.
UPDATE "runtime_state_stream_cursors" SET "snapshot_sequence" = "sequence";
