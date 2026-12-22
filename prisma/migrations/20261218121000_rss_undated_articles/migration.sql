ALTER TABLE "RssFeed" ADD COLUMN "undatedFirstSeen" JSONB NOT NULL DEFAULT '{}';

-- Read the next response in full so that feeds already cached can supply undated entries.
UPDATE "RssFeed"
SET "etag" = NULL, "lastModified" = NULL
WHERE "etag" IS NOT NULL OR "lastModified" IS NOT NULL;
