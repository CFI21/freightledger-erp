-- =====================================================================
-- FreightLedger ERP | Logistics Chart of Accounts + reporting logic
-- =====================================================================

INSERT INTO chart_of_accounts (account_code, name, account_type, normal_side, fs_group, control_account, is_interoffice, description) VALUES
-- ASSETS
('1100','Trade Accounts Receivable','ASSET','D','BALANCE_SHEET','ACTIVE',FALSE,'Customer invoices'),
('1150','Agent Receivables','ASSET','D','BALANCE_SHEET','ACTIVE',FALSE,'Sub-agent / overseas partner receivables'),
('1160','Inter-Office Due-From','ASSET','D','BALANCE_SHEET','ACTIVE',TRUE,'Amounts receivable from other offices'),
('1180','Accrued Unbilled Revenue (WIP)','ASSET','D','BALANCE_SHEET','NONE',FALSE,'Revenue recognised before invoicing'),
('1210','Cash on Hand','ASSET','D','BALANCE_SHEET','CASH_POOL',FALSE,'Petty cash / cash boxes'),
('1220','Bank - Operating Account','ASSET','D','BALANCE_SHEET','CASH_POOL',FALSE,'Main operating bank account'),
('1230','Bank - USD Collection Account','ASSET','D','BALANCE_SHEET','CASH_POOL',FALSE,'Foreign currency collection account'),
('1240','Bank - Client Deposit Account','ASSET','D','BALANCE_SHEET','CASH_POOL',FALSE,'Client deposit / trust account'),
('1250','Bank - Customs Deposit Account','ASSET','D','BALANCE_SHEET','CASH_POOL',FALSE,'Customs / port deposit account'),
('1310','Prepayments - Carriers','ASSET','D','BALANCE_SHEET','NONE',FALSE,'Prepaid carrier and co-loader deposits'),
('1320','Port & Customs Security Deposits','ASSET','D','BALANCE_SHEET','NONE',FALSE,'Refundable deposits held by port / customs'),
('1330','Vendor Advances','ASSET','D','BALANCE_SHEET','NONE',FALSE,'Advances to vendors / carriers'),
('1340','WHT Receivable (Tax Credit)','ASSET','D','BALANCE_SHEET','WHT',FALSE,'Withholding tax deducted by customers'),
-- LIABILITIES
('2100','Trade Accounts Payable','LIABILITY','C','BALANCE_SHEET','ACTIVE',FALSE,'Carriers, truckers, brokers'),
('2150','Agent Payables','LIABILITY','C','BALANCE_SHEET','ACTIVE',FALSE,'Sub-agent / overseas partner payables'),
('2160','Inter-Office Due-To','LIABILITY','C','BALANCE_SHEET','ACTIVE',TRUE,'Amounts payable to other offices'),
('2180','Accrued Job Costs','LIABILITY','C','BALANCE_SHEET','NONE',FALSE,'Estimated buy cost accruals'),
('2185','Accrued Expenses','LIABILITY','C','BALANCE_SHEET','NONE',FALSE,'Payroll, overhead accruals'),
('2210','Customer Advances','LIABILITY','C','BALANCE_SHEET','NONE',FALSE,'Unapplied receipts on account'),
('2310','VAT / GST Payable','LIABILITY','C','BALANCE_SHEET','VAT',FALSE,'Output VAT collected less input VAT'),
('2320','Withholding Tax Payable','LIABILITY','C','BALANCE_SHEET','WHT',FALSE,'WHT deducted from vendors'),
('2330','Salaries & Wages Payable','LIABILITY','C','BALANCE_SHEET','NONE',FALSE,'Net pay payable to staff'),
('2340','Payroll Deductions Payable','LIABILITY','C','BALANCE_SHEET','NONE',FALSE,'Employee deductions payable'),
-- EQUITY
('3100','Retained Earnings','EQUITY','C','BALANCE_SHEET','RETAINED_EARNINGS',FALSE,'Accumulated earnings'),
('3200','Opening Balance Equity','EQUITY','C','BALANCE_SHEET','NONE',FALSE,'Migration / opening balances'),
('3300','Inter-Office Clearing','EQUITY','C','BALANCE_SHEET','NONE',FALSE,'Internal clearing (zero among offices)'),
-- REVENUE
('4100','Ocean Freight Revenue','REVENUE','C','PROFIT_AND_LOSS','NONE',FALSE,''),
('4105','Air Freight Revenue','REVENUE','C','PROFIT_AND_LOSS','NONE',FALSE,''),
('4110','Road Haulage Revenue','REVENUE','C','PROFIT_AND_LOSS','NONE',FALSE,''),
('4115','Customs Clearance Revenue','REVENUE','C','PROFIT_AND_LOSS','NONE',FALSE,''),
('4120','Warehousing & Storage Revenue','REVENUE','C','PROFIT_AND_LOSS','NONE',FALSE,''),
('4125','Documentation & BL Fees','REVENUE','C','PROFIT_AND_LOSS','NONE',FALSE,''),
('4130','Demurrage & Detention Recovery','REVENUE','C','PROFIT_AND_LOSS','NONE',FALSE,''),
('4140','Ancillary & Pass-Through Revenue','REVENUE','C','PROFIT_AND_LOSS','NONE',FALSE,'Duty / THC recharge'),
('4190','Sales Discounts & Adjustments','REVENUE','D','PROFIT_AND_LOSS','DISCOUNT',FALSE,'Contra-revenue'),
-- COGS / DIRECT JOB COSTS
('5100','Carrier Freight Cost','COGS','D','PROFIT_AND_LOSS','NONE',FALSE,''),
('5110','Terminal Handling (THC)','COGS','D','PROFIT_AND_LOSS','NONE',FALSE,''),
('5120','Customs Duties Paid on Behalf (Pass-Through Outlays)','COGS','D','PROFIT_AND_LOSS','NONE',FALSE,''),
('5130','Port Charges','COGS','D','PROFIT_AND_LOSS','NONE',FALSE,''),
('5140','Documentation & BL Cost','COGS','D','PROFIT_AND_LOSS','NONE',FALSE,''),
('5150','Fleet Trip Costs','COGS','D','PROFIT_AND_LOSS','NONE',FALSE,''),
('5160','Sub-Agent Cost Share','COGS','D','PROFIT_AND_LOSS','NONE',FALSE,''),
('5170','Warehouse Handling Cost','COGS','D','PROFIT_AND_LOSS','NONE',FALSE,''),
('5190','Purchase Discounts / COGS Adjustments','COGS','C','PROFIT_AND_LOSS','DISCOUNT',FALSE,''),
-- FX
('8100','Realized FX Gain / Loss','EXPENSE','D','PROFIT_AND_LOSS','NONE',FALSE,'Gain is negative (credit) balance'),
('8110','Unrealized FX Revaluation','EXPENSE','D','PROFIT_AND_LOSS','NONE',FALSE,'Period-end revaluation'),
-- OVERHEAD & EXPENSES
('5200','Branch Payroll & Overheads','EXPENSE','D','PROFIT_AND_LOSS','NONE',FALSE,''),
('5210','Salaries & Wages','EXPENSE','D','PROFIT_AND_LOSS','NONE',FALSE,''),
('5220','Staff Allowances & Per-Diem','EXPENSE','D','PROFIT_AND_LOSS','NONE',FALSE,''),
('5230','Rent & Utilities','EXPENSE','D','PROFIT_AND_LOSS','NONE',FALSE,''),
('5240','Bank Charges & Fees','EXPENSE','D','PROFIT_AND_LOSS','NONE',FALSE,''),
('5250','Travel & Entertainment','EXPENSE','D','PROFIT_AND_LOSS','NONE',FALSE,''),
('5260','Professional & Legal Fees','EXPENSE','D','PROFIT_AND_LOSS','NONE',FALSE,''),
('5290','Bad Debt Write-Offs','EXPENSE','D','PROFIT_AND_LOSS','DISCOUNT',FALSE,'');

