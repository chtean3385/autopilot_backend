-- Hotels/Leads Table
CREATE TABLE IF NOT EXISTS hotel_leads (
    id SERIAL PRIMARY KEY,
    hotel_name VARCHAR(255) NOT NULL,
    owner_name VARCHAR(255) NOT NULL,
    email VARCHAR(255),
    whatsapp_number VARCHAR(20) NOT NULL,
    city VARCHAR(100),
    phone VARCHAR(20),
    source VARCHAR(50) DEFAULT 'manual', -- 'google', 'directory', 'manual'
    business_category VARCHAR(100),
    estimated_rooms INT,
    channel VARCHAR(20) DEFAULT 'whatsapp', -- 'whatsapp', 'email', 'linkedin'
    website VARCHAR(500),
    email_status VARCHAR(30) DEFAULT 'unknown', -- unknown | found | verified | unverifiable | bounced | unsubscribed
    email_source VARCHAR(50), -- scraped | domain_list | import | hunter | snov | linkedin
    email_verify_attempts INT DEFAULT 0, -- hourly re-verification worker attempt counter (max 3)
    last_verify_attempt_at TIMESTAMP,
    email_verify_result VARCHAR(20), -- mails.so answer: deliverable|risky|unknown|undeliverable (migrate_email_verify_result.sql)
    email_verify_reason VARCHAR(60), -- mails.so reason, e.g. catch_all, invalid_domain
    research_attempts INT DEFAULT 0, -- workers/researchWorker.js retry counter (max RESEARCH_MAX_ATTEMPTS)
    last_research_attempt_at TIMESTAMP,
    status VARCHAR(50) DEFAULT 'new', -- 'new', 'interested', 'demo_qualified', 'responded', 'no_response'
    archived_at TIMESTAMP, -- inbox conversation archived (hidden from main list); NULL = not archived
    inbox_last_read_at TIMESTAMP, -- WhatsApp Inbox: stamped when the admin opens the thread, drives the unread badge
    email_last_read_at TIMESTAMP, -- Email Conversations: stamped when the admin opens the thread, drives the unread badge
    email_archived_at TIMESTAMP, -- Email Conversations archive: set on a "no"/not-interested reply or by hand; cleared when the lead writes again
    needs_attention BOOLEAN DEFAULT FALSE, -- flagged for a human's eyes; surfaced in the Inbox "Needs Attention" filter (does NOT by itself silence the AI)
    needs_attention_reason TEXT, -- why (e.g. "Asked for a callback", "Pricing question", "Qualified for demo")
    ai_paused BOOLEAN DEFAULT FALSE, -- a human explicitly took over (Inbox "Take over"); the AI stays silent until "Return to AI"
    last_inbound_at TIMESTAMP, -- last WhatsApp message FROM the lead; free-form replies are only allowed within 24h of it (migrate_last_inbound_at.sql)
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Lead Groups (used by both WhatsApp campaigns and email agent tasks to bundle scraped leads)
CREATE TABLE IF NOT EXISTS lead_groups (
    id SERIAL PRIMARY KEY,
    name VARCHAR(255) NOT NULL UNIQUE,
    description TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS lead_group_members (
    group_id INT REFERENCES lead_groups(id) ON DELETE CASCADE,
    lead_id INT REFERENCES hotel_leads(id) ON DELETE CASCADE,
    added_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (group_id, lead_id)
);

-- WhatsApp Templates Table
CREATE TABLE IF NOT EXISTS waba_templates (
    id SERIAL PRIMARY KEY,
    template_name VARCHAR(100) UNIQUE NOT NULL,
    template_category VARCHAR(50), -- 'MARKETING', 'ACCOUNT_UPDATE', 'UTILITY'
    body_text TEXT NOT NULL,
    parameters JSON, -- {"param1": "hotel_name", "param2": "owner_name"}
    footer_text VARCHAR(255),
    status VARCHAR(50) DEFAULT 'pending_approval', -- 'pending_approval', 'approved', 'rejected'
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    created_by VARCHAR(100),
    industry VARCHAR(100) -- NULL/'all' = generic; matched against hotel_leads.business_category for follow-up sends
);

-- Run-level lock for background jobs, so an overlapping cron tick can't reprocess the
-- same due leads twice. Stale locks (crash mid-run) self-heal after 10 minutes.
CREATE TABLE IF NOT EXISTS job_locks (
    job_name VARCHAR(100) PRIMARY KEY,
    locked_at TIMESTAMP NOT NULL
);

-- Campaigns Table
CREATE TABLE IF NOT EXISTS campaigns (
    id SERIAL PRIMARY KEY,
    campaign_name VARCHAR(255) NOT NULL,
    template_id INT REFERENCES waba_templates(id),
    description TEXT,
    target_city VARCHAR(100),
    target_type VARCHAR(20) DEFAULT 'city',
    group_id INT REFERENCES lead_groups(id),
    system_prompt TEXT,
    business_type VARCHAR(100),
    scheduled_start TIMESTAMP,
    scheduled_end TIMESTAMP,
    status VARCHAR(50) DEFAULT 'draft', -- 'draft', 'scheduled', 'active', 'paused', 'completed'
    total_leads INT DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    created_by VARCHAR(100)
);

-- Configurable AI sales agents. Product knowledge and sales behavior are scoped to
-- an agent so an ERP agent can never load a Hotel CRM knowledge base.
CREATE TABLE IF NOT EXISTS sales_agents (
    id SERIAL PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    industry VARCHAR(100),
    channel VARCHAR(20) NOT NULL DEFAULT 'whatsapp',
    system_prompt TEXT NOT NULL,
    sales_strategy TEXT,
    qualification_logic TEXT,
    demo_process TEXT,
    closing_strategy TEXT,
    product_knowledge TEXT,
    objection_handling TEXT,
    response_rules TEXT,
    active BOOLEAN NOT NULL DEFAULT TRUE,
    auto_generated BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS agent_id INT REFERENCES sales_agents(id);
CREATE TABLE IF NOT EXISTS agent_knowledge (
    id SERIAL PRIMARY KEY,
    agent_id INT NOT NULL REFERENCES sales_agents(id) ON DELETE CASCADE,
    title VARCHAR(255) NOT NULL,
    content TEXT NOT NULL,
    tags JSON DEFAULT '[]', stage_keys JSON DEFAULT '[]', intent_keys JSON DEFAULT '[]',
    priority INT DEFAULT 0, active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS agent_intent_rules (
    id SERIAL PRIMARY KEY, agent_id INT REFERENCES sales_agents(id) ON DELETE CASCADE,
    intent VARCHAR(80) NOT NULL, description TEXT, examples JSON DEFAULT '[]',
    priority INT DEFAULT 0, active BOOLEAN NOT NULL DEFAULT TRUE, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS agent_stage_rules (
    id SERIAL PRIMARY KEY, agent_id INT NOT NULL REFERENCES sales_agents(id) ON DELETE CASCADE,
    stage_key VARCHAR(80) NOT NULL, stage_name VARCHAR(255) NOT NULL, objective TEXT NOT NULL,
    stage_order INT NOT NULL, active BOOLEAN NOT NULL DEFAULT TRUE,
    UNIQUE(agent_id, stage_key), UNIQUE(agent_id, stage_order)
);
CREATE TABLE IF NOT EXISTS conversation_memories (
    id SERIAL PRIMARY KEY, lead_id INT NOT NULL REFERENCES hotel_leads(id) ON DELETE CASCADE,
    agent_id INT NOT NULL REFERENCES sales_agents(id) ON DELETE CASCADE,
    summary TEXT, current_stage VARCHAR(80), lead_score INT DEFAULT 0,
    pain_points JSON DEFAULT '[]', interested_features JSON DEFAULT '[]', decision_maker VARCHAR(255),
    objections JSON DEFAULT '[]', budget VARCHAR(255), timeline VARCHAR(255), next_objective TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(lead_id, agent_id)
);

-- Outreach Logs (Tracking)
CREATE TABLE IF NOT EXISTS outreach_logs (
    id SERIAL PRIMARY KEY,
    lead_id INT REFERENCES hotel_leads(id) ON DELETE CASCADE,
    campaign_id INT REFERENCES campaigns(id),
    template_id INT REFERENCES waba_templates(id),
    message_type VARCHAR(50), -- 'template', 'text'
    waba_message_id VARCHAR(255), -- From WhatsApp API
    sent_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    delivered_at TIMESTAMP,
    read_at TIMESTAMP,
    response_received BOOLEAN DEFAULT FALSE,
    response_text TEXT,
    response_received_at TIMESTAMP,
    qualified_for_demo BOOLEAN DEFAULT FALSE,
    lead_status_after VARCHAR(50), -- 'interested', 'demo_qualified', etc
    is_auto_reply BOOLEAN DEFAULT FALSE, -- response_text was the business's own WhatsApp auto-responder, not a human
    error_message TEXT
);

-- Webhook idempotency — one row per inbound WhatsApp message id already processed,
-- so a Meta webhook redelivery can't trigger a second agent reply.
CREATE TABLE IF NOT EXISTS processed_wa_messages (
    wa_message_id VARCHAR(255) PRIMARY KEY,
    processed_at TIMESTAMP DEFAULT NOW()
);

-- Demo Bookings Table
CREATE TABLE IF NOT EXISTS demo_bookings (
    id SERIAL PRIMARY KEY,
    lead_id INT REFERENCES hotel_leads(id),
    campaign_id INT REFERENCES campaigns(id),
    demo_scheduled_at TIMESTAMP,
    demo_status VARCHAR(50) DEFAULT 'scheduled', -- 'scheduled', 'completed', 'no_show', 'cancelled'
    feedback TEXT,
    conversion_status VARCHAR(50), -- 'interested', 'not_interested', 'pending'
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Analytics/Dashboard Summary Table
CREATE TABLE IF NOT EXISTS daily_analytics (
    id SERIAL PRIMARY KEY,
    campaign_id INT REFERENCES campaigns(id),
    date DATE,
    total_sent INT DEFAULT 0,
    total_delivered INT DEFAULT 0,
    total_read INT DEFAULT 0,
    total_responses INT DEFAULT 0,
    demo_qualified INT DEFAULT 0,
    conversion_rate DECIMAL(5, 2),
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Email sending identities (multi-domain, multi-provider)
CREATE TABLE IF NOT EXISTS email_senders (
    id SERIAL PRIMARY KEY,
    label VARCHAR(100) NOT NULL,
    provider VARCHAR(20) NOT NULL DEFAULT 'brevo', -- 'brevo', 'smtp'
    api_key VARCHAR(255),
    smtp_config JSON,
    from_name VARCHAR(255),
    from_email VARCHAR(255) NOT NULL,
    sending_domain VARCHAR(255),
    daily_cap INT DEFAULT 20,
    warmup_started_at TIMESTAMP,
    sent_today INT DEFAULT 0,
    last_reset_date DATE,
    imap_config JSON,
    status VARCHAR(20) DEFAULT 'active', -- 'active', 'paused', 'burned'
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Follow-up cadence definitions
CREATE TABLE IF NOT EXISTS sequences (
    id SERIAL PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    channel VARCHAR(20) DEFAULT 'email',
    initial_gaps JSON, -- e.g. [1,2,3] days between first follow-ups
    recurring_interval_days INT DEFAULT 7, -- e.g. 7 (weekly) or 3 (twice a week)
    daily_send_limit INT DEFAULT 20,
    sent_today INT DEFAULT 0,
    last_reset_date DATE,
    active BOOLEAN DEFAULT TRUE,
    agent_id INT REFERENCES sales_agents(id),
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Agent Tasks Table (both channels: WhatsApp uses template_id/campaign_id, email uses sequence_id/group_id)
CREATE TABLE IF NOT EXISTS agent_tasks (
  id SERIAL PRIMARY KEY,
  instruction TEXT NOT NULL,
  city VARCHAR(100),
  lead_count INTEGER DEFAULT 20,
  template_id INTEGER REFERENCES waba_templates(id),
  status VARCHAR(50) DEFAULT 'pending',
  run_at TIMESTAMP DEFAULT NOW(),
  started_at TIMESTAMP,
  completed_at TIMESTAMP,
  leads_scraped INTEGER DEFAULT 0,
  leads_saved INTEGER DEFAULT 0,
  messages_sent INTEGER DEFAULT 0,
  campaign_id INTEGER REFERENCES campaigns(id),
  error_message TEXT,
  channel VARCHAR(20) DEFAULT 'whatsapp',
  sequence_id INTEGER REFERENCES sequences(id),
  group_id INTEGER REFERENCES lead_groups(id),
  emails_found INTEGER DEFAULT 0,
  emails_verified INTEGER DEFAULT 0,
  leads_enrolled INTEGER DEFAULT 0,
  parsed_params JSON,
  clarification_questions JSON,
  clarification_answers JSON,
  refined_instruction TEXT,
  refinement_note TEXT,
  system_prompt TEXT,
  agent_id INT REFERENCES sales_agents(id),
  created_at TIMESTAMP DEFAULT NOW()
);

-- Per-lead progress through a sequence
CREATE TABLE IF NOT EXISTS lead_sequences (
    id SERIAL PRIMARY KEY,
    lead_id INT REFERENCES hotel_leads(id) ON DELETE CASCADE,
    sequence_id INT REFERENCES sequences(id) ON DELETE CASCADE,
    sender_id INT REFERENCES email_senders(id),
    current_step INT DEFAULT 0,
    next_run_at TIMESTAMP,
    status VARCHAR(30) DEFAULT 'active', -- 'active', 'paused', 'waiting_estimate', 'dead'
    paused_reason TEXT,
    send_fail_count INT DEFAULT 0, -- consecutive send failures; capped retry before giving up (sequenceEmailWorker.js)
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Sent/received email history
CREATE TABLE IF NOT EXISTS email_logs (
    id SERIAL PRIMARY KEY,
    lead_id INT REFERENCES hotel_leads(id) ON DELETE CASCADE,
    sender_id INT REFERENCES email_senders(id),
    sequence_id INT REFERENCES sequences(id),
    direction VARCHAR(5) NOT NULL, -- 'out', 'in'
    subject VARCHAR(500),
    body TEXT,
    provider_message_id VARCHAR(255),
    tracking_token VARCHAR(64), -- self-hosted open/click pixel+redirect token (routes/tracking.js)
    sent_at TIMESTAMP,
    delivered_at TIMESTAMP,
    opened_at TIMESTAMP, -- first-open timestamp only; open_count below tracks repeat opens
    open_count INT DEFAULT 0,
    last_opened_at TIMESTAMP,
    clicked_at TIMESTAMP,
    bounced_at TIMESTAMP,
    error TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_email_logs_tracking_token ON email_logs(tracking_token);

-- Agent decision log (visible in Analytics)
CREATE TABLE IF NOT EXISTS agent_actions (
    id SERIAL PRIMARY KEY,
    lead_id INT REFERENCES hotel_leads(id) ON DELETE CASCADE,
    action VARCHAR(50) NOT NULL,
    -- reply_analyzed | draft_created | draft_scored | draft_sent |
    -- draft_queued_human | portfolio_sent | estimate_flagged | sequence_stopped ...
    detail JSON,
    draft_text TEXT,
    score INT,
    decision VARCHAR(30),
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Human-in-the-loop queue (estimates, low-score replies, future linkedin_comment)
CREATE TABLE IF NOT EXISTS pending_approvals (
    id SERIAL PRIMARY KEY,
    type VARCHAR(30) NOT NULL, -- 'estimate', 'low_score_reply', 'linkedin_comment'
    lead_id INT REFERENCES hotel_leads(id) ON DELETE CASCADE,
    payload JSON,
    status VARCHAR(20) DEFAULT 'pending', -- 'pending', 'approved', 'rejected'
    note TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    decided_at TIMESTAMP
);

-- Owner-approved estimates sent to leads
CREATE TABLE IF NOT EXISTS estimates (
    id SERIAL PRIMARY KEY,
    lead_id INT REFERENCES hotel_leads(id) ON DELETE CASCADE,
    approval_id INT REFERENCES pending_approvals(id),
    line_items JSON,
    total DECIMAL(10, 2),
    html TEXT,
    status VARCHAR(20) DEFAULT 'draft', -- 'draft', 'approved', 'sent'
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Portfolio links for auto-reply (website scrape cache + bulk-added projects)
CREATE TABLE IF NOT EXISTS portfolio_items (
    id SERIAL PRIMARY KEY,
    title VARCHAR(255) NOT NULL,
    url VARCHAR(500),
    description TEXT,
    tags VARCHAR(255),
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Emails that must never enter a sequence (unsubscribed/bounced)
CREATE TABLE IF NOT EXISTS suppression_list (
    email VARCHAR(255) PRIMARY KEY,
    reason VARCHAR(100),
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Few-shot examples + corrections + weekly insights for drafting prompts
CREATE TABLE IF NOT EXISTS playbook_examples (
    id SERIAL PRIMARY KEY,
    kind VARCHAR(20) NOT NULL, -- 'few_shot', 'insight', 'correction'
    context TEXT,
    example TEXT,
    source_lead_id INT REFERENCES hotel_leads(id),
    active BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Cached per-lead company research (one GPT-5.5 call, researchCompany() in leadResearchService.js) —
-- email drafting, reply QA, and intent classification stay on gpt-4o-mini elsewhere and just read this.
CREATE TABLE IF NOT EXISTS lead_research (
  id SERIAL PRIMARY KEY,
  lead_id INT REFERENCES hotel_leads(id) ON DELETE CASCADE,
  company JSON,
  summary TEXT,
  business JSON,
  technology JSON,
  pain_points JSON,
  recommended_services JSON,
  opportunity_score JSON,
  email_angles JSON,
  decision_makers JSON,
  confidence INT,
  confidence_breakdown JSON,
  schema_version INT DEFAULT 1,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_lead_research_lead_id ON lead_research(lead_id);

-- Append-only history of every researchCompany() run (lead_research keeps only the current one;
-- see migrate_lead_research_v3.sql). Never updated or pruned.
CREATE TABLE IF NOT EXISTS lead_research_versions (
  id SERIAL PRIMARY KEY,
  lead_id INT REFERENCES hotel_leads(id) ON DELETE CASCADE,
  version INT NOT NULL,
  company JSON,
  summary TEXT,
  business JSON,
  technology JSON,
  pain_points JSON,
  recommended_services JSON,
  opportunity_score JSON,
  email_angles JSON,
  decision_makers JSON,
  confidence INT,
  confidence_breakdown JSON,
  schema_version INT DEFAULT 2,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_lead_research_versions_lead_version ON lead_research_versions(lead_id, version);
CREATE INDEX IF NOT EXISTS idx_lead_research_versions_lead_created ON lead_research_versions(lead_id, created_at DESC);

-- Third Sprint: Proposal Generator. One AI-generated sales proposal per lead (regenerable cache,
-- same pattern as lead_research), grounded in that lead's lead_research row. See proposalService.js.
CREATE TABLE IF NOT EXISTS proposals (
  id SERIAL PRIMARY KEY,
  lead_id INT REFERENCES hotel_leads(id) ON DELETE CASCADE,
  proposal JSON,
  timeline JSON,
  quotation JSON,
  architecture JSON,
  current_vs_future JSON,
  roi JSON,
  status VARCHAR(20) DEFAULT 'draft', -- 'draft', 'sent'
  sent_at TIMESTAMP,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_proposals_lead_id ON proposals(lead_id);

-- Per-call GPT usage/billing log (utils/aiUsage.js trackedCompletion). lead_id is
-- ON DELETE SET NULL — billing history survives lead deletion, unlike agent_actions.
CREATE TABLE IF NOT EXISTS ai_usage_logs (
  id SERIAL PRIMARY KEY,
  lead_id INT REFERENCES hotel_leads(id) ON DELETE SET NULL,
  purpose VARCHAR(50) NOT NULL,
  model VARCHAR(80),
  prompt_tokens INT,
  completion_tokens INT,
  total_tokens INT,
  cost_usd NUMERIC(12,6),
  duration_ms INT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_ai_usage_logs_created ON ai_usage_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_usage_logs_purpose ON ai_usage_logs(purpose, created_at DESC);

-- Tracks the last run of each background scheduler/worker job (WhatsApp follow-ups,
-- email sequence worker, ...) so the UI can show "last ran: X" and prove a Render-sleep
-- window didn't silently swallow a scheduled run.
CREATE TABLE IF NOT EXISTS scheduler_status (
    job_name VARCHAR(50) PRIMARY KEY,
    last_ran_at TIMESTAMP,
    last_trigger VARCHAR(20),
    last_summary JSON,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Indexes for performance
CREATE INDEX IF NOT EXISTS idx_leads_city ON hotel_leads(city);
CREATE INDEX IF NOT EXISTS idx_leads_status ON hotel_leads(status);
CREATE INDEX IF NOT EXISTS idx_leads_channel ON hotel_leads(channel);
CREATE INDEX IF NOT EXISTS idx_leads_needs_attention ON hotel_leads(needs_attention) WHERE needs_attention = TRUE;
CREATE INDEX IF NOT EXISTS idx_outreach_lead ON outreach_logs(lead_id);
CREATE INDEX IF NOT EXISTS idx_outreach_campaign ON outreach_logs(campaign_id);
CREATE INDEX IF NOT EXISTS idx_outreach_sent_at ON outreach_logs(sent_at);
CREATE INDEX IF NOT EXISTS idx_template_status ON waba_templates(status);
CREATE INDEX IF NOT EXISTS idx_senders_status ON email_senders(status);
CREATE INDEX IF NOT EXISTS idx_lead_sequences_lead ON lead_sequences(lead_id);
CREATE INDEX IF NOT EXISTS idx_lead_sequences_sender ON lead_sequences(sender_id);
CREATE INDEX IF NOT EXISTS idx_lead_sequences_status ON lead_sequences(status);
CREATE INDEX IF NOT EXISTS idx_email_logs_lead ON email_logs(lead_id);
CREATE INDEX IF NOT EXISTS idx_email_logs_sender ON email_logs(sender_id);
CREATE INDEX IF NOT EXISTS idx_email_logs_provider_message_id ON email_logs(provider_message_id);
CREATE INDEX IF NOT EXISTS idx_agent_actions_lead ON agent_actions(lead_id);
CREATE INDEX IF NOT EXISTS idx_pending_approvals_lead ON pending_approvals(lead_id);
CREATE INDEX IF NOT EXISTS idx_pending_approvals_status ON pending_approvals(status);
CREATE INDEX IF NOT EXISTS idx_estimates_lead ON estimates(lead_id);
CREATE INDEX IF NOT EXISTS idx_estimates_status ON estimates(status);
CREATE INDEX IF NOT EXISTS idx_playbook_examples_lead ON playbook_examples(source_lead_id);

-- Caches Google Place Details responses by place_id so re-scraping the same city+type
-- doesn't re-pay for Details lookups on places already resolved in a prior run.
CREATE TABLE IF NOT EXISTS google_places_details_cache (
    place_id VARCHAR(255) PRIMARY KEY,
    name TEXT,
    formatted_phone_number TEXT,
    international_phone_number TEXT,
    website TEXT,
    cached_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Directory outreach step 1 (database/migrate_directory_sources.sql)
CREATE TABLE IF NOT EXISTS directory_sources (
    id SERIAL PRIMARY KEY,
    url TEXT NOT NULL UNIQUE,
    name VARCHAR(255),
    niche VARCHAR(100),
    city VARCHAR(100),
    status VARCHAR(20) NOT NULL DEFAULT 'suggested',
    suggested_by VARCHAR(20) NOT NULL DEFAULT 'manual',
    notes TEXT,
    robots_ok BOOLEAN,
    pages_total INT NOT NULL DEFAULT 0,
    pages_done INT NOT NULL DEFAULT 0,
    entries_found INT NOT NULL DEFAULT 0,
    last_crawled_at TIMESTAMP,
    last_error TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS directory_crawl_pages (
    id SERIAL PRIMARY KEY,
    source_id INT NOT NULL REFERENCES directory_sources(id) ON DELETE CASCADE,
    url TEXT NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'pending',
    members_found INT NOT NULL DEFAULT 0,
    error TEXT,
    fetched_at TIMESTAMP,
    UNIQUE (source_id, url)
);
CREATE TABLE IF NOT EXISTS directory_entries (
    id SERIAL PRIMARY KEY,
    source_id INT NOT NULL REFERENCES directory_sources(id) ON DELETE CASCADE,
    page_url TEXT,
    company VARCHAR(255) NOT NULL,
    contact_person VARCHAR(255),
    contacts JSON DEFAULT '[]',
    phone_raw VARCHAR(100),
    phone_e164 VARCHAR(20),
    email VARCHAR(255),
    website VARCHAR(500),
    address TEXT,
    category VARCHAR(255),
    products TEXT,
    city VARCHAR(100),
    lead_id INT REFERENCES hotel_leads(id) ON DELETE SET NULL,
    skip_reason VARCHAR(50),
    promoted_at TIMESTAMP,
    imported_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_directory_entries_source_company ON directory_entries(source_id, LOWER(company));
CREATE INDEX IF NOT EXISTS idx_directory_entries_lead ON directory_entries(lead_id);
CREATE INDEX IF NOT EXISTS idx_directory_entries_phone ON directory_entries(phone_e164);
CREATE INDEX IF NOT EXISTS idx_directory_crawl_pages_status ON directory_crawl_pages(source_id, status);
CREATE INDEX IF NOT EXISTS idx_directory_sources_status ON directory_sources(status);
ALTER TABLE directory_crawl_pages ADD COLUMN IF NOT EXISTS depth INT; -- NULL = sitemap page (not expanded); 0..N = link depth in no-sitemap mode

-- Directory outreach step 2 (database/migrate_directory_promotion.sql)
ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS cadence_managed BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS idx_leads_whatsapp_number ON hotel_leads(whatsapp_number);
CREATE INDEX IF NOT EXISTS idx_leads_cadence_managed ON hotel_leads(cadence_managed) WHERE cadence_managed = TRUE;
-- Resort CRM pipeline (database/migrate_resort_crm_pipeline.sql): pipeline leads are contacted only by their own worker.
ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS pipeline VARCHAR(30);
ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS ad_form JSONB;
CREATE INDEX IF NOT EXISTS idx_leads_pipeline ON hotel_leads(pipeline) WHERE pipeline IS NOT NULL;
-- Task 6: per-lead pipeline state. Touches = WhatsApp templates sent (intro → follow-up → last), then
-- 'no_response'. Any reply → 'replied' (the Dream Stay agent owns the chat); a demo date/time agreed in
-- chat → 'demo_booked' with demo_slot (as agreed, e.g. "Thu 16 Oct, 4 pm").
CREATE TABLE IF NOT EXISTS resort_pipeline (
    lead_id INT PRIMARY KEY REFERENCES hotel_leads(id) ON DELETE CASCADE,
    status VARCHAR(20) NOT NULL DEFAULT 'active', -- active | replied | demo_booked | no_response | stopped | failed
    touches INT NOT NULL DEFAULT 0,
    next_touch_at TIMESTAMP,
    last_touch_at TIMESTAMP,
    last_template VARCHAR(100),
    demo_slot TEXT,
    demo_at TIMESTAMP,
    stop_reason TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_resort_pipeline_due ON resort_pipeline(status, next_touch_at);
ALTER TABLE resort_pipeline ADD COLUMN IF NOT EXISTS queued BOOLEAN NOT NULL DEFAULT FALSE; -- one-click send queue
ALTER TABLE resort_pipeline ADD COLUMN IF NOT EXISTS intro_template_id INT; -- owner-picked first-touch template (Past enquiry sends)
ALTER TABLE directory_sources ADD COLUMN IF NOT EXISTS category_filter TEXT;
-- Directory crawl pacing (database/migrate_directory_crawl_pacing.sql): per-site rest + block cool-down.
ALTER TABLE directory_sources ADD COLUMN IF NOT EXISTS cooldown_until TIMESTAMP;
ALTER TABLE directory_sources ADD COLUMN IF NOT EXISTS block_count INT NOT NULL DEFAULT 0;

-- Directory outreach steps 3+5 (database/migrate_directory_cadence.sql)
CREATE TABLE IF NOT EXISTS lead_cadence (
    lead_id INT PRIMARY KEY REFERENCES hotel_leads(id) ON DELETE CASCADE,
    current_channel VARCHAR(10),
    first_channel VARCHAR(10),
    cycle_start_channel VARCHAR(10),
    wa_unusable BOOLEAN NOT NULL DEFAULT FALSE,
    touches_on_channel INT NOT NULL DEFAULT 0,
    total_touches INT NOT NULL DEFAULT 0,
    cycle INT NOT NULL DEFAULT 1,
    status VARCHAR(20) NOT NULL DEFAULT 'active',
    next_touch_at TIMESTAMP,
    last_touch_at TIMESTAMP,
    last_channel VARCHAR(10),
    stop_reason VARCHAR(80),
    started_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_lead_cadence_due ON lead_cadence(status, next_touch_at);

-- Directory outreach step 4 (database/migrate_directory_templates.sql)
ALTER TABLE waba_templates ADD COLUMN IF NOT EXISTS auto_generated BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE waba_templates ADD COLUMN IF NOT EXISTS rejection_reason TEXT;
-- Template groups: one message idea (angle) written as 2-3 variants. A lead never gets two variants
-- of the same group; sends rotate across variants. quality_score = the AI reviewer's 0-5 score.
ALTER TABLE waba_templates ADD COLUMN IF NOT EXISTS template_group VARCHAR(80);
ALTER TABLE waba_templates ADD COLUMN IF NOT EXISTS variant INT;
ALTER TABLE waba_templates ADD COLUMN IF NOT EXISTS quality_score NUMERIC(2,1);
ALTER TABLE waba_templates ADD COLUMN IF NOT EXISTS quality_note TEXT;
-- The niche of the directory a lead came from — picks that niche's WhatsApp templates.
ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS niche VARCHAR(100);
ALTER TABLE waba_templates ADD COLUMN IF NOT EXISTS submitted_at TIMESTAMP;
-- Template buttons (migrate_template_buttons.sql): [{type: QUICK_REPLY|URL|PHONE_NUMBER, text, url?, phone_number?}]
ALTER TABLE waba_templates ADD COLUMN IF NOT EXISTS buttons JSON;
-- Lead completeness score + website email backfill (migrate_lead_scoring.sql)
ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS lead_score INT NOT NULL DEFAULT 0;
ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS lead_tier VARCHAR(10) NOT NULL DEFAULT 'cold';
ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS address TEXT;
ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS email_lookup_attempts INT NOT NULL DEFAULT 0;
ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS last_email_lookup_at TIMESTAMP;
CREATE INDEX IF NOT EXISTS idx_leads_score ON hotel_leads(lead_score DESC);
-- Per-mailbox email signature (migrate_sender_signature.sql)
ALTER TABLE email_senders ADD COLUMN IF NOT EXISTS signature TEXT;
-- Auto-enroll + "why is this lead waiting" (database/migrate_auto_enroll_and_wait_reason.sql)
ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS enroll_sequence_id INT REFERENCES sequences(id) ON DELETE SET NULL;
ALTER TABLE lead_cadence ADD COLUMN IF NOT EXISTS last_wait_reason VARCHAR(40);

-- Website contact-form leads (database/migrate_website_form.sql)
ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS website_form JSONB;
ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS website_form_at TIMESTAMP;

-- Call list: directory leads WhatsApp can't reach and with no usable email (database/migrate_call_list.sql)
ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS call_needed_at TIMESTAMP;
ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS call_reason TEXT;
ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS call_done_at TIMESTAMP;
CREATE INDEX IF NOT EXISTS idx_leads_call_needed ON hotel_leads(call_needed_at) WHERE call_done_at IS NULL;

-- Opportunity Hunter: WhatsApp group/channel posts → freelance/project email applications (database/migrate_opportunity_hunter.sql)
CREATE TABLE IF NOT EXISTS opportunity_sources (
    id SERIAL PRIMARY KEY,
    link TEXT NOT NULL UNIQUE,
    kind VARCHAR(10) NOT NULL,                       -- group | channel
    invite_code TEXT,
    jid TEXT,                                        -- 123@g.us | 123@newsletter, set once joined
    name TEXT,
    active BOOLEAN NOT NULL DEFAULT TRUE,
    status VARCHAR(20) NOT NULL DEFAULT 'pending',   -- pending | joined | error
    error TEXT,
    last_message_at TIMESTAMP,
    last_polled_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_opp_sources_jid ON opportunity_sources(jid);

CREATE TABLE IF NOT EXISTS opportunity_messages (
    id SERIAL PRIMARY KEY,
    source_id INT REFERENCES opportunity_sources(id) ON DELETE SET NULL,
    chat_jid TEXT,
    wa_message_id TEXT,
    sender TEXT,
    text TEXT NOT NULL,
    text_hash VARCHAR(64) NOT NULL,
    received_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    status VARCHAR(20) NOT NULL DEFAULT 'pending',   -- pending | filtered_out | duplicate | analyzed | error
    attempts INT NOT NULL DEFAULT 0,
    error TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_opp_messages_wa ON opportunity_messages(chat_jid, wa_message_id);
CREATE INDEX IF NOT EXISTS idx_opp_messages_status ON opportunity_messages(status);

CREATE TABLE IF NOT EXISTS opportunities (
    id SERIAL PRIMARY KEY,
    message_id INT REFERENCES opportunity_messages(id) ON DELETE SET NULL,
    text_hash VARCHAR(64) NOT NULL UNIQUE,           -- same post forwarded to many groups = one opportunity
    source_name TEXT,
    post_text TEXT NOT NULL,
    title TEXT,
    engagement_type VARCHAR(30),                     -- freelance | project | staff_augmentation | job_vacancy | not_opportunity | unclear
    decision VARCHAR(10),                            -- email | manual | skip
    skip_reason TEXT,
    score INT,
    score_breakdown JSONB,
    explicit JSONB,
    inferred JSONB,
    unknown JSONB,
    email TEXT,
    phone TEXT,
    status VARCHAR(20) NOT NULL DEFAULT 'draft',     -- draft | sending | sent | failed | replied | manual | manual_sent | skipped | rejected
    draft_subject TEXT,
    draft_body TEXT,
    draft_warning TEXT,                              -- e.g. draft mentions a price → never auto-sent
    wa_draft TEXT,
    lead_id INT REFERENCES hotel_leads(id) ON DELETE SET NULL,
    sender_id INT,
    sent_at TIMESTAMP,
    error TEXT,
    replied_at TIMESTAMP,
    wa_sent_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_opportunities_status ON opportunities(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_opportunities_lead ON opportunities(lead_id);

-- "Sale done" button (migrate_sale_done.sql)
ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS converted_at TIMESTAMP;
ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS sale_amount NUMERIC(12,2);
ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS sale_note TEXT;
ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS sale_effort JSONB;
CREATE INDEX IF NOT EXISTS idx_hotel_leads_converted_at ON hotel_leads(converted_at) WHERE converted_at IS NOT NULL;

-- Reach-out job (migrate_reach_out.sql)
ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS reach_queued_at TIMESTAMP;
ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS reach_channel VARCHAR(10);
ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS reach_attempts INT NOT NULL DEFAULT 0;
ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS reach_last_try_at TIMESTAMP;
ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS reach_result VARCHAR(20);
ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS reach_error TEXT;
ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS reach_done_at TIMESTAMP;
CREATE INDEX IF NOT EXISTS idx_hotel_leads_reach_queue ON hotel_leads(reach_channel, lead_score DESC) WHERE reach_queued_at IS NOT NULL AND reach_done_at IS NULL;
