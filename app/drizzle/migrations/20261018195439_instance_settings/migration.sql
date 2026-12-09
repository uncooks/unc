CREATE TABLE "instance_settings" (
	"key" text PRIMARY KEY,
	"value" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "instance_settings_key_check" CHECK ("key" IN ('github_app')),
	CONSTRAINT "instance_settings_github_app_encrypted" CHECK ("key" <> 'github_app' OR (
        jsonb_typeof("value") = 'object'
        AND "value"->>'clientSecretCiphertext' LIKE 'as1.%'
        AND "value"->>'privateKeyCiphertext' LIKE 'as1.%'
        AND ("value"->>'webhookSecretCiphertext' IS NULL OR "value"->>'webhookSecretCiphertext' LIKE 'as1.%')
        AND NOT ("value" ?| ARRAY['clientSecret', 'privateKey', 'webhookSecret'])
      ))
);
