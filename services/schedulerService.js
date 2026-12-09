const axios = require('axios');
const schedule = require('node-schedule');
const OpenAI = require('openai');
const pool = require('../config/db');
const WABAService = require('./wabaService');
const { whatsappOutreachOn, coldTemplatesPerLead } = require('../utils/whatsappOutreach');
const LeadService = require('./leadService');
const { findEmail } = require('./enrichmentService');
const SequenceService = require('./sequenceService');
const SchedulerStatusService = require('./schedulerStatusService');
const { track } = require('../utils/jobTracker');
const { notifyAdmin } = require('./adminNotifyService');
const { trackedCompletion } = require('../utils/aiUsage');
const { normalizeMobileNumber } = require('../utils/phone');

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

// Without an explicit timeout, axios waits forever on a stalled response — no OS-level cap
// kicks in once a connection is established. Every Google Places call below hit this: one
// stalled request left the whole agent task stuck in 'running' status with no way to recover
// short of a manual DB fix. Same fix applied to emailVerifierService.js's mails.so call.
const GOOGLE_PLACES_TIMEOUT_MS = 15000;

// Auto-create table on startup
pool.query(`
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
  )
`).then(async () => {
  console.log('[Scheduler] agent_tasks table ready');
  // Fix 2: migrate pre-approval-gate tasks so cron doesn't run them without user review
  await pool.query(`UPDATE agent_tasks SET status='needs_approval' WHERE status='pending' AND parsed_params IS NULL`);
  // Email-channel agent tasks: same table, extra columns (no campaign/template concept for email —
  // discovery auto-enrolls straight into a sequence instead of a reviewed WhatsApp send step).
  await pool.query(`ALTER TABLE agent_tasks ADD COLUMN IF NOT EXISTS channel VARCHAR(20) DEFAULT 'whatsapp'`);
  await pool.query(`ALTER TABLE agent_tasks ADD COLUMN IF NOT EXISTS sequence_id INTEGER REFERENCES sequences(id)`);
  await pool.query(`ALTER TABLE agent_tasks ADD COLUMN IF NOT EXISTS group_id INTEGER REFERENCES lead_groups(id)`);
  await pool.query(`ALTER TABLE agent_tasks ADD COLUMN IF NOT EXISTS emails_found INTEGER DEFAULT 0`);
  await pool.query(`ALTER TABLE agent_tasks ADD COLUMN IF NOT EXISTS emails_verified INTEGER DEFAULT 0`);
  await pool.query(`ALTER TABLE agent_tasks ADD COLUMN IF NOT EXISTS leads_enrolled INTEGER DEFAULT 0`);
}).catch(err => console.error('[Scheduler] Table init error:', err.message));

// One instruction can expand into several per-city tasks — an explicit multi-city list, a state
// name ("Gujarat"), "N cities in <state>", or a country name ("India"). Hard cap regardless of
// what GPT returns, so one submitted line can never flood the approval queue.
const MAX_EXPANDED_TASKS = 15;

// Refine the user's instruction using GPT.
// Returns { tasks: [{ refinedInstruction, businessType, city, count, filterHasWebsite }, ...], refinementNote, systemPrompt, canRun }
// tasks.length is normally 1 (one city) — more than 1 when the instruction named a state/country/list.
// canRun=false only if no city (or state/country) could be determined at all.
async function refineInstruction(instruction) {
  try {
    const res = await trackedCompletion(openai, {
      model: 'gpt-4o-mini',
      max_tokens: 1500,
      messages: [
        {
          role: 'system',
          content: `You are a lead generation assistant for an Indian B2B WhatsApp outreach tool called Dreams Technology.

What the tool CAN do:
- Search any business type (restaurants, hotels, gyms, salons, pharmacies, dental clinics, etc.) in any Indian city via Google Places
- Filter out businesses that already have a website (website field comes from Google Places Details API)
- Send WhatsApp template messages to found businesses
- An AI bot auto-replies on WhatsApp to qualify leads for a demo
- Auto follow-up every 2 days for 10 days if no reply

What it CANNOT do:
- Filter by Google rating or reviews
- Search outside India
- Send emails or make calls

The instruction describes ONE round of searching, but may name one city, several cities, a whole
state, or the whole country. Break it down into one task per city:
1. Fix typos and grammar — do NOT add words that are not in the original.
2. One specific city named → exactly ONE task for it.
3. Several cities named explicitly (e.g. "Ahmedabad and Surat", "Mumbai, Pune, Nagpur") → one task per named city.
4. An Indian STATE named (e.g. "Gujarat") with no specific cities listed:
   - If the instruction also says how many cities (e.g. "10 cities in Gujarat"), pick that many major/well-known business cities in that state.
   - Otherwise pick a sensible default of 5-8 major business cities in that state.
5. INDIA (the whole country) named with no cities listed → pick a sensible default set of major business cities spread across different states, capped at ${MAX_EXPANDED_TASKS}.
6. Every generated task reuses the SAME businessType, per-city count, and filterHasWebsite as the original instruction. If the user said "50 hotels each city", every task gets count=50 — never divide the count across cities.
7. Never output more than ${MAX_EXPANDED_TASKS} tasks — pick the most well-known cities if you must cut down.
8. CRITICAL: filterHasWebsite must be true ONLY when the user explicitly says "no website", "without website", "don't have website", "without a website listing" or very similar. If they did NOT mention website at all, set filterHasWebsite: false for every task. Do NOT assume or add this filter by default.
9. If no city, state, or country can be determined at all, set canRun to false and return a single task with an empty city, and explain why in refinementNote.
10. Generate ONE WhatsApp bot system prompt tailored to the business type — shared across all generated tasks.

The systemPrompt you generate must:
- Be for a WhatsApp sales bot representing Dreams Technology (Indian business software company)
- Be tailored to the specific business type — understand their pain points, language, and needs
- Focus on qualifying: is the person a decision maker, do they have a problem our software solves, will they take a free demo?
- Use short WhatsApp-style replies (1-3 sentences), conversational, can mix Hindi/Hinglish naturally
- NEVER say it is an AI
- End every reply with exactly one tag on a new line: [CONTINUE], [QUALIFIED], or [NOT_INTERESTED]

Respond with JSON only, in exactly this shape:
{
  "refinementNote": string,
  "systemPrompt": string,
  "canRun": boolean,
  "tasks": [
    { "refinedInstruction": string, "businessType": string, "city": string, "count": number, "filterHasWebsite": boolean }
  ]
}

Example — user says "find 30 IT companies in Gandhinagar" (single city, NO website mention):
{
  "refinementNote": "Fixed typos. No website filter applied as user did not mention it.",
  "systemPrompt": "...",
  "canRun": true,
  "tasks": [
    { "refinedInstruction": "Find 30 IT companies in Gandhinagar and send WhatsApp outreach today", "businessType": "IT companies", "city": "Gandhinagar", "count": 30, "filterHasWebsite": false }
  ]
}

Example — user says "find dental clinics in Mumbai who don't have website" (explicit website mention):
{
  "refinementNote": "Website filter applied — will skip clinics that already have a website listed on Google.",
  "systemPrompt": "...",
  "canRun": true,
  "tasks": [
    { "refinedInstruction": "Find 30 dental clinics in Mumbai without a website and send WhatsApp outreach today", "businessType": "dental clinics", "city": "Mumbai", "count": 30, "filterHasWebsite": true }
  ]
}

Example — user says "find 50 hotels each city in 10 cities in Gujarat" (state, explicit per-city count and city count):
{
  "refinementNote": "Expanded Gujarat into 10 major business cities, 50 hotels each, no website filter mentioned.",
  "systemPrompt": "...",
  "canRun": true,
  "tasks": [
    { "refinedInstruction": "Find 50 hotels in Ahmedabad and send WhatsApp outreach today", "businessType": "hotels", "city": "Ahmedabad", "count": 50, "filterHasWebsite": false },
    { "refinedInstruction": "Find 50 hotels in Surat and send WhatsApp outreach today", "businessType": "hotels", "city": "Surat", "count": 50, "filterHasWebsite": false }
  ]
}

Now respond with JSON only for the user's actual instruction:`
        },
        { role: 'user', content: instruction }
      ],
      response_format: { type: 'json_object' },
    }, { purpose: 'task_refine_instruction' });
    const result = JSON.parse(res.choices[0].message.content);
    let tasks = Array.isArray(result.tasks) && result.tasks.length > 0 ? result.tasks : [{}];
    let refinementNote = result.refinementNote || '';
    if (tasks.length > MAX_EXPANDED_TASKS) {
      tasks = tasks.slice(0, MAX_EXPANDED_TASKS);
      refinementNote += ` (capped at ${MAX_EXPANDED_TASKS} cities)`;
    }
    return {
      tasks: tasks.map(t => ({
        refinedInstruction: t.refinedInstruction || instruction,
        businessType: t.businessType || 'businesses',
        city: t.city || '',
        count: t.count || 20,
        filterHasWebsite: !!t.filterHasWebsite,
      })),
      refinementNote,
      systemPrompt: result.systemPrompt || null,
      canRun: result.canRun !== false,
    };
  } catch (err) {
    console.error('[Scheduler] refineInstruction error:', err.message);
    // Fallback: basic single-task parse, send back as-is
    const countMatch = instruction.match(/\b(\d+)\b/);
    const count = countMatch ? parseInt(countMatch[1]) : 20;
    const words = instruction.split(/\s+/);
    const inIdx = words.findIndex(w => w.toLowerCase() === 'in');
    const city = inIdx !== -1 ? words[inIdx + 1]?.replace(/[^a-zA-Z]/g, '') : '';
    return {
      tasks: [{ refinedInstruction: instruction, businessType: 'businesses', city, count, filterHasWebsite: false }],
      refinementNote: 'GPT unavailable — using instruction as-is.',
      systemPrompt: null,
      canRun: !!city,
    };
  }
}

