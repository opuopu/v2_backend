-- ADR 0102: the first project types. Data only; safe to run again (a name that exists is left as it is).

INSERT INTO "project_types" ("id", "name", "matchWords", "tasks", "requiredFiles", "isCommon", "updatedAt") VALUES
  (gen_random_uuid(), 'Common', ARRAY[]::TEXT[],
   '[{"part":"Start","task":"Read the instructions"},{"part":"Work","task":"Main work"},{"part":"Work","task":"Second part"},{"part":"Final check","task":"Check everything"}]'::jsonb,
   ARRAY[]::TEXT[], true, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'Website', ARRAY['business website','custom website','website development','fsd','wordpress','shopify','webflow','wix','squarespace','cms'],
   '[{"part":"Homepage","task":"Header and menu"},{"part":"Homepage","task":"Banner section"},{"part":"Homepage","task":"Footer"},{"part":"Inner pages","task":"About and contact"},{"part":"Inner pages","task":"Service pages"},{"part":"Mobile view","task":"Phone layout"},{"part":"Final check","task":"Speed and links"}]'::jsonb,
   ARRAY['Source code','Design file','Admin access'], false, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'App', ARRAY['custom mobile app','app development'],
   '[{"part":"Plan","task":"Screens and database"},{"part":"Build","task":"Login"},{"part":"Build","task":"Main features"},{"part":"Test","task":"Full test on phone"},{"part":"Final check","task":"App build"}]'::jsonb,
   ARRAY['Source code','Design file','Admin access'], false, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'SEO', ARRAY['seo'],
   '[{"part":"Audit","task":"Site audit"},{"part":"Audit","task":"Keyword research"},{"part":"Work","task":"Titles and descriptions"},{"part":"Work","task":"Content fixes"},{"part":"Report","task":"Final report"}]'::jsonb,
   ARRAY['Report'], false, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'Ads', ARRAY['meta ads','google ads','dm'],
   '[{"part":"Setup","task":"Account review"},{"part":"Setup","task":"Tracking"},{"part":"Campaign","task":"Ads creation"},{"part":"Campaign","task":"Launch"},{"part":"Report","task":"First report"}]'::jsonb,
   ARRAY['Report'], false, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'Social media', ARRAY['smm','social media'],
   '[{"part":"Plan","task":"Page review"},{"part":"Plan","task":"Content calendar"},{"part":"Work","task":"Post design"},{"part":"Work","task":"Posting"},{"part":"Report","task":"Final report"}]'::jsonb,
   ARRAY['Report'], false, CURRENT_TIMESTAMP)
ON CONFLICT ("name") DO NOTHING;
