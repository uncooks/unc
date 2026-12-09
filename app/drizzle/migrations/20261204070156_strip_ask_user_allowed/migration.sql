-- The strict execution policy schema refuses unknown keys.
UPDATE "tasks" SET "execution_policy" = "execution_policy" - 'askUserAllowed' WHERE "execution_policy" ? 'askUserAllowed';
