INSERT INTO "runtime_state_stream_cursors" ("runtime_id", "epoch", "sequence")
SELECT "id", "state_stream_epoch", "state_stream_sequence"
FROM "runtimes"
ON CONFLICT ("runtime_id") DO NOTHING;
