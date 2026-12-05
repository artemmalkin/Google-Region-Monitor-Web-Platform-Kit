CREATE TABLE "DailyLinkSource" (
    "linkKey" CHAR(64) NOT NULL,
    "fileName" TEXT NOT NULL,

    CONSTRAINT "DailyLinkSource_pkey" PRIMARY KEY ("linkKey", "fileName"),
    CONSTRAINT "DailyLinkSource_linkKey_fkey"
      FOREIGN KEY ("linkKey") REFERENCES "DailyLink"("key")
      ON DELETE CASCADE ON UPDATE CASCADE
);
