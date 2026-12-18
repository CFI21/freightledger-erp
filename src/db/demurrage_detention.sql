-- Demurrage & detention slabs by applicable country and port.
-- Additive migration: existing databases are never rebuilt or wiped.
CREATE TABLE IF NOT EXISTS cntr_det_slabs (
  id            SERIAL PRIMARY KEY,
  country_code  TEXT NOT NULL,
  country_name  TEXT NOT NULL,
  port_code     TEXT NOT NULL,
  port_name     TEXT NOT NULL,
  applies_to    TEXT NOT NULL CHECK (applies_to IN ('DEMURRAGE','DETENTION')),
  container_type TEXT NOT NULL DEFAULT 'ALL',
  from_day      INTEGER NOT NULL CHECK (from_day > 0),
  to_day        INTEGER,
  daily_rate    NUMERIC(18,4) NOT NULL CHECK (daily_rate >= 0),
  currency      TEXT NOT NULL DEFAULT 'USD',
  active        BOOLEAN NOT NULL DEFAULT TRUE,
  notes         TEXT,
  UNIQUE (country_code, port_code, applies_to, container_type, from_day)
);
CREATE INDEX IF NOT EXISTS idx_cntr_det_slabs_lookup
  ON cntr_det_slabs(country_code, port_code, applies_to, container_type);

-- DEM/DET need a COST account so owner charges can post to the Job ID as COST lines.
UPDATE charge_codes SET cost_account='5110'
 WHERE code IN ('DEM','DET') AND cost_account IS NULL;

INSERT INTO cntr_det_slabs(country_code, country_name, port_code, port_name, applies_to, container_type, from_day, to_day, daily_rate, currency) VALUES
 ('AE','United Arab Emirates','JEA','Jebel Ali','DEMURRAGE','ALL',1,5,80.0000,'USD'),
 ('AE','United Arab Emirates','JEA','Jebel Ali','DEMURRAGE','ALL',6,15,140.0000,'USD'),
 ('AE','United Arab Emirates','JEA','Jebel Ali','DEMURRAGE','ALL',16,NULL,220.0000,'USD'),
 ('AE','United Arab Emirates','JEA','Jebel Ali','DETENTION','ALL',1,5,60.0000,'USD'),
 ('AE','United Arab Emirates','JEA','Jebel Ali','DETENTION','ALL',6,NULL,110.0000,'USD'),
 ('NL','Netherlands','ROT','Rotterdam','DEMURRAGE','ALL',1,5,90.0000,'USD'),
 ('NL','Netherlands','ROT','Rotterdam','DEMURRAGE','ALL',6,NULL,160.0000,'USD'),
 ('NL','Netherlands','ROT','Rotterdam','DETENTION','ALL',1,3,75.0000,'USD'),
 ('NL','Netherlands','ROT','Rotterdam','DETENTION','ALL',4,NULL,130.0000,'USD'),
 ('SG','Singapore','SIN','Singapore','DEMURRAGE','ALL',1,7,70.0000,'USD'),
 ('SG','Singapore','SIN','Singapore','DEMURRAGE','ALL',8,NULL,120.0000,'USD'),
 ('SG','Singapore','SIN','Singapore','DETENTION','ALL',1,5,55.0000,'USD'),
 ('SG','Singapore','SIN','Singapore','DETENTION','ALL',6,NULL,95.0000,'USD'),
 ('US','United States','LAX','Los Angeles','DEMURRAGE','ALL',1,4,120.0000,'USD'),
 ('US','United States','LAX','Los Angeles','DEMURRAGE','ALL',5,NULL,200.0000,'USD'),
 ('US','United States','LAX','Los Angeles','DETENTION','ALL',1,4,100.0000,'USD'),
 ('US','United States','LAX','Los Angeles','DETENTION','ALL',5,NULL,180.0000,'USD')
ON CONFLICT (country_code, port_code, applies_to, container_type, from_day) DO NOTHING;