INSERT INTO free_time_slabs (code, description, applies_to, from_day, to_day, daily_rate, per_unit, currency) VALUES
('STORAGE-1','Storage days 1-7 after free time','STORAGE',1,7,2.5000,'CBM/DAY','USD'),
('STORAGE-2','Storage days 8-30','STORAGE',8,30,3.5000,'CBM/DAY','USD'),
('STORAGE-3','Storage days 31+','STORAGE',31,NULL,5.0000,'CBM/DAY','USD'),
('DEM-1','Demurrage days 1-5','DEMURRAGE',1,5,80.0000,'CONT/DAY','USD'),
('DEM-2','Demurrage days 6-15','DEMURRAGE',6,15,140.0000,'CONT/DAY','USD'),
('DEM-3','Demurrage days 16+','DEMURRAGE',16,NULL,220.0000,'CONT/DAY','USD'),
('DET-1','Detention days 1-5','DETENTION',1,5,60.0000,'CONT/DAY','USD'),
('DET-2','Detention days 6+','DETENTION',6,NULL,110.0000,'CONT/DAY','USD');

INSERT INTO charge_codes (code, description, category, rev_account, cost_account, is_pass_through, is_taxable) VALUES
('OFR','Ocean Freight','REVENUE','4100','5100',FALSE,TRUE),
('AFR','Air Freight','REVENUE','4105','5100',FALSE,TRUE),
('TRK','Trucking / Road Haulage','REVENUE','4110','5150',FALSE,TRUE),
('CLR','Customs Clearance','REVENUE','4115','5120',FALSE,TRUE),
('DOC','Documentation / BL Fee','REVENUE','4125','5140',FALSE,TRUE),
('THC','Terminal Handling Charge','REVENUE','4140','5110',FALSE,TRUE),
('STOR','Warehousing & Storage','REVENUE','4120','5170',FALSE,TRUE),
('DEM','Demurrage Recovery','REVENUE','4130',NULL,FALSE,TRUE),
('DET','Detention Recovery','REVENUE','4130',NULL,FALSE,TRUE),
('DUTY','Customs Duty Outlay (Pass-Through)','REVENUE','4140','5120',TRUE,FALSE),
('PORT','Port Charges','REVENUE','4140','5130',TRUE,TRUE),
('OPT','Other Charges','REVENUE','4140',NULL,FALSE,TRUE),
('ADJ','Credit Note / Adjustment','REVENUE','4190','5190',FALSE,FALSE);

