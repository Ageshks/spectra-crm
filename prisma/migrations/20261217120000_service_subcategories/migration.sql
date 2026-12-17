-- Subcategories: a category may belong to a main category.
ALTER TABLE "ServiceCategory" ADD COLUMN "parentId" UUID;
CREATE INDEX "ServiceCategory_parentId_idx" ON "ServiceCategory"("parentId");
ALTER TABLE "ServiceCategory" ADD CONSTRAINT "ServiceCategory_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "ServiceCategory"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
