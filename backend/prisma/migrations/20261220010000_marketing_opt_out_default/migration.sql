-- Pre-production audit #61: marketing mail is opt-in. New accounts start
-- opted out, and no existing account ever saw a choice (the old default was
-- true with no checkbox), so every account is reset to opted out. Customers
-- opt in from their account page.
ALTER TABLE "User" ALTER COLUMN "newsletterOptIn" SET DEFAULT false;
UPDATE "User" SET "newsletterOptIn" = false WHERE "newsletterOptIn" = true;
