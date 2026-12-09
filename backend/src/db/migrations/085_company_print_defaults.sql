-- Migration 085: Backfill blank company print metadata (GSTIN, ARN, TAN, email, website, pin address)
-- and add optional Requisition Slip Document Control No. setting.

INSERT INTO app_settings (key, value, description) VALUES
  ('company.gst_no', '"24AAACZ2958F1ZA"'::jsonb, 'Company GSTIN printed on PO and official documents.'),
  ('company.email', '"info@zeetaelectricals.com"'::jsonb, 'Company email address printed on Purchase Orders.'),
  ('company.website', '"www.zolex.in"'::jsonb, 'Company website printed on Purchase Orders.'),
  ('company.arn_no', '"24AAACZ2958F1ZA"'::jsonb, 'Company ARN number printed on Purchase Orders when set.'),
  ('company.tan_no', '"AHMZ00215F"'::jsonb, 'Company TAN number printed on Purchase Orders when set.'),
  ('company.po_doc_no', '"F-C-04-03"'::jsonb, 'Document control number printed in the top-right header of Purchase Orders.'),
  ('company.req_doc_no', '""'::jsonb, 'Document control number printed in the top-right header of Requisition Slips.')
ON CONFLICT (key) DO UPDATE
   SET value = EXCLUDED.value,
       updated_at = now()
 WHERE TRIM(COALESCE(app_settings.value #>> '{}', '')) = ''
   AND EXCLUDED.key <> 'company.req_doc_no';

UPDATE app_settings
   SET value = '"Survey No.124,118, Near Zydus Cadila, Opp. L & T Ltd., Chancharvadi Mataji Na Patiya, Sarkhej Bavla Road, Ta. Sanand, Ahmedabad Pin - 382213. GUJARAT, INDIA"'::jsonb,
       updated_at = now()
 WHERE key = 'company.address'
   AND TRIM(COALESCE(value #>> '{}', '')) IN (
     'Survey No.124,118, Near Zydus Cadila, Opp. L & T Ltd., Chancharvadi, Mataji Na Patiya, Sarkhej Bavla Road, Ta. Sanand, Ahmedabad, INDIA',
     ''
   );
