-- Acquisition cost posting & one-way drop-off settlement.
-- Additive migration: existing databases are never rebuilt or wiped.
ALTER TABLE cntr_containers ADD COLUMN IF NOT EXISTS acquisition_posting_status TEXT NOT NULL DEFAULT 'UNPOSTED';
ALTER TABLE cntr_containers ADD COLUMN IF NOT EXISTS acquisition_voucher_id INTEGER REFERENCES journal_vouchers(id);
ALTER TABLE cntr_containers ADD COLUMN IF NOT EXISTS acquisition_posted_at TIMESTAMPTZ;
ALTER TABLE cntr_containers ADD COLUMN IF NOT EXISTS acquisition_owner_charge_id BIGINT;
ALTER TABLE cntr_containers ADD COLUMN IF NOT EXISTS one_way_dropoff_flagged_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_cntr_containers_acq_posting ON cntr_containers(acquisition_posting_status);

-- Container fleet cost accounts: asset (capitalised purchase) and expense/COGS (one-way lease fee).
INSERT INTO chart_of_accounts (account_code, name, account_type, normal_side, fs_group, control_account, is_interoffice, description)
VALUES ('1400','Container Fleet','ASSET','D','BALANCE_SHEET','NONE',FALSE,'Owned container fleet (capitalised purchase cost)')
ON CONFLICT (account_code) DO NOTHING;
INSERT INTO chart_of_accounts (account_code, name, account_type, normal_side, fs_group, control_account, is_interoffice, description)
VALUES ('5175','Container Lease & One-way Cost','COGS','D','PROFIT_AND_LOSS','NONE',FALSE,'One-way lease fees and container lease costs')
ON CONFLICT (account_code) DO NOTHING;

-- Charge code for one-way lease fees (cost to us, optionally pushed to a Job ID as COST).
INSERT INTO charge_codes (code, description, category, rev_account, cost_account, is_pass_through, is_taxable)
VALUES ('OWF','One-way Lease Fee','REVENUE','4140','5175',TRUE,FALSE)
ON CONFLICT (code) DO NOTHING;
