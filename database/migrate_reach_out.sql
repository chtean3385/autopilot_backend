-- Reach-out job (services/reachOutService.js): every lead not contacted / contacted with nothing
-- scheduled is queued once with a channel, then emailed (sequence) or sent one WhatsApp template.
ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS reach_queued_at TIMESTAMP;
ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS reach_channel VARCHAR(10);
ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS reach_attempts INT NOT NULL DEFAULT 0;
ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS reach_last_try_at TIMESTAMP;
ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS reach_result VARCHAR(20);
ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS reach_error TEXT;
ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS reach_done_at TIMESTAMP;
CREATE INDEX IF NOT EXISTS idx_hotel_leads_reach_queue ON hotel_leads(reach_channel, lead_score DESC) WHERE reach_queued_at IS NOT NULL AND reach_done_at IS NULL;
