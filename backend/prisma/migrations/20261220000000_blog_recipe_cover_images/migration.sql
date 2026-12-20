-- Cover photos for journal posts and recipes, uploaded from the admin console
-- (pre-production audit #52). Nullable: existing rows keep their curated or
-- plain cover until an image is uploaded.
ALTER TABLE "Blog" ADD COLUMN "imageUrl" TEXT,
ADD COLUMN "imagePublicId" TEXT;

ALTER TABLE "Recipe" ADD COLUMN "imageUrl" TEXT,
ADD COLUMN "imagePublicId" TEXT;
