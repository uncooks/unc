INSERT INTO "runtime_authority_gates" ("runtime_id") SELECT "id" FROM "runtimes" ON CONFLICT DO NOTHING;
