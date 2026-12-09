ALTER TABLE "instance_settings" ADD CONSTRAINT "instance_settings_private_forge_hosts_shape" CHECK ("key" <> 'private_forge_hosts' OR (
        jsonb_typeof("value") = 'object'
        AND "value" ? 'rules'
        AND jsonb_typeof("value"->'rules') = 'array'
      ));--> statement-breakpoint
ALTER TABLE "instance_settings" DROP CONSTRAINT "instance_settings_key_check", ADD CONSTRAINT "instance_settings_key_check" CHECK ("key" IN ('github_app', 'auth_config', 'telemetry', 'unc_cloud', 'private_forge_hosts'));