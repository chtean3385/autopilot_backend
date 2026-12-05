-- "Sale done" button (Inbox + Email): marks a lead as a won customer, stops all automation for it,
-- and snapshots the effort it took (services/saleService.js).
ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS converted_at TIMESTAMP;
ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS sale_amount NUMERIC(12,2);
ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS sale_note TEXT;
ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS sale_effort JSONB;
CREATE INDEX IF NOT EXISTS idx_hotel_leads_converted_at ON hotel_leads(converted_at) WHERE converted_at IS NOT NULL;