async function parseInstruction(instruction) {
  const r = await refineInstruction(instruction);
  return r.tasks[0];
}

// Matches one or more bare URLs in free text (trailing sentence punctuation stripped).
const URL_REGEX = /https?:\/\/[^\s,"'<>]+/gi;
function extractUrls(instruction) {
  const matches = instruction.match(URL_REGEX) || [];
  return [...new Set(matches.map(u => u.replace(/[.,;:)\]]+$/, '')))];
}

// Same idea as refineInstruction (including multi-city/state/country expansion into one task
// per city), but for the email channel: no WhatsApp bot system prompt to generate, no
// website/review filters (a website is *required* for email discovery — no website means
// there's nowhere to scrape a contact email from, so that's implicit, not a filter).
// Returns { tasks: [{ refinedInstruction, businessType, city, count, directUrls? }, ...], refinementNote, canRun }
async function refineEmailInstruction(instruction) {
  // A direct link means "scrape exactly this site" — skip the city-based Google Places
  // search (and the GPT call) entirely rather than failing because no city was mentioned.
  const directUrls = extractUrls(instruction);
  if (directUrls.length > 0) {
    return {
      tasks: [{ refinedInstruction: instruction, businessType: 'businesses', city: '', count: directUrls.length, directUrls }],
      refinementNote: `Direct link${directUrls.length > 1 ? 's' : ''} detected — scraping ${directUrls.length} site(s) directly instead of searching Google Places, so no city is needed.`,
      canRun: true,
    };
  }

  try {
    const res = await trackedCompletion(openai, {
      model: 'gpt-4o-mini',
      max_tokens: 1200,
      messages: [
        {
          role: 'system',
          content: `You are a lead generation assistant for an Indian B2B cold-email outreach tool called Dreams Technology.

What the tool CAN do:
- Search any business type in any Indian city via Google Places
- Only businesses with a website listed on Google are usable (their site gets scraped for a contact email — no website means no email can be found)
- Scrape each business's website and use GPT to extract the best contact email + owner name
- Verify each email with a deliverability checker before it's allowed into a sequence
- Auto-enroll verified leads into a follow-up email sequence that sends and follows up forever until they reply or opt out

What it CANNOT do:
- Search outside India
- Find emails for businesses without a website
- Send WhatsApp messages or make calls

The instruction describes ONE round of searching, but may name one city, several cities, a whole
state, or the whole country. Break it down into one task per city:
1. Fix typos and grammar — do NOT add words that are not in the original.
2. One specific city named → exactly ONE task for it.
3. Several cities named explicitly → one task per named city.
4. An Indian STATE named (e.g. "Gujarat") with no specific cities listed:
   - If the instruction also says how many cities (e.g. "10 cities in Gujarat"), pick that many major/well-known business cities in that state.
   - Otherwise pick a sensible default of 5-8 major business cities in that state.
5. INDIA (the whole country) named with no cities listed → pick a sensible default set of major business cities spread across different states, capped at ${MAX_EXPANDED_TASKS}.
6. Every generated task reuses the SAME businessType and per-city count as the original instruction. If the user said "50 businesses each city", every task gets count=50 — never divide the count across cities.
7. Never output more than ${MAX_EXPANDED_TASKS} tasks — pick the most well-known cities if you must cut down.
8. If no city, state, or country can be determined at all, set canRun to false and return a single task with an empty city, and explain why in refinementNote.

Respond with JSON only, in exactly this shape:
{
  "refinementNote": string,
  "canRun": boolean,
  "tasks": [ { "refinedInstruction": string, "businessType": string, "city": string, "count": number } ]
}`
        },
        { role: 'user', content: instruction }
      ],
      response_format: { type: 'json_object' },
    }, { purpose: 'email_task_refine_instruction' });
    const result = JSON.parse(res.choices[0].message.content);
    let tasks = Array.isArray(result.tasks) && result.tasks.length > 0 ? result.tasks : [{}];
    let refinementNote = result.refinementNote || '';
    if (tasks.length > MAX_EXPANDED_TASKS) {
      tasks = tasks.slice(0, MAX_EXPANDED_TASKS);
      refinementNote += ` (capped at ${MAX_EXPANDED_TASKS} cities)`;
    }
    return {
      tasks: tasks.map(t => ({
        refinedInstruction: t.refinedInstruction || instruction,
        businessType: t.businessType || 'businesses',
        city: t.city || '',
        count: t.count || 20,
      })),
      refinementNote,
      canRun: result.canRun !== false,
    };
  } catch (err) {
    console.error('[Scheduler] refineEmailInstruction error:', err.message);
    const countMatch = instruction.match(/\b(\d+)\b/);
    const count = countMatch ? parseInt(countMatch[1]) : 20;
    const words = instruction.split(/\s+/);
    const inIdx = words.findIndex(w => w.toLowerCase() === 'in');
    const city = inIdx !== -1 ? words[inIdx + 1]?.replace(/[^a-zA-Z]/g, '') : '';
    return {
      tasks: [{ refinedInstruction: instruction, businessType: 'businesses', city, count }],
      refinementNote: 'GPT unavailable — using instruction as-is.',
      canRun: !!city,
    };
  }
}


// Cache of Google Place Details responses, keyed by place_id — shared by scrapeLeads() and
// scrapePlacesForWebsites(). Text Search for a given city+businessType tends to return the
// same top-ranked places on every re-run, so without this, re-running an agent task for a
// city+type already scraped re-pays for a Details call (the billed part of the Places API)
// on every place, even ones we've already resolved and skipped/saved before.
async function getCachedPlaceDetails(placeIds) {
  const ids = placeIds.filter(Boolean);
  if (!ids.length) return new Map();
  const result = await pool.query(
    `SELECT place_id, name, formatted_phone_number, international_phone_number, website
     FROM google_places_details_cache WHERE place_id = ANY($1)`,
    [ids]
  );
  return new Map(result.rows.map(row => [row.place_id, row]));
}

async function cachePlaceDetails(entries) {
  for (const e of entries) {
    if (!e.place_id) continue;
    await pool.query(
      `INSERT INTO google_places_details_cache
         (place_id, name, formatted_phone_number, international_phone_number, website)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (place_id) DO NOTHING`,
      [e.place_id, e.name || null, e.formatted_phone_number || null, e.international_phone_number || null, e.website || null]
    );
  }
}

// Fetches Place Details for a Text Search results page, reusing google_places_details_cache
// for any place_id already resolved by a prior search (any city/businessType) instead of
// paying for another Details call. Returns a Map<place_id, detailsObject>.
async function fetchDetailsForPage(pageResults, googleKey) {
  const placeIds = pageResults.map(r => r.place_id);
  const cached = await getCachedPlaceDetails(placeIds);
  const toFetch = pageResults.filter(r => r.place_id && !cached.has(r.place_id));

  const fetched = await Promise.allSettled(
    toFetch.map(r =>
      axios.get('https://maps.googleapis.com/maps/api/place/details/json', {
        params: {
          place_id: r.place_id,
          fields: 'name,formatted_phone_number,international_phone_number,website',
          key: googleKey,
          language: 'en',
        },
        timeout: GOOGLE_PLACES_TIMEOUT_MS,
      })
    )
  );

  const detailsByPlaceId = new Map(cached);
  const toCache = [];
  toFetch.forEach((r, i) => {
    const val = fetched[i].status === 'fulfilled' ? fetched[i].value.data.result : null;
    if (val) {
      detailsByPlaceId.set(r.place_id, val);
      toCache.push({ place_id: r.place_id, ...val });
    }
  });
  if (toCache.length) await cachePlaceDetails(toCache);

  if (cached.size) {
    console.log(`[Scraper] ${cached.size}/${pageResults.length} place(s) already cached — skipped Details API call`);
  }

  return detailsByPlaceId;
}

// Scrape any business type from Google Places.
// Fetches page by page (20 results each, max 3 pages = 60 from Google).
// Stops as soon as we have enough valid mobile leads OR Google runs out of pages.
async function scrapeLeads(city, count, businessType = 'businesses', filterHasWebsite = false, maxReviews = null) {
  const googleKey = process.env.GOOGLE_PLACES_API_KEY;
  if (!googleKey) throw new Error('GOOGLE_PLACES_API_KEY not set');

  const searchQuery = `${businessType} in ${city}`;
  console.log(`[Scraper] Searching: "${searchQuery}" — need ${count} mobile leads`);

  const extractCity = (address, fallback) => {
    if (!address) return fallback || '';
    const parts = address.split(',').map(s => s.trim()).filter(Boolean);
    for (let i = parts.length - 2; i >= 0; i--) {
      if (!/\d{4,}/.test(parts[i]) && parts[i].length > 2) return parts[i];
    }
    return fallback || '';
  };

  const leads = [];
  let rawCount = 0;
  let landlineCount = 0;
  let noPhoneCount = 0;
  let pageToken = null;
  let pageNum = 0;

  do {
    pageNum++;
    const params = { query: searchQuery, key: googleKey, language: 'en', region: 'in' };
    if (pageToken) params.pagetoken = pageToken;

    const searchResp = await axios.get(
      'https://maps.googleapis.com/maps/api/place/textsearch/json',
      { params, timeout: GOOGLE_PLACES_TIMEOUT_MS }
    );

    // Google Places returns HTTP 200 even for quota/auth/request errors — the real signal is
    // the `status` field. Silently treating those as "0 results" (as this used to) reports a
    // misleading "no leads found" when the actual cause is e.g. a quota cap or a bad API key.
    const apiStatus = searchResp.data.status;
    if (apiStatus !== 'OK' && apiStatus !== 'ZERO_RESULTS') {
      throw new Error(`Google Places API error: ${apiStatus}${searchResp.data.error_message ? ' — ' + searchResp.data.error_message : ''}`);
    }

    const pageResults = searchResp.data.results || [];
    pageToken = searchResp.data.next_page_token || null;
    rawCount += pageResults.length;

    console.log(`[Scraper] Page ${pageNum}: ${pageResults.length} results from Google (${leads.length}/${count} mobile found so far)`);

    // Fetch Place Details for this page — cached place_ids (from any prior search) skip the
    // billed Details call entirely.
    const detailsByPlaceId = await fetchDetailsForPage(pageResults, googleKey);

    for (let i = 0; i < pageResults.length; i++) {
      if (leads.length >= count) break; // have enough, stop processing this page

      const r = pageResults[i];
      const detail = detailsByPlaceId.get(r.place_id) || {};
      const rawPhone = detail.international_phone_number || detail.formatted_phone_number || '';

      if (!rawPhone) {
        noPhoneCount++;
        console.log(`[Scraper] Skip "${r.name}" — no phone`);
        continue;
      }

      const mobile = normalizeMobileNumber(rawPhone);
      if (!mobile) {
        landlineCount++;
        console.log(`[Scraper] Skip "${r.name}" — landline: ${rawPhone}`);
        continue;
      }

      if (filterHasWebsite && detail.website) {
        console.log(`[Scraper] Skip "${r.name}" — has website`);
        continue;
      }

      if (maxReviews !== null && (r.user_ratings_total || 0) >= maxReviews) {
        console.log(`[Scraper] Skip "${r.name}" — ${r.user_ratings_total} reviews`);
        continue;
      }

      leads.push({
        hotel_name: r.name || '',
        owner_name: r.name || '',
        website: detail.website || '',
        whatsapp_number: mobile,
        phone: rawPhone,
        city: extractCity(r.formatted_address, city),
        business_category: businessType,
        source: 'agent',
      });
    }

    // Wait before next page token becomes valid (Google requirement)
    if (pageToken && leads.length < count) {
      await new Promise(resolve => setTimeout(resolve, 2000));
    }

  } while (pageToken && leads.length < count);

  console.log(`[Scraper] Done — Google returned ${rawCount} total | Landline: ${landlineCount} | No phone: ${noPhoneCount} | Valid mobile: ${leads.length}/${count} requested`);

  return {
    leads,
    stats: { rawFromGoogle: rawCount, landline: landlineCount, noPhone: noPhoneCount, validMobile: leads.length },
  };
}

// Runs fn over items with at most `limit` in flight at once (same pattern as routes/leads.js's
// bulk-domains concurrency helper — kept local since it's a tiny, generic 10-liner).
async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// Email-channel equivalent of scrapeLeads: no phone/mobile requirement (email doesn't need one),
// but a website IS required since that's the only way to find a contact email. Stops once we have
// `count` businesses with a website OR Google runs out of pages.
async function scrapePlacesForWebsites(city, count, businessType = 'businesses') {
  const googleKey = process.env.GOOGLE_PLACES_API_KEY;
  if (!googleKey) throw new Error('GOOGLE_PLACES_API_KEY not set');

  const searchQuery = `${businessType} in ${city}`;
  console.log(`[EmailScraper] Searching: "${searchQuery}" — need ${count} leads with a website`);

  const extractCity = (address, fallback) => {
    if (!address) return fallback || '';
    const parts = address.split(',').map(s => s.trim()).filter(Boolean);
    for (let i = parts.length - 2; i >= 0; i--) {
      if (!/\d{4,}/.test(parts[i]) && parts[i].length > 2) return parts[i];
    }
    return fallback || '';
  };

  const candidates = [];
  let rawCount = 0;
  let noWebsiteCount = 0;
  let pageToken = null;
  let pageNum = 0;

  do {
    pageNum++;
    const params = { query: searchQuery, key: googleKey, language: 'en', region: 'in' };
    if (pageToken) params.pagetoken = pageToken;

    const searchResp = await axios.get(
      'https://maps.googleapis.com/maps/api/place/textsearch/json',
      { params, timeout: GOOGLE_PLACES_TIMEOUT_MS }
    );

    const apiStatus = searchResp.data.status;
    if (apiStatus !== 'OK' && apiStatus !== 'ZERO_RESULTS') {
      throw new Error(`Google Places API error: ${apiStatus}${searchResp.data.error_message ? ' — ' + searchResp.data.error_message : ''}`);
    }

    const pageResults = searchResp.data.results || [];
    pageToken = searchResp.data.next_page_token || null;
    rawCount += pageResults.length;

    console.log(`[EmailScraper] Page ${pageNum}: ${pageResults.length} results from Google (${candidates.length}/${count} with website so far)`);

    // Shares the same google_places_details_cache as scrapeLeads() — a place_id already
    // resolved by a WhatsApp-channel search (or a prior email-channel one) skips the Details call.
    const detailsByPlaceId = await fetchDetailsForPage(pageResults, googleKey);

    for (let i = 0; i < pageResults.length; i++) {
      if (candidates.length >= count) break;

      const r = pageResults[i];
      const detail = detailsByPlaceId.get(r.place_id) || {};

      if (!detail.website) {
        noWebsiteCount++;
        console.log(`[EmailScraper] Skip "${r.name}" — no website`);
        continue;
      }

      candidates.push({
        hotel_name: r.name || '',
        website: detail.website,
        city: extractCity(r.formatted_address, city),
        business_category: businessType,
      });
    }

    if (pageToken && candidates.length < count) {
      await new Promise(resolve => setTimeout(resolve, 2000));
    }

  } while (pageToken && candidates.length < count);

  console.log(`[EmailScraper] Done — Google returned ${rawCount} total | No website: ${noWebsiteCount} | With website: ${candidates.length}/${count} requested`);

  return {
    candidates,
    stats: { rawFromGoogle: rawCount, noWebsite: noWebsiteCount, withWebsite: candidates.length },
  };
}

// Save leads, skip duplicates by whatsapp_number or (business_name + city).
// Returns array of saved lead IDs.
async function saveLeads(leads) {
  const savedIds = [];
  for (const lead of leads) {
    try {
      // Check duplicate by number OR by name+city combo
      const existing = await pool.query(
        `SELECT id FROM hotel_leads
         WHERE whatsapp_number = $1
            OR (LOWER(hotel_name) = LOWER($2) AND LOWER(city) = LOWER($3))`,
        [lead.whatsapp_number, lead.hotel_name, lead.city]
      );
      if (existing.rows.length > 0) {
        console.log(`[Scraper] Duplicate skipped: "${lead.hotel_name}" (${lead.whatsapp_number})`);
        continue;
      }

      const result = await pool.query(
        `INSERT INTO hotel_leads
           (hotel_name, owner_name, email, whatsapp_number, city, phone, source, business_category, website, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'new')
         RETURNING id`,
        [lead.hotel_name, lead.owner_name, lead.email || '', lead.whatsapp_number,
         lead.city, lead.phone, lead.source, lead.business_category || null, lead.website || '']
      );
      if (result.rows[0]) savedIds.push(result.rows[0].id);
    } catch (err) {
      console.error(`[Scraper] saveLeads error for "${lead.hotel_name}":`, err.message);
    }
  }
  return savedIds;
}

