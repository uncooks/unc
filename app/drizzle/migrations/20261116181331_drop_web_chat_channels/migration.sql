-- Native web chat is implicit for every task, not a channel. FKs cascade or set null.
DELETE FROM "task_channels" WHERE "provider" = 'unc';
