-- Customer DEM/DET FX conversion: keep the tariff-currency total and the rate used on the
-- application so the customer amount (Job currency) and the invoice can be traced back to the slab.
ALTER TABLE cntr_det_applications ADD COLUMN IF NOT EXISTS customer_tariff_amount   NUMERIC(18,4);
ALTER TABLE cntr_det_applications ADD COLUMN IF NOT EXISTS customer_tariff_currency TEXT;
ALTER TABLE cntr_det_applications ADD COLUMN IF NOT EXISTS customer_fx_rate         NUMERIC(18,8);

-- Backfill existing rows: same-currency applications convert at 1.
UPDATE cntr_det_applications
   SET customer_tariff_amount   = COALESCE(customer_tariff_amount, customer_amount),
       customer_tariff_currency = COALESCE(customer_tariff_currency, customer_currency),
       customer_fx_rate         = COALESCE(customer_fx_rate, 1)
 WHERE customer_tariff_amount IS NULL;