// Upsert a city group and add the given lead IDs into it
async function upsertCityGroup(city, businessType, leadIds) {
  if (!leadIds.length) return null;

  const groupName = `${businessType} in ${city}`;
  const groupResult = await pool.query(
    `INSERT INTO lead_groups (name, description)
     VALUES ($1, $2)
     ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name
     RETURNING id`,
    [groupName, `${businessType} scraped from ${city}`]
  );
  const groupId = groupResult.rows[0].id;

  for (const leadId of leadIds) {
    await pool.query(
      `INSERT INTO lead_group_members (group_id, lead_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [groupId, leadId]
    );
  }

  console.log(`[Scheduler] Group "${groupName}" (id=${groupId}) — added ${leadIds.length} leads`);
  return groupId;
}

// Get the best available approved template (task-specific or latest approved)
async function getApprovedTemplate(templateId, businessCategory = null) {
  if (templateId) {
    const t = await pool.query(
      `SELECT * FROM waba_templates WHERE id=$1 AND status='approved'`,
      [templateId]
    );
    if (t.rows[0]) return t.rows[0];
  }
  // Prefer a template built for this lead's industry; fall back to a generic one
  // (industry NULL/'all'). `industry` is stored as a regex-alternation pattern (e.g.
  // 'hotel|resort|farmhouse'), matched against business_category with ~* — an exact-string
  // match (the old IS NOT DISTINCT FROM) never fires against messy free text like "hotels or
  // resorts" or "tour and travel business", so in practice every template with a real
  // industry-specific pitch was landing in the "generic" bucket and losing every fallback to
  // whichever template happened to be approved most recently — confirmed live: 3,470+ sends
  // (visa_constuatnt + first_message) went to leads outside their intended industry this way.
  // $1 must be cast to ::text explicitly. node-postgres sends the param untyped, and every use
  // of it here (IS NOT NULL, <> '', ~*) leaves the type ambiguous enough that Postgres bails
  // out at parse time with "could not determine data type of parameter $1" — which since this
  // query was introduced meant getApprovedTemplate() threw on every industry-fallback lookup,
  // aborting the whole runFollowUps() batch (0 follow-ups sent).
  const t = await pool.query(
    `SELECT * FROM waba_templates
     WHERE status='approved'
       AND (industry IS NULL OR LOWER(industry) = 'all'
            OR ($1::text IS NOT NULL AND $1::text <> '' AND $1::text ~* industry))
     ORDER BY (industry IS NOT NULL AND LOWER(industry) <> 'all'
               AND $1::text IS NOT NULL AND $1::text ~* industry) DESC,
              created_at DESC
     LIMIT 1`,
    [businessCategory]
  );
  return t.rows[0] || null;
}

// Run a single agent task end-to-end
async function runTask(task) {
  const taskId = task.id;

  // Fix 1: compare-and-swap — only one caller (approve route or cron) wins the race
  const claim = await pool.query(
    `UPDATE agent_tasks SET status='running', started_at=NOW() WHERE id=$1 AND status='pending' RETURNING id`,
    [taskId]
  );
  if (claim.rowCount === 0) {
    console.log(`[Scheduler] Task ${taskId} already claimed by another process — skipping`);
    return;
  }

  try {
    console.log(`[Scheduler] Task ${taskId}: "${task.instruction}"`);

    // 1. Use stored parsed_params (set during analysis) or fall back to parsing now
    let parsedParams = task.parsed_params;
    if (typeof parsedParams === 'string') parsedParams = JSON.parse(parsedParams);
    if (!parsedParams || !parsedParams.city) {
      parsedParams = await parseInstruction(task.instruction);
    }

    const { city, count, businessType = 'businesses', filterHasWebsite = false, maxReviews = null } = parsedParams;
    if (!city) {
      throw new Error('City could not be determined from instruction. Please specify a city name.');
    }
    const leadCount = task.lead_count || count || 20;

    console.log(`[Scheduler] Params → businessType="${businessType}" city="${city}" count=${leadCount} filterHasWebsite=${filterHasWebsite} maxReviews=${maxReviews}`);

    // 2. Scrape Google Places
    const { leads: scraped, stats } = await scrapeLeads(city, leadCount, businessType, filterHasWebsite, maxReviews);
    console.log(`[Scheduler] Scrape stats for ${businessType} in ${city}:`, stats);

    // 3. Save new leads (deduplicated) — returns saved lead IDs
    const savedIds = await saveLeads(scraped);
    const saved = savedIds.length;
    console.log(`[Scheduler] Saved ${saved} new leads (${scraped.length} valid mobile found, ${leadCount} requested, ${stats.rawFromGoogle} raw from Google)`);

    if (saved === 0) {
      await pool.query(
        `UPDATE agent_tasks SET status='done', completed_at=NOW(), leads_scraped=$1, leads_saved=0,
         messages_sent=0, error_message=$2 WHERE id=$3`,
        [stats.rawFromGoogle, `No new leads found — Google returned ${stats.rawFromGoogle} results but ${stats.landline} were landlines, ${stats.noPhone} had no phone, rest were duplicates`, taskId]
      );
      return;
    }

    // 4. Auto-create/update business+city group, get back groupId
    const groupId = await upsertCityGroup(city, businessType, savedIds);

    // 5. Create campaign (draft — not sent yet; admin reviews leads first)
    const campaignName = `Agent: ${businessType} in ${city} – ${new Date().toLocaleDateString('en-IN')}`;
    const campResult = await pool.query(
      `INSERT INTO campaigns (campaign_name, template_id, target_city, target_type, status, created_by, system_prompt, business_type, group_id, agent_id)
       VALUES ($1, $2, $3, 'city', 'draft', 'agent', $4, $5, $6, $7) RETURNING *`,
      [campaignName, task.template_id || null, city, task.system_prompt || null, businessType, groupId, task.agent_id || null]
    );
    const campaign = campResult.rows[0];

    // 6. Set task to 'preview' — wait for admin to review leads then trigger send
    // leads_scraped = raw Google count so UI can show "Google returned X, mobile only: Y"
    await pool.query(
      `UPDATE agent_tasks SET status='preview', leads_scraped=$1, leads_saved=$2, campaign_id=$3 WHERE id=$4`,
      [stats.rawFromGoogle, saved, campaign.id, taskId]
    );

    console.log(`[Scheduler] Task ${taskId} → preview (${saved} leads ready for review)`);

  } catch (err) {
    console.error(`[Scheduler] Task ${taskId} failed:`, err.message);
    await pool.query(
      `UPDATE agent_tasks SET status='failed', completed_at=NOW(), error_message=$1 WHERE id=$2`,
      [err.message, taskId]
    );
  }
}

// Email-channel equivalent of runTask, end-to-end and fully automatic (no preview/send-review
// step — the owner decided auto-enroll is the right default): Places search for businesses with
// a website → scrape each site for a contact email → verify + store (LeadService.addLeads does
// the verification) → auto-enroll every verified lead into the sequence chosen when the task was
// created. From here sequenceEmailWorker/emailReplyWorker take over forever with zero more clicks.
async function runEmailTask(task) {
  const taskId = task.id;

  const claim = await pool.query(
    `UPDATE agent_tasks SET status='running', started_at=NOW() WHERE id=$1 AND status='pending' RETURNING id`,
    [taskId]
  );
  if (claim.rowCount === 0) {
    console.log(`[Scheduler] Email task ${taskId} already claimed by another process — skipping`);
    return;
  }

  try {
    console.log(`[Scheduler] Email task ${taskId}: "${task.instruction}"`);

    let parsedParams = task.parsed_params;
    if (typeof parsedParams === 'string') parsedParams = JSON.parse(parsedParams);
    if (!parsedParams || (!parsedParams.city && !parsedParams.directUrls?.length)) {
      const refined = await refineEmailInstruction(task.instruction);
      parsedParams = refined.tasks[0];
    }

    const { city, count, businessType = 'businesses', directUrls } = parsedParams;
    if (!city && !directUrls?.length) throw new Error('City could not be determined from instruction. Please specify a city name.');
    if (!task.sequence_id) throw new Error('No sequence selected for this task — pick one before approving.');

    const leadCount = task.lead_count || count || 20;

    // 1. Find businesses with a website — either the direct link(s) given in the instruction,
    // or (the normal case) a Google Places search by city + business type.
    let candidates, stats;
    if (directUrls?.length) {
      console.log(`[Scheduler] Email params → ${directUrls.length} direct URL(s), skipping Places search`);
      candidates = directUrls.map(url => ({ hotel_name: url, website: url, city: city || '', business_category: businessType }));
      stats = { rawFromGoogle: candidates.length, noWebsite: 0, withWebsite: candidates.length };
    } else {
      console.log(`[Scheduler] Email params → businessType="${businessType}" city="${city}" count=${leadCount}`);
      ({ candidates, stats } = await scrapePlacesForWebsites(city, leadCount, businessType));
    }

    // 2. Scrape each site for a contact email (bounded concurrency, same as bulk-domains route)
    const emailResults = await mapWithConcurrency(candidates, 4, async (c) => {
      try {
        const { email, ownerName, phone } = await findEmail({ website: c.website, hotel_name: c.hotel_name });
        return { ...c, email, ownerName, phone };
      } catch (err) {
        return { ...c, email: null, ownerName: null, phone: null };
      }
    });
    const withEmail = emailResults.filter(r => r.email);

    if (withEmail.length === 0) {
      const failMsg = directUrls?.length
        ? `No emails found — scraped ${directUrls.length} site(s) directly but none had a reachable contact email (mailto link or plain-text address in the static HTML — JS-rendered contact info can't be seen).`
        : `No emails found — Google returned ${stats.rawFromGoogle} results but ${stats.noWebsite} had no website, and none of the rest had a scrapeable contact email`;
      await pool.query(
        `UPDATE agent_tasks SET status='done', completed_at=NOW(), leads_scraped=$1, emails_found=0,
         emails_verified=0, leads_enrolled=0,
         error_message=$2 WHERE id=$3`,
        [stats.rawFromGoogle, failMsg, taskId]
      );
      return;
    }

    // 3. Store — LeadService.addLeads verifies each email and dedupes by email address
    const toInsert = withEmail.map(r => ({
      hotel_name: r.ownerName || r.hotel_name,
      owner_name: r.ownerName || '',
      email: r.email,
      phone: r.phone || '',
      website: r.website,
      city: r.city,
      source: 'agent',
      business_category: r.business_category,
      channel: 'email',
      email_source: 'agent',
      // Not verified yet (mails.so down/out of credit)? Enrolled later, once it is.
      enroll_sequence_id: task.sequence_id,
    }));
    const insertResult = await LeadService.addLeads(toInsert);
    const verifiedIds = insertResult.inserted.filter(l => l.email_status === 'verified').map(l => l.id);

    // 4. Group (for the task's "view leads" panel) + auto-enroll verified leads into the sequence
    const allSavedIds = insertResult.inserted.map(l => l.id);
    const groupId = await upsertCityGroup(city || 'Direct Links', businessType, allSavedIds);

    let enrolled = 0;
    if (verifiedIds.length > 0) {
      const enrollResult = await SequenceService.enrollLeads(task.sequence_id, verifiedIds);
      enrolled = enrollResult.enrolled || 0;
    }

    await pool.query(
      `UPDATE agent_tasks SET status='done', completed_at=NOW(),
       leads_scraped=$1, emails_found=$2, leads_saved=$3, emails_verified=$4, leads_enrolled=$5, group_id=$6
       WHERE id=$7`,
      [stats.rawFromGoogle, withEmail.length, insertResult.added, verifiedIds.length, enrolled, groupId, taskId]
    );

    console.log(`[Scheduler] Email task ${taskId} done — found:${withEmail.length} saved:${insertResult.added} verified:${verifiedIds.length} enrolled:${enrolled}`);

  } catch (err) {
    console.error(`[Scheduler] Email task ${taskId} failed:`, err.message);
    await pool.query(
      `UPDATE agent_tasks SET status='failed', completed_at=NOW(), error_message=$1 WHERE id=$2`,
      [err.message, taskId]
    );
  }
}

// Phase 2: send WhatsApp messages to leads in the task's campaign group.
// Called by admin after reviewing the lead list.
async function sendTask(taskId) {
  const taskResult = await pool.query(`SELECT * FROM agent_tasks WHERE id=$1`, [taskId]);
  const task = taskResult.rows[0];
  if (!task) throw new Error('Task not found');
  if (task.status !== 'preview' && task.status !== 'scheduled_send') throw new Error('Task is not in preview state');
  if (!(await whatsappOutreachOn())) throw new Error('WhatsApp outreach is switched off (Settings: WHATSAPP_OUTREACH_ENABLED). Nothing was sent.');

  // Compare-and-swap, same as runTask's Fix 1 above — without this, the every-minute cron
  // (picking up a due 'scheduled_send' task) and a manual /tasks/:id/send click could both
  // pass the check above and both loop through the same batch, sending every template twice.
  const claim = await pool.query(
    `UPDATE agent_tasks SET status='running' WHERE id=$1 AND status IN ('preview', 'scheduled_send') RETURNING id`,
    [taskId]
  );
  if (claim.rowCount === 0) {
    throw new Error(`Task ${taskId} is already being sent by another process`);
  }

  try {
    const campResult = await pool.query(`SELECT * FROM campaigns WHERE id=$1`, [task.campaign_id]);
    const campaign = campResult.rows[0];
    if (!campaign) throw new Error('Campaign not found');
    if (!campaign.group_id) throw new Error('Campaign has no lead group');

    const template = await getApprovedTemplate(campaign.template_id || task.template_id, campaign.business_type);
    if (!template) throw new Error('No approved WhatsApp template available');

    const leadsResult = await pool.query(
      `SELECT hl.* FROM hotel_leads hl
       JOIN lead_group_members lgm ON lgm.lead_id = hl.id
       WHERE lgm.group_id = $1
         AND hl.cadence_managed = FALSE AND hl.pipeline IS NULL`, // directory + resort CRM leads: only their own worker contacts them
      [campaign.group_id]
    );
    const leads = leadsResult.rows;
    console.log(`[Scheduler] sendTask ${taskId} — sending to ${leads.length} leads`);

    let sent = 0;
    for (const lead of leads) {
      const wabaResult = await WABAService.sendPersonalizedTemplate(lead, template);
      if (wabaResult.success) {
        await LeadService.logOutreach(lead.id, campaign.id, template.id, wabaResult.messageId);
        sent++;
      }
    }

    await pool.query(
      `UPDATE campaigns SET status='active', total_leads=$1, template_id=$2 WHERE id=$3`,
      [leads.length, template.id, campaign.id]
    );
    await pool.query(
      `UPDATE agent_tasks SET status='done', completed_at=NOW(), messages_sent=$1 WHERE id=$2`,
      [sent, taskId]
    );

    console.log(`[Scheduler] Task ${taskId} done — sent:${sent}`);
    return sent;

  } catch (err) {
    console.error(`[Scheduler] sendTask ${taskId} failed:`, err.message);
    await pool.query(
      `UPDATE agent_tasks SET status='failed', completed_at=NOW(), error_message=$1 WHERE id=$2`,
      [err.message, taskId]
    );
    throw err;
  }
}

// Pick the best-fit approved template for a follow-up to a lead who hasn't replied, skipping
// any this lead has already been sent. GPT chooses among the industry-fitting candidates so a
// second touch reads differently from the first; falls back to best-fit-first if GPT is down.
// Returns null when there's no unused fitting template (caller stops chasing rather than repeat).
// Never a UTILITY template or the owner-alert template: owner_alert is stored here with no industry,
// so once Meta approves it, the "industry IS NULL" branch would otherwise make it a cold follow-up.
// strictIndustry (directory cadence): only templates whose industry matches the lead's category, or
// tagged 'directory' — the untagged/'all' ones in this account are hotel-specific copy.
async function pickFollowUpTemplate(lead, usedIds, { strictIndustry = false } = {}) {
  const { getSetting } = require('./settingsService');
  const ownerAlertName = (await getSetting('OWNER_ALERT_TEMPLATE')) || 'owner_alert';
  // Directory templates (template_group set) match the lead's niche exactly, never by regex — niche
  // names are owner-typed and may contain regex characters.
  const res = await pool.query(
    `SELECT id, template_name, body_text, industry, header_image_url, parameter_mapping, template_group
     FROM waba_templates
     WHERE status='approved'
       AND COALESCE(UPPER(template_category), '') <> 'UTILITY'
       AND template_name <> $2
       AND ((NOT $3 AND (industry IS NULL OR LOWER(industry)='all'))
            OR ($3 AND LOWER(industry)='directory')
            OR ($3 AND $4::text IS NOT NULL AND LOWER(industry) = LOWER($4::text))
            OR (template_group IS NULL AND $1::text IS NOT NULL AND $1::text <> '' AND LOWER(industry) NOT IN ('all', 'directory') AND $1::text ~* industry))
     ORDER BY ($3 AND $4::text IS NOT NULL AND LOWER(industry) = LOWER($4::text)) DESC,
              (template_group IS NULL AND industry IS NOT NULL AND LOWER(industry) NOT IN ('all', 'directory')
               AND $1::text IS NOT NULL AND $1::text ~* industry) DESC, created_at ASC`,
    [lead.business_category || null, ownerAlertName, strictIndustry, lead.niche || null]
  );
  let candidates = res.rows.filter(t => !usedIds.has(t.id));
  // Variants of one message idea: once a lead got any variant of a group, the whole group is used up.
  // Pick among one representative per group, then send the least-used variant (spreads volume).
  const usedGroups = new Set();
  if (usedIds.size) {
    const g = await pool.query(`SELECT DISTINCT template_group FROM waba_templates WHERE id = ANY($1) AND template_group IS NOT NULL`, [[...usedIds]]);
    g.rows.forEach(r => usedGroups.add(r.template_group));
  }
  candidates = candidates.filter(t => !t.template_group || !usedGroups.has(t.template_group));
  const seenGroups = new Set();
  candidates = candidates.filter(t => !t.template_group || (!seenGroups.has(t.template_group) && seenGroups.add(t.template_group)));
  const leastUsedVariant = async (t) => {
    if (!t?.template_group) return t;
    const v = await pool.query(
      `SELECT wt.id, wt.template_name, wt.body_text, wt.industry, wt.header_image_url, wt.parameter_mapping, wt.template_group
       FROM waba_templates wt
       WHERE wt.template_group = $1 AND wt.status = 'approved'
       ORDER BY (SELECT COUNT(*) FROM outreach_logs ol WHERE ol.template_id = wt.id) ASC, wt.id ASC LIMIT 1`,
      [t.template_group]
    );
    return v.rows[0] || t;
  };
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return leastUsedVariant(candidates[0]);

  try {
    const sentRes = await pool.query(
      `SELECT COALESCE(wt.body_text, ol.message_text) AS body
       FROM outreach_logs ol LEFT JOIN waba_templates wt ON wt.id = ol.template_id
       WHERE ol.lead_id=$1 ORDER BY ol.sent_at ASC`,
      [lead.id]
    );
    const alreadySent = sentRes.rows.map(r => r.body).filter(Boolean).join('\n---\n') || '(nothing yet)';
    const pick = await trackedCompletion(openai, {
      model: 'gpt-4o-mini', max_tokens: 20, response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: `Pick the single best next follow-up template for a B2B lead who has not replied. Return only JSON {"id": <one allowed id>}. Prefer a different angle from what was already sent.` },
        { role: 'user', content:
`Lead: ${lead.hotel_name} — ${lead.business_category || 'general business'} in ${lead.city || 'India'}

Already sent to this lead:
${alreadySent}

Allowed templates:
${candidates.map(t => `id ${t.id}: ${t.body_text}`).join('\n\n')}` },
      ],
    }, { purpose: 'followup_template_pick', leadId: lead.id });
    const pickedId = JSON.parse(pick.choices[0].message.content)?.id;
    const picked = candidates.find(t => t.id === pickedId);
    if (picked) return leastUsedVariant(picked);
  } catch (err) {
    console.error('[FollowUp] template pick failed — using best-fit:', err.message);
  }
  return leastUsedVariant(candidates[0]);
}

