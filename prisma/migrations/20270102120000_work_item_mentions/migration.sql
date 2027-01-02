-- ADR 0159: the people an order thread message mentioned (additive).
ALTER TABLE "work_items" ADD COLUMN IF NOT EXISTS "mentionIds" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[];
