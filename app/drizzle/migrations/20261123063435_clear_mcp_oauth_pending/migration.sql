-- Pending OAuth states expire after ten minutes. Rows started before the
-- authorization fence columns exist cannot satisfy their NOT NULL contract;
-- their initiators restart the connection.
DELETE FROM "mcp_oauth_pending";
