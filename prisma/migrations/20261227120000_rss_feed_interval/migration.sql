ALTER TABLE "RssFeed" ADD COLUMN "intervalMins" INTEGER
  CHECK ("intervalMins" BETWEEN 5 AND 10080);
