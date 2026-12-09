DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM credential_accounts
    WHERE NOT token_identity_bound
      AND (access_token_ciphertext IS NOT NULL
        OR refresh_token_ciphertext IS NOT NULL
        OR id_token_ciphertext IS NOT NULL)
  ) THEN
    RAISE EXCEPTION 'credential_accounts tokens are not bound to their row identity; run pnpm db:migrate';
  END IF;
END
$$;
