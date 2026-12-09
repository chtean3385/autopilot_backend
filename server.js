const express = require('express');
const cors = require('cors');
require('dotenv').config();

const pool = require('./config/db');

// Auto-create all tables on startup
async function initDB() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS hotel_leads (
      id SERIAL PRIMARY KEY,
      hotel_name VARCHAR(255) NOT NULL,
      owner_name VARCHAR(255) NOT NULL,
      email VARCHAR(255),
      whatsapp_number VARCHAR(20) NOT NULL,
      city VARCHAR(100),
      phone VARCHAR(20),
      source VARCHAR(50) DEFAULT 'manual',
      business_category VARCHAR(100),
      estimated_rooms INT,
      status VARCHAR(50) DEFAULT 'new',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS waba_templates (
      id SERIAL PRIMARY KEY,
      template_name VARCHAR(100) UNIQUE NOT NULL,
      template_category VARCHAR(50),
      body_text TEXT NOT NULL,
      parameters JSON,
      footer_text VARCHAR(255),
      status VARCHAR(50) DEFAULT 'pending_approval',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      created_by VARCHAR(100)
    );
    ALTER TABLE waba_templates ADD COLUMN IF NOT EXISTS examples JSON;
    ALTER TABLE waba_templates ADD COLUMN IF NOT EXISTS meta_template_id VARCHAR(100);
    ALTER TABLE waba_templates ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP;
    ALTER TABLE waba_templates ADD COLUMN IF NOT EXISTS header_image_url VARCHAR(500);
    ALTER TABLE waba_templates ADD COLUMN IF NOT EXISTS parameter_mapping JSON;
    ALTER TABLE waba_templates ADD COLUMN IF NOT EXISTS industry VARCHAR(100);
    ALTER TABLE outreach_logs ADD COLUMN IF NOT EXISTS message_text TEXT;
    ALTER TABLE outreach_logs ADD COLUMN IF NOT EXISTS is_auto_reply BOOLEAN DEFAULT FALSE;
    ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS archived_at TIMESTAMP;
    ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS needs_attention BOOLEAN DEFAULT FALSE;
    ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS needs_attention_reason TEXT;
    -- ai_paused: a human explicitly took the lead over (Inbox "Take over"). Distinct from
    -- needs_attention — a lead can be flagged for a human's eyes while the AI keeps replying
    -- so the customer is never left waiting; only ai_paused actually silences the bot.
    ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS ai_paused BOOLEAN DEFAULT FALSE;
    CREATE INDEX IF NOT EXISTS idx_leads_needs_attention ON hotel_leads(needs_attention) WHERE needs_attention = TRUE;
    -- Webhook idempotency: Meta redelivers a webhook on any non-200/timeout. Without this a
    -- redelivery re-runs the agent and double-replies to the lead.
    CREATE TABLE IF NOT EXISTS processed_wa_messages (
      wa_message_id VARCHAR(255) PRIMARY KEY,
      processed_at TIMESTAMP DEFAULT NOW()
    );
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
    ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS group_id INT REFERENCES lead_groups(id);
    ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS target_type VARCHAR(20) DEFAULT 'city';
    ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS target_lead_status VARCHAR(50) DEFAULT 'new';
    CREATE TABLE IF NOT EXISTS campaigns (
      id SERIAL PRIMARY KEY,
      campaign_name VARCHAR(255) NOT NULL,
      template_id INT REFERENCES waba_templates(id),
      description TEXT,
      target_city VARCHAR(100),
      target_type VARCHAR(50),
      scheduled_start TIMESTAMP,
      scheduled_end TIMESTAMP,
      status VARCHAR(50) DEFAULT 'draft',
      total_leads INT DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      created_by VARCHAR(100)
    );
    CREATE TABLE IF NOT EXISTS outreach_logs (
      id SERIAL PRIMARY KEY,
      lead_id INT REFERENCES hotel_leads(id) ON DELETE CASCADE,
      campaign_id INT REFERENCES campaigns(id),
      template_id INT REFERENCES waba_templates(id),
      message_type VARCHAR(50),
      waba_message_id VARCHAR(255),
      sent_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      delivered_at TIMESTAMP,
      read_at TIMESTAMP,
      response_received BOOLEAN DEFAULT FALSE,
      response_text TEXT,
      response_received_at TIMESTAMP,
      qualified_for_demo BOOLEAN DEFAULT FALSE,
      lead_status_after VARCHAR(50),
      error_message TEXT
    );
    CREATE TABLE IF NOT EXISTS demo_bookings (
      id SERIAL PRIMARY KEY,
      lead_id INT REFERENCES hotel_leads(id),
      campaign_id INT REFERENCES campaigns(id),
      demo_scheduled_at TIMESTAMP,
      demo_status VARCHAR(50) DEFAULT 'scheduled',
      feedback TEXT,
      conversion_status VARCHAR(50),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS daily_analytics (
      id SERIAL PRIMARY KEY,
      campaign_id INT REFERENCES campaigns(id),
      date DATE,
      total_sent INT DEFAULT 0,
      total_delivered INT DEFAULT 0,
      total_read INT DEFAULT 0,
      total_responses INT DEFAULT 0,
      demo_qualified INT DEFAULT 0,
      conversion_rate DECIMAL(5,2),
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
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
      created_at TIMESTAMP DEFAULT NOW()
    );
    ALTER TABLE agent_tasks ADD COLUMN IF NOT EXISTS parsed_params JSON;
    ALTER TABLE agent_tasks ADD COLUMN IF NOT EXISTS clarification_questions JSON;
    ALTER TABLE agent_tasks ADD COLUMN IF NOT EXISTS clarification_answers JSON;
    ALTER TABLE agent_tasks ADD COLUMN IF NOT EXISTS refined_instruction TEXT;
    ALTER TABLE agent_tasks ADD COLUMN IF NOT EXISTS refinement_note TEXT;
    ALTER TABLE agent_tasks ADD COLUMN IF NOT EXISTS system_prompt TEXT;
    ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS system_prompt TEXT;
    ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS business_type VARCHAR(100);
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
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    ALTER TABLE sales_agents ADD COLUMN IF NOT EXISTS product_knowledge TEXT;
    ALTER TABLE sales_agents ADD COLUMN IF NOT EXISTS objection_handling TEXT;
    ALTER TABLE sales_agents ADD COLUMN IF NOT EXISTS response_rules TEXT;
    -- Marks agents auto-created by resolveAgent's migration fallback (salesAgentService.js)
    -- when a campaign has a system_prompt but no agent_id — a blank one-off, not a real
    -- Sales Agent the user configured. Lets the no-lineage fallback in resolveAgent skip
    -- these and prefer a real hand-built agent instead.
    ALTER TABLE sales_agents ADD COLUMN IF NOT EXISTS auto_generated BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS agent_id INT REFERENCES sales_agents(id);
    ALTER TABLE agent_tasks ADD COLUMN IF NOT EXISTS agent_id INT REFERENCES sales_agents(id);
    CREATE TABLE IF NOT EXISTS agent_knowledge (
      id SERIAL PRIMARY KEY,
      agent_id INT NOT NULL REFERENCES sales_agents(id) ON DELETE CASCADE,
      title VARCHAR(255) NOT NULL,
      content TEXT NOT NULL,
      tags JSON DEFAULT '[]',
      stage_keys JSON DEFAULT '[]',
      intent_keys JSON DEFAULT '[]',
      priority INT DEFAULT 0,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS agent_intent_rules (
      id SERIAL PRIMARY KEY,
      agent_id INT REFERENCES sales_agents(id) ON DELETE CASCADE,
      intent VARCHAR(80) NOT NULL,
      description TEXT,
      examples JSON DEFAULT '[]',
      priority INT DEFAULT 0,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS agent_stage_rules (
      id SERIAL PRIMARY KEY,
      agent_id INT NOT NULL REFERENCES sales_agents(id) ON DELETE CASCADE,
      stage_key VARCHAR(80) NOT NULL,
      stage_name VARCHAR(255) NOT NULL,
      objective TEXT NOT NULL,
      stage_order INT NOT NULL,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      UNIQUE(agent_id, stage_key),
      UNIQUE(agent_id, stage_order)
    );
    CREATE TABLE IF NOT EXISTS conversation_memories (
      id SERIAL PRIMARY KEY,
      lead_id INT NOT NULL REFERENCES hotel_leads(id) ON DELETE CASCADE,
      agent_id INT NOT NULL REFERENCES sales_agents(id) ON DELETE CASCADE,
      summary TEXT,
      current_stage VARCHAR(80),
      lead_score INT DEFAULT 0,
      pain_points JSON DEFAULT '[]',
      interested_features JSON DEFAULT '[]',
      decision_maker VARCHAR(255),
      objections JSON DEFAULT '[]',
      budget VARCHAR(255),
      timeline VARCHAR(255),
      next_objective TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(lead_id, agent_id)
    );
    CREATE INDEX IF NOT EXISTS idx_campaign_agent ON campaigns(agent_id);
    CREATE INDEX IF NOT EXISTS idx_agent_knowledge_scope ON agent_knowledge(agent_id, active, priority DESC);
    CREATE INDEX IF NOT EXISTS idx_conversation_memories_lead ON conversation_memories(lead_id);
    CREATE TABLE IF NOT EXISTS settings (
      key VARCHAR(100) PRIMARY KEY,
      value TEXT,
      updated_at TIMESTAMP DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_leads_city ON hotel_leads(city);
    CREATE INDEX IF NOT EXISTS idx_leads_status ON hotel_leads(status);
    CREATE INDEX IF NOT EXISTS idx_outreach_lead ON outreach_logs(lead_id);
    CREATE INDEX IF NOT EXISTS idx_outreach_campaign ON outreach_logs(campaign_id);
    CREATE INDEX IF NOT EXISTS idx_outreach_sent_at ON outreach_logs(sent_at);
    CREATE INDEX IF NOT EXISTS idx_template_status ON waba_templates(status);

    -- Email outreach channel (database/migrate_email_outreach.sql) — inlined here so a
    -- fresh/production DB self-heals on boot instead of depending on someone manually
    -- running the migration file (which is how prod ended up missing these tables).
    ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS channel VARCHAR(20) DEFAULT 'whatsapp';
    ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS website VARCHAR(500);
    ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS email_status VARCHAR(30) DEFAULT 'unknown';
    ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS email_source VARCHAR(50);
    ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS email_verify_attempts INT DEFAULT 0;
    ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS last_verify_attempt_at TIMESTAMP;
    ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS email_verify_result VARCHAR(20);
    ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS email_verify_reason VARCHAR(60);
    -- workers/researchWorker.js retry bookkeeping (database/migrate_research_worker_and_open_tracking.sql)
    ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS research_attempts INT DEFAULT 0;
    ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS last_research_attempt_at TIMESTAMP;
    -- WhatsApp Inbox unread tracking (database/migrate_inbox_unread_tracking.sql)
    ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS inbox_last_read_at TIMESTAMP;
    -- Email Conversations unread tracking (database/migrate_email_unread_tracking.sql)
    ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS email_last_read_at TIMESTAMP;
    -- Email Conversations archive (database/migrate_email_archive.sql)
    ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS email_archived_at TIMESTAMP;
    -- "Sale done" button (database/migrate_sale_done.sql)
    ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS converted_at TIMESTAMP;
    ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS sale_amount NUMERIC(12,2);
    ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS sale_note TEXT;
    ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS sale_effort JSONB;
    CREATE INDEX IF NOT EXISTS idx_hotel_leads_converted_at ON hotel_leads(converted_at) WHERE converted_at IS NOT NULL;
    -- Reach-out job (database/migrate_reach_out.sql)
    ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS reach_queued_at TIMESTAMP;
    ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS reach_channel VARCHAR(10);
    ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS reach_attempts INT NOT NULL DEFAULT 0;
    ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS reach_last_try_at TIMESTAMP;
    ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS reach_result VARCHAR(20);
    ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS reach_error TEXT;
    ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS reach_done_at TIMESTAMP;
    CREATE INDEX IF NOT EXISTS idx_hotel_leads_reach_queue ON hotel_leads(reach_channel, lead_score DESC) WHERE reach_queued_at IS NOT NULL AND reach_done_at IS NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS hotel_leads_email_unique_idx
      ON hotel_leads (LOWER(email))
      WHERE email IS NOT NULL AND email <> '';

    -- Bugfix backfill (database/migrate_fix_whatsapp_website.sql): the WhatsApp scraper and the
    -- manual "Search Leads" preview used to store the Places website URL into the email column
    -- instead of the website column. Idempotent -- after the first run no row matches this WHERE.
    UPDATE hotel_leads
      SET website = email, email = '', email_status = 'unknown', updated_at = NOW()
      WHERE email ~* '^https?://' AND (website IS NULL OR website = '');

    CREATE TABLE IF NOT EXISTS email_senders (
      id SERIAL PRIMARY KEY,
      label VARCHAR(100) NOT NULL,
      provider VARCHAR(20) NOT NULL DEFAULT 'brevo',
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
      status VARCHAR(20) DEFAULT 'active',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS sequences (
      id SERIAL PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      channel VARCHAR(20) DEFAULT 'email',
      initial_gaps JSON,
      recurring_interval_days INT DEFAULT 7,
      daily_send_limit INT DEFAULT 20,
      sent_today INT DEFAULT 0,
      last_reset_date DATE,
      active BOOLEAN DEFAULT TRUE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    ALTER TABLE sequences ADD COLUMN IF NOT EXISTS agent_id INT REFERENCES sales_agents(id);
    CREATE TABLE IF NOT EXISTS lead_sequences (
      id SERIAL PRIMARY KEY,
      lead_id INT REFERENCES hotel_leads(id) ON DELETE CASCADE,
      sequence_id INT REFERENCES sequences(id) ON DELETE CASCADE,
      sender_id INT REFERENCES email_senders(id),
      current_step INT DEFAULT 0,
      next_run_at TIMESTAMP,
      status VARCHAR(30) DEFAULT 'active',
      paused_reason TEXT,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS email_logs (
      id SERIAL PRIMARY KEY,
      lead_id INT REFERENCES hotel_leads(id) ON DELETE CASCADE,
      sender_id INT REFERENCES email_senders(id),
      sequence_id INT REFERENCES sequences(id),
      direction VARCHAR(5) NOT NULL,
      subject VARCHAR(500),
      body TEXT,
      provider_message_id VARCHAR(255),
      sent_at TIMESTAMP,
      opened_at TIMESTAMP,
      clicked_at TIMESTAMP,
      bounced_at TIMESTAMP,
      error TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    ALTER TABLE email_logs ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMP;
    ALTER TABLE email_logs ADD COLUMN IF NOT EXISTS tracking_token VARCHAR(64);
    -- Consecutive send-failure tracking (database/migrate_sequence_send_fail_tracking.sql) — caps
    -- retries on a transient send error instead of retrying forever.
    ALTER TABLE lead_sequences ADD COLUMN IF NOT EXISTS send_fail_count INT DEFAULT 0;
    -- Open-count tracking (database/migrate_research_worker_and_open_tracking.sql) — opened_at
    -- above stays first-open-only; these track repeat opens for the "opened Nx" UI badge.
    ALTER TABLE email_logs ADD COLUMN IF NOT EXISTS open_count INT DEFAULT 0;
    ALTER TABLE email_logs ADD COLUMN IF NOT EXISTS last_opened_at TIMESTAMP;
    CREATE INDEX IF NOT EXISTS idx_email_logs_provider_message_id ON email_logs(provider_message_id);
    CREATE INDEX IF NOT EXISTS idx_email_logs_tracking_token ON email_logs(tracking_token);
    CREATE TABLE IF NOT EXISTS agent_actions (
      id SERIAL PRIMARY KEY,
      lead_id INT REFERENCES hotel_leads(id) ON DELETE CASCADE,
      action VARCHAR(50) NOT NULL,
      detail JSON,
      draft_text TEXT,
      score INT,
      decision VARCHAR(30),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS pending_approvals (
      id SERIAL PRIMARY KEY,
      type VARCHAR(30) NOT NULL,
      lead_id INT REFERENCES hotel_leads(id) ON DELETE CASCADE,
      payload JSON,
      status VARCHAR(20) DEFAULT 'pending',
      note TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      decided_at TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS estimates (
      id SERIAL PRIMARY KEY,
      lead_id INT REFERENCES hotel_leads(id) ON DELETE CASCADE,
      approval_id INT REFERENCES pending_approvals(id),
      line_items JSON,
      total DECIMAL(10, 2),
      html TEXT,
      status VARCHAR(20) DEFAULT 'draft',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS portfolio_items (
      id SERIAL PRIMARY KEY,
      title VARCHAR(255) NOT NULL,
      url VARCHAR(500),
      description TEXT,
      tags VARCHAR(255),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS suppression_list (
      email VARCHAR(255) PRIMARY KEY,
      reason VARCHAR(100),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS playbook_examples (
      id SERIAL PRIMARY KEY,
      kind VARCHAR(20) NOT NULL,
      context TEXT,
      example TEXT,
      source_lead_id INT REFERENCES hotel_leads(id),
      active BOOLEAN DEFAULT TRUE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    DO $$
    BEGIN
      IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'lead_research' AND column_name = 'business_profile'
      ) THEN
        DROP TABLE lead_research;
      END IF;
    END $$;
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
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_lead_research_lead_id ON lead_research(lead_id);
    ALTER TABLE lead_research ADD COLUMN IF NOT EXISTS confidence_breakdown JSON;
    ALTER TABLE lead_research ADD COLUMN IF NOT EXISTS schema_version INT DEFAULT 1;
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
    CREATE TABLE IF NOT EXISTS proposals (
      id SERIAL PRIMARY KEY,
      lead_id INT REFERENCES hotel_leads(id) ON DELETE CASCADE,
      proposal JSON,
      timeline JSON,
      quotation JSON,
      architecture JSON,
      current_vs_future JSON,
      roi JSON,
      status VARCHAR(20) DEFAULT 'draft',
      sent_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_proposals_lead_id ON proposals(lead_id);
    CREATE TABLE IF NOT EXISTS scheduler_status (
      job_name VARCHAR(50) PRIMARY KEY,
      last_ran_at TIMESTAMP,
      last_trigger VARCHAR(20),
      last_summary JSON,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS job_locks (
      job_name VARCHAR(100) PRIMARY KEY,
      locked_at TIMESTAMP NOT NULL
    );
    CREATE TABLE IF NOT EXISTS google_places_details_cache (
      place_id VARCHAR(255) PRIMARY KEY,
      name TEXT,
      formatted_phone_number TEXT,
      international_phone_number TEXT,
      website TEXT,
      cached_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_leads_channel ON hotel_leads(channel);
    CREATE INDEX IF NOT EXISTS idx_senders_status ON email_senders(status);
    CREATE INDEX IF NOT EXISTS idx_lead_sequences_lead ON lead_sequences(lead_id);
    CREATE INDEX IF NOT EXISTS idx_lead_sequences_sender ON lead_sequences(sender_id);
    CREATE INDEX IF NOT EXISTS idx_lead_sequences_status ON lead_sequences(status);
    CREATE INDEX IF NOT EXISTS idx_email_logs_lead ON email_logs(lead_id);
    CREATE INDEX IF NOT EXISTS idx_email_logs_sender ON email_logs(sender_id);
    CREATE INDEX IF NOT EXISTS idx_agent_actions_lead ON agent_actions(lead_id);
    CREATE INDEX IF NOT EXISTS idx_pending_approvals_lead ON pending_approvals(lead_id);
    CREATE INDEX IF NOT EXISTS idx_pending_approvals_status ON pending_approvals(status);
    CREATE INDEX IF NOT EXISTS idx_estimates_lead ON estimates(lead_id);
    CREATE INDEX IF NOT EXISTS idx_estimates_status ON estimates(status);
    CREATE INDEX IF NOT EXISTS idx_playbook_examples_lead ON playbook_examples(source_lead_id);

    -- Directory outreach step 1 (database/migrate_directory_sources.sql) — public business
    -- directories crawled into a holding area; entries are promoted to hotel_leads later.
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
    -- Directory outreach step 2 (database/migrate_directory_promotion.sql) — cadence_managed leads are
    -- contacted only by the cadence worker; campaigns/follow-ups/manual enrollment skip them.
    ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS cadence_managed BOOLEAN NOT NULL DEFAULT FALSE;
    CREATE INDEX IF NOT EXISTS idx_leads_whatsapp_number ON hotel_leads(whatsapp_number);
    CREATE INDEX IF NOT EXISTS idx_leads_cadence_managed ON hotel_leads(cadence_managed) WHERE cadence_managed = TRUE;
    -- Resort CRM pipeline (database/migrate_resort_crm_pipeline.sql) — pipeline leads (Meta-ad leads for our
    -- own hotel CRM) are contacted only by their own worker; every other send path skips pipeline IS NOT NULL.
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
    -- Directory outreach steps 3+5 (database/migrate_directory_cadence.sql) — cross-channel cadence state.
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
    -- Directory outreach step 4 (database/migrate_directory_templates.sql) — WhatsApp template pool.
    ALTER TABLE waba_templates ADD COLUMN IF NOT EXISTS auto_generated BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE waba_templates ADD COLUMN IF NOT EXISTS rejection_reason TEXT;
    -- Directory outreach step 4b (migrate_directory_templates.sql) — template groups/variants + quality score.
    -- Template groups: one message idea (angle) written as 2-3 variants. A lead never gets two variants
    -- of the same group; sends rotate across variants. quality_score = the AI reviewer's 0-5 score.
    ALTER TABLE waba_templates ADD COLUMN IF NOT EXISTS template_group VARCHAR(80);
    ALTER TABLE waba_templates ADD COLUMN IF NOT EXISTS variant INT;
    ALTER TABLE waba_templates ADD COLUMN IF NOT EXISTS quality_score NUMERIC(2,1);
    ALTER TABLE waba_templates ADD COLUMN IF NOT EXISTS quality_note TEXT;
    ALTER TABLE waba_templates ADD COLUMN IF NOT EXISTS submitted_at TIMESTAMP;
    -- Template buttons (migrate_template_buttons.sql): quick reply / website link / call button.
    ALTER TABLE waba_templates ADD COLUMN IF NOT EXISTS buttons JSON;
    -- Directory outreach (migrate_directory_promotion.sql) — lead niche for niche-specific templates.
    -- The niche of the directory a lead came from — picks that niche's WhatsApp templates.
    ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS niche VARCHAR(100);
    -- Lead completeness score + website email backfill (migrate_lead_scoring.sql)
    ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS lead_score INT NOT NULL DEFAULT 0;
    ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS lead_tier VARCHAR(10) NOT NULL DEFAULT 'cold';
    ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS address TEXT;
    ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS email_lookup_attempts INT NOT NULL DEFAULT 0;
    ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS last_email_lookup_at TIMESTAMP;
    CREATE INDEX IF NOT EXISTS idx_leads_score ON hotel_leads(lead_score DESC);
    -- Per-mailbox email signature (migrate_sender_signature.sql)
    ALTER TABLE email_senders ADD COLUMN IF NOT EXISTS signature TEXT;
    -- Auto-enroll once verified + cadence wait reason (migrate_auto_enroll_and_wait_reason.sql)
    ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS enroll_sequence_id INT REFERENCES sequences(id) ON DELETE SET NULL;
    ALTER TABLE lead_cadence ADD COLUMN IF NOT EXISTS last_wait_reason VARCHAR(40);
    -- Website contact-form leads (migrate_website_form.sql)
    ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS website_form JSONB;
    ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS website_form_at TIMESTAMP;
    -- Call list (migrate_call_list.sql)
    ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS call_needed_at TIMESTAMP;
    ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS call_reason TEXT;
    ALTER TABLE hotel_leads ADD COLUMN IF NOT EXISTS call_done_at TIMESTAMP;
    CREATE INDEX IF NOT EXISTS idx_leads_call_needed ON hotel_leads(call_needed_at) WHERE call_done_at IS NULL;
    -- WhatsApp 24h service window (migrate_last_inbound_at.sql): when the lead last messaged us.
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'hotel_leads' AND column_name = 'last_inbound_at') THEN
        ALTER TABLE hotel_leads ADD COLUMN last_inbound_at TIMESTAMP;
        UPDATE hotel_leads l SET last_inbound_at = x.last_in
          FROM (SELECT lead_id, MAX(response_received_at) AS last_in FROM outreach_logs
                WHERE response_received = TRUE GROUP BY lead_id) x
          WHERE x.lead_id = l.id;
      END IF;
    END $$;
    -- Opportunity Hunter (database/migrate_opportunity_hunter.sql): WhatsApp group/channel posts →
    -- freelance/project email applications. Leads it creates are pipeline = 'opportunity'.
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
  `);
  console.log('✅ Database tables ready');
}

const app = express();

// Middleware
app.use(cors());
app.use(express.json({ limit: '25mb' }));

// Routes
app.use('/webhook', require('./routes/webhook'));
app.use('/webhooks/brevo', require('./routes/brevoWebhook'));
app.use('/unsubscribe', require('./routes/unsubscribe'));
app.use('/t', require('./routes/tracking'));
// Everything under /api needs a login (email+password, or only the authenticator code once it is
// activated in Settings → session token), except the login screen and template header images Meta
// downloads — see services/authService.js. Webhooks,
// unsubscribe and tracking above stay public. nginx is the only proxy in front (loopback), so its
// X-Forwarded-For gives the real client IP for login rate limiting.
app.set('trust proxy', 'loopback');
app.use('/api', require('./services/authService').requireAuth);
app.use('/api/auth', require('./routes/auth'));
app.use('/api/public', require('./routes/websiteLeads')); // website form intake — own X-Lead-Key check
app.use('/api/leads', require('./routes/leads'));
app.use('/api/campaigns', require('./routes/campaigns'));
app.use('/api/templates', require('./routes/templates'));
app.use('/api/groups', require('./routes/groups'));
app.use('/api/inbox', require('./routes/inbox'));
app.use('/api/agent', require('./routes/agent'));
app.use('/api/sales-agents', require('./routes/salesAgents'));
app.use('/api/analytics', require('./routes/analytics'));
app.use('/api/settings', require('./routes/settings'));
app.use('/api/email-senders', require('./routes/emailSenders'));
app.use('/api/sequences', require('./routes/sequences'));
app.use('/api/estimates', require('./routes/estimates'));
app.use('/api/portfolio-items', require('./routes/portfolio'));
app.use('/api/email-conversations', require('./routes/emailConversations'));
app.use('/api/proposals', require('./routes/proposals'));
app.use('/api/agent-activity', require('./routes/agentActivity'));
app.use('/api/directory-sources', require('./routes/directorySources'));
app.use('/api/cadence', require('./routes/cadence'));
app.use('/api/resort-crm', require('./routes/resortCrm'));
app.use('/api/opportunities', require('./routes/opportunities')); // Opportunity Hunter (WhatsApp groups → email applications)

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'Server is running' });
});

// Start background workers
// campaignWorker.js is disabled: leftover from the initial commit, superseded by
// schedulerService.js's sendTask() (proper group-scoping, industry-matched template,
// race-condition lock, terminal campaign status). The old worker had none of that — an
// unbounded every-5-min loop querying "any untouched lead in this city" with a hardcoded
// template and no status exit — root cause of the mass-send incident on 2026-08-17.
require('./workers/researchWorker');
require('./workers/sequenceEmailWorker');
require('./workers/emailReplyWorker');
require('./workers/emailVerificationWorker');
require('./workers/playbookInsightsWorker');
require('./workers/directoryCrawlWorker');
require('./workers/cadenceWorker');
require('./workers/freshResendWorker');
require('./workers/resortPipelineWorker');
require('./workers/opportunityWorker');
require('./workers/reachOutWorker');
require('./services/schedulerService');

const PORT = process.env.PORT || 5000;
initDB().then(async () => {
  // Resort CRM pipeline: create the Dream Stay sales agent on first boot (never overwrites edits).
  await require('./services/resortCrmAgentService').ensureAgent()
    .catch((e) => console.error('[ResortCRM] ensureAgent failed:', e.message));
  app.listen(PORT, () => {
    console.log(`🚀 Backend running on http://localhost:${PORT}`);
  });
}).catch(err => {
  console.error('❌ DB init failed:', err.message);
  process.exit(1);
});
