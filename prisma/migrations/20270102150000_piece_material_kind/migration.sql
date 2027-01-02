CREATE TYPE "PieceMaterialKind" AS ENUM ('WOOD', 'FABRIC', 'FOAM');

ALTER TABLE "materials"
  ADD COLUMN "pieceMaterialKind" "PieceMaterialKind";

ALTER TABLE "piece_material_item"
  ADD COLUMN "pieceMaterialKind" "PieceMaterialKind";
