-- Migration 084: Complete full descriptions for truncated Terms & Conditions rows from the owner's full master list,
-- add optional PO Quotation No. / Quotation Date fields, and add optional company print metadata keys.

UPDATE terms_conditions AS tc
   SET description = v.full_description,
       is_incomplete = FALSE,
       review_note = '',
       version = tc.version + 1,
       updated_at = now()
  FROM (VALUES
    ('PT8',  '30 % - Advance along with order, 30 % - After half the time of delivery, 30 % + Taxes - Against delivery. Balance 10 % - After successful commissioning of the machine at our premises.'),
    ('PT12', '60% Advance upon signing the agreement, 30% Payment upon trial at the customer site, 10% Final Payment after one day of operator training at ZEETA premises.'),
    ('PT16', '20 % Advance Along With PO, 20 % After One Month & 60 % After Successfull Trial Of machine at your works.'),
    ('PT19', '50% of the total amount of certification as an advance application fee Balance after the release of the Scanned Draft Certificate.'),
    ('WT3',  'The machine is guaranteed for 12 months from the date of installation any repairs, replacement shall be free of cost during this period.'),
    ('PT25', '25% Advance along with PO, 25% After 1 Month Of PO, 40% After successfull trial at your premises at 4000 A, 10% After successfull installation and trial at our premises.'),
    ('WT4',  '13 Months From The Date Of Final Dispatch Or 12 Months From The Date Of Commisioning Of The Machine Whichever Is Earlier.'),
    ('PT31', '50% Advance along with the purchase order and balance 50% within 2 weeks from the date of receipt of the tool drawings.'),
    ('DT9',  'APPROXIMATELY 18 MONTHS AFTER RECEIPT OF CONFIRM PURCHASE ORDER ALONG WITH ADVANCE PAYMENT.'),
    ('PT36', '50% Advance along with purchase Order & 40% against PI before despatch and 10% after successfully installation Completed.'),
    ('PT37', '50% Advance along with purchase Order & 40% against PI before despatch and 10% after material receipt at our factory.'),
    ('PT39', '10% advance and balance against the proforma invoice after receiving video of complete set up developed for us in working mode.'),
    ('PT40', '30% Advance By T/T Immediately Against PI And Balance 70 % By T/T Before Machine Completion And Before Shipment Is Booked.'),
    ('WT6',  'The machine is Warranty for 24 months from the date of installation any repairs, replacement shall be free of cost during this period.'),
    ('PT56', '25 % Advance, 35% at the time of File Submission, 35 % at the time of RDSO inspection, 5 % at the time of Certificate soft copy Issue IREPS- 100 % Advance'),
    ('GT7',  'All the other expenses Regarding RDSO registration such as Legal fees/membership fees (to be submitted in form of Demand Draft or E Payment to Government) shall be in client’s scope'),
    ('PT45', '25% Advance with PO , 10% Against FCD Approval , 10% Prior to Inverter Dispatch , 50% Prior to Module Dispatch , 5% Net metering & project Completion.'),
    ('PT48', '40% advance alongwith PO ,50% on submission of documents reports. & 10% along with GST amount on submission of Certificates'),
    ('PT52', '15% advance payment, 15% after one month from the date of P.O. against Proforma Invoice, and the balance 70% payment against perfoma at the time of delivery.')
  ) AS v(code, full_description)
 WHERE upper(tc.code) = upper(v.code)
   AND tc.description <> v.full_description
   AND (tc.is_incomplete = TRUE OR tc.code = 'PT8');

ALTER TABLE purchase_order_headers
  ADD COLUMN IF NOT EXISTS quotation_no TEXT,
  ADD COLUMN IF NOT EXISTS quotation_date DATE;

INSERT INTO app_settings (key, value, description) VALUES
  ('company.email', '""'::jsonb, 'Company email address printed on Purchase Orders.'),
  ('company.website', '""'::jsonb, 'Company website printed on Purchase Orders.'),
  ('company.arn_no', '""'::jsonb, 'Company ARN number printed on Purchase Orders when set.'),
  ('company.tan_no', '""'::jsonb, 'Company TAN number printed on Purchase Orders when set.'),
  ('company.po_doc_no', '"F-C-04-03"'::jsonb, 'Document control number printed in the top-right header of Purchase Orders.')
ON CONFLICT (key) DO NOTHING;