// Cold-template follow-ups to leads who have NEVER replied. Runs daily; sends every 2 days,
// 1 initial + 2 follow-ups max, then status → 'no_response'. Never re-sends a template the
// lead already got. Leads who replied, or a human has flagged, are excluded — those belong
// to the AI agent / the Inbox, not this job.
async function runFollowUps(trigger = 'cron') {
  if (!(await whatsappOutreachOn())) {
    console.log('[FollowUp] WhatsApp outreach is OFF (WHATSAPP_OUTREACH_ENABLED=false), no follow-ups sent');
    return { skipped: 'whatsapp_outreach_off', sent: 0 };
  }
  console.log(`[FollowUp] Checking leads for follow-up... (trigger=${trigger})`);

  // Claim a run-level lock first — without it, an overlapping cron tick (e.g. more than one
  // backend instance alive at once) can pass this point twice and each independently send every
  // due lead's follow-up template, the same double-send race sendTask's claim (above) guards
  // against for task sends. Self-heals after 10 min in case a crash left the lock stuck.
  const lockClaim = await pool.query(
    `INSERT INTO job_locks (job_name, locked_at) VALUES ('whatsapp_followups', NOW())
     ON CONFLICT (job_name) DO UPDATE SET locked_at = NOW()
       WHERE job_locks.locked_at < NOW() - INTERVAL '10 minutes'
     RETURNING job_name`
  );
  if (lockClaim.rowCount === 0) {
    console.log('[FollowUp] Another run already holds the lock — skipping');
    return { skipped: true, reason: 'already_running' };
  }

  const stats = { due: 0, sent: 0, expired: 0, failed: 0, noTemplate: 0 };

  try {
    // Cold-template follow-ups go ONLY to leads who have never replied. The moment a lead
    // replies, webhook.js moves them to status 'responded' and the AI agent owns the
    // conversation from then on (Meta forbids free-form follow-ups outside a 24h window, so
    // these stay templates — capped by WA_COLD_TEMPLATES_PER_LEAD, default 1 = no follow-ups). A lead a human has flagged
    // (needs_attention) is off-limits too. NOT EXISTS(...response_received) is the real gate;
    // the status filter is belt-and-suspenders.
    const result = await pool.query(`
      WITH due AS (
        SELECT hl.*,
               COUNT(ol.id) FILTER (WHERE ol.message_type = 'template')::int AS template_count,
               MAX(ol.sent_at)        AS last_outreach,
               (SELECT campaign_id FROM outreach_logs ol2
                WHERE ol2.lead_id = hl.id AND ol2.campaign_id IS NOT NULL
                ORDER BY ol2.sent_at DESC LIMIT 1)                            AS last_campaign_id
        FROM hotel_leads hl
        INNER JOIN outreach_logs ol ON ol.lead_id = hl.id
        WHERE hl.status = 'new'
          AND hl.needs_attention = FALSE
          AND hl.cadence_managed = FALSE AND hl.pipeline IS NULL
          AND hl.whatsapp_number IS NOT NULL
          -- waiting in the reach-out queue (services/reachOutService.js): don't close it out before its send
          AND (hl.reach_queued_at IS NULL OR hl.reach_done_at IS NOT NULL)
          AND NOT EXISTS (
            SELECT 1 FROM outreach_logs r WHERE r.lead_id = hl.id AND r.response_received = TRUE
              AND r.is_auto_reply IS NOT TRUE -- their WhatsApp Business bot isn't a reply
          )
        GROUP BY hl.id
        HAVING MAX(ol.sent_at) <= NOW() - INTERVAL '2 days'
      )
      SELECT due.*, c.template_id AS last_campaign_template_id
      FROM due
      LEFT JOIN campaigns c ON c.id = due.last_campaign_id
    `);

    stats.due = result.rows.length;
    // WA_COLD_TEMPLATES_PER_LEAD (default 1, owner 2026-11-24): every template is a paid Meta marketing
    // message, so by default a non-replier gets the first message only — this job just closes them out.
    const maxTemplates = await coldTemplatesPerLead();
    console.log(`[FollowUp] ${stats.due} lead(s) due for follow-up or expiry (max ${maxTemplates} template(s) per lead)`);

    for (const lead of result.rows) {
     try {
      const outreachCount = lead.template_count;

      // Template cap reached and never replied → stop chasing.
      if (outreachCount >= maxTemplates) {
        await pool.query(
          `UPDATE hotel_leads SET status='no_response', updated_at=NOW() WHERE id=$1`,
          [lead.id]
        );
        stats.expired++;
        if (stats.expired <= 5) console.log(`[FollowUp] Lead ${lead.id} "${lead.hotel_name}" → no_response (${outreachCount} template sends, never replied)`);
        continue;
      }

      // Never re-send a lead a template they've already had. GPT picks the best-fit unused
      // one for their industry so touch #2 reads differently from touch #1.
      const usedRes = await pool.query(
        `SELECT DISTINCT template_id FROM outreach_logs
         WHERE lead_id=$1 AND message_type='template' AND template_id IS NOT NULL`,
        [lead.id]
      );
      const usedIds = new Set(usedRes.rows.map(r => r.template_id));
      const template = await pickFollowUpTemplate(lead, usedIds);
      if (!template) {
        // No fresh template left for this industry — stop rather than repeat one.
        await pool.query(`UPDATE hotel_leads SET status='no_response', updated_at=NOW() WHERE id=$1`, [lead.id]);
        stats.expired++;
        console.log(`[FollowUp] Lead ${lead.id} "${lead.hotel_name}" → no_response (no unused template left)`);
        continue;
      }

      const wabaResult = await WABAService.sendPersonalizedTemplate(lead, template);
      if (wabaResult.success) {
        // Carry forward whichever campaign last contacted this lead — logging null here (the old
        // behavior) erases campaign traceability, which is what resolveAgent() needs to find the
        // right Sales Agent when the lead eventually replies.
        await LeadService.logOutreach(lead.id, lead.last_campaign_id || null, template.id, wabaResult.messageId);
        stats.sent++;
        console.log(`[FollowUp] Lead ${lead.id} "${lead.hotel_name}" — follow-up #${outreachCount} sent`);
      } else {
        stats.failed++;
        console.warn(`[FollowUp] Lead ${lead.id} send failed: ${wabaResult.error}`);
      }
     } catch (leadErr) {
      // One lead blowing up (bad template lookup, WABA hiccup, etc.) must not abort the whole
      // batch — the rest of the due leads still deserve their follow-up this tick.
      stats.failed++;
      stats.lastLeadError = `lead ${lead.id}: ${leadErr.message}`;
      console.error(`[FollowUp] Lead ${lead.id} errored — skipping:`, leadErr.message);
     }
    }
  } catch (err) {
    console.error('[FollowUp] Error:', err.message);
    stats.error = err.message;
  } finally {
    await pool.query(`DELETE FROM job_locks WHERE job_name = 'whatsapp_followups'`);
  }

  await SchedulerStatusService.recordRun('whatsapp_followups', trigger, stats);
  await notifyAdmin(
    `WhatsApp follow-ups ran (${trigger === 'manual' ? 'manual trigger' : 'daily noon IST'}). ` +
    `Checked ${stats.due} due. Sent ${stats.sent}. Stopped chasing ${stats.expired}.` +
    (stats.noTemplate ? ` No template: ${stats.noTemplate}.` : '') +
    (stats.failed ? ` Send failures: ${stats.failed}.` : '') +
    (stats.error ? ` Error: ${stats.error}.` : '')
  );

  return stats;
}

