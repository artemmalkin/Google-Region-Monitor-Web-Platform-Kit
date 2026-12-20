ALTER TABLE "MediaProvider"
  ALTER COLUMN "secret" DROP NOT NULL,
  ADD CONSTRAINT "MediaProvider_key_required_for_compatible"
    CHECK ("kind" = 'chatinfinity' OR "secret" IS NOT NULL);
