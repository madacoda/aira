ALTER TABLE receipts DROP CONSTRAINT IF EXISTS receipts_platform_check;
ALTER TABLE receipts
  ADD CONSTRAINT receipts_platform_check
  CHECK (platform IN (
    'grabfood',
    'gofood',
    'shopeefood',
    'ubereats',
    'doordash',
    'merchant_app',
    'ewallet',
    'pos_thermal',
    'email_pdf',
    'other'
  ));