// Check every minute for pending tasks that are due
let running = false;

schedule.scheduleJob('* * * * *', async () => {
  if (running) return;
  running = true;
  try {
    await track('agent_tasks', async () => {
      const result = await pool.query(
        `SELECT * FROM agent_tasks WHERE status IN ('pending', 'scheduled_send') AND run_at <= NOW() ORDER BY run_at ASC LIMIT 1`
      );
      if (result.rows.length > 0) {
        const task = result.rows[0];
        if (task.status === 'scheduled_send') {
          // Outreach off: leave the task scheduled (it sends once the switch is back on).
          if (await whatsappOutreachOn()) await sendTask(task.id);
        } else if (task.channel === 'email') {
          await runEmailTask(task);
        } else {
          await runTask(task);
        }
        return { task: task.id, kind: task.status === 'scheduled_send' ? 'send' : task.channel || 'whatsapp' };
      }
      return { task: null };
    });
  } catch (err) {
    console.error('[Scheduler] Cron error:', err.message);
  } finally {
    running = false;
  }
});

// Daily at 12:00 PM IST — follow up with non-responding leads
// (explicit tz because Render/most hosts run the container clock in UTC)
schedule.scheduleJob({ rule: '0 12 * * *', tz: 'Asia/Kolkata' }, async () => {
  await track('whatsapp_followups', () => runFollowUps('cron'), { record: false }).catch(() => {});
});

console.log('🤖 Agent scheduler started — checks every minute for tasks, daily follow-ups at noon IST');

module.exports = {
  runTask, sendTask, parseInstruction, refineInstruction, runFollowUps,
  runEmailTask, refineEmailInstruction,
  pickFollowUpTemplate, // reused by services/cadenceService.js (directory cadence)
};
