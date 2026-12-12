ALTER TABLE "Profile"
  ADD COLUMN "deletedAt" TIMESTAMPTZ(3),
  ADD CONSTRAINT "Profile_deleted_inactive" CHECK ("deletedAt" IS NULL OR NOT "isActive");

ALTER TABLE "SiteNotice" ADD COLUMN "editedAt" TIMESTAMPTZ(3);
