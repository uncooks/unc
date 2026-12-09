UPDATE "onboarding_progress"
SET "draft" = ("draft" - 'projectType') || jsonb_build_object(
  'connectRepository', ("draft" ->> 'projectType') IS DISTINCT FROM 'collaboration'
);
