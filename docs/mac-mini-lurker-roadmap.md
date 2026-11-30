# Mac Mini Implementation Guide: Whole-Company Brain, LINE Lurker & Proactive Agent

> **How to use this doc on the Mac Mini:**
> Pull branch `feat/proactive-lurker-agent` and work through **Phase 1 → Phase 4** in order.
> The Cloudflare Worker side (`company-brain-cvc`) is **already built and wired** on this branch (`POST /brain/proactive/trigger`, `system:proactive-senior-analyst`, `system:cvc-agency-ops`).

---

## Goal (What "Done" Looks Like)

1. **Zero-loss LINE Lurker DB (Pond's idea):** Every LINE Cake Bot group message is persisted in `companybrainmcp`'s database with accurate `cvc_team` vs `client` sender identity (fixing the `LineProfile!D2` `"Error" → "Client1"` bug), and distilled hourly/daily into `client_daily_context` + `client_open_loops`.
2. **Proactive Senior-Employee Loop (Karn's idea):** Deterministic SQL watchers run across **Ads + KPI + LINE Lurker + Meetings + Asana** and expose `get_proactive_signals` via `companybrainmcp`. Critical signals push immediately to `POST https://<worker>/brain/proactive/trigger` so `CompanyBrainAgent` diagnoses root causes and alerts the owning PM/AO in Slack *before* negative client sentiment occurs.
3. **Whole-Company Knowledge Coverage (CEO goal):** Expand from ~60% (Ads + Meetings) to 95%+ by indexing Rate Cards/SOPs/Credentials/Contracts (non-competes), Lead CRM + Shopee/Lazada, active Asana tasks, and Exec-only P&L/margins with 3-tier access control.

---

## Phase 1: LINE Cake Bot Lurker Pipeline (Priority 1 — Do First)

### Step 1.1 — Create the 5 Lurker Tables in `companybrainmcp` DB
*(PostgreSQL DDL; adapt `JSONB` → `TEXT` and `TIMESTAMPTZ` → `INTEGER` if using SQLite.)*

```sql
-- 1. Source of truth for Convert Cake internal staff LINE user IDs
CREATE TABLE IF NOT EXISTS cvc_staff_line_users (
  line_user_id TEXT PRIMARY KEY,
  staff_handle TEXT NOT NULL,          -- e.g. 'cream', 'bam.passanun', 'faii.n'
  display_name TEXT,
  role TEXT,                           -- 'PM' | 'AO' | 'Creative' | 'Sales' | 'Exec'
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Cached LINE group-member profiles (fetched via /v2/bot/group/{groupId}/member/{userId})
CREATE TABLE IF NOT EXISTS line_group_members (
  group_id TEXT NOT NULL,
  line_user_id TEXT NOT NULL,
  display_name TEXT,
  sender_role TEXT NOT NULL DEFAULT 'unknown', -- 'cvc_team' | 'client' | 'bot' | 'unknown'
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (group_id, line_user_id)
);

-- 3. LINE group -> Convert Cake client mapping
CREATE TABLE IF NOT EXISTS line_groups (
  group_id TEXT PRIMARY KEY,
  group_name TEXT,
  client_id TEXT,
  client_name TEXT,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 4. Raw LINE messages (never wiped)
CREATE TABLE IF NOT EXISTS line_messages (
  message_id TEXT PRIMARY KEY,
  webhook_event_id TEXT,
  group_id TEXT NOT NULL,
  line_user_id TEXT NOT NULL,
  sender_role TEXT NOT NULL,           -- 'cvc_team' | 'client' | 'bot' | 'unknown'
  sender_name TEXT,
  message_type TEXT NOT NULL,          -- 'text' | 'image' | 'video' | 'file' | 'sticker'
  message_text TEXT,
  quoted_message_id TEXT,
  mentioned_user_ids JSONB DEFAULT '[]',
  extracted_urls JSONB DEFAULT '[]',
  sent_at TIMESTAMPTZ NOT NULL,
  ingested_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_line_messages_group_sent ON line_messages (group_id, sent_at DESC);
CREATE INDEX IF NOT EXISTS idx_line_messages_role_sent ON line_messages (sender_role, sent_at DESC);

-- 5. Daily structured context per client group
CREATE TABLE IF NOT EXISTS client_daily_context (
  group_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  context_date DATE NOT NULL,          -- Asia/Bangkok date
  client_msg_count INT NOT NULL DEFAULT 0,
  team_msg_count INT NOT NULL DEFAULT 0,
  sentiment_score INT,                 -- 1..5 strictly on sender_role = 'client'
  sentiment_reason TEXT,
  key_quotes JSONB DEFAULT '[]',
  decisions_made JSONB DEFAULT '[]',
  upcoming_events JSONB DEFAULT '[]',
  shared_links JSONB DEFAULT '[]',
  summary_md TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (group_id, context_date)
);

-- 6. Open loops (unanswered client Qs, team promises, billing/ad-stop blockers)
CREATE TABLE IF NOT EXISTS client_open_loops (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  loop_type TEXT NOT NULL,             -- 'unanswered_question' | 'team_promise' | 'billing_blocker' | 'live_event_standby' | 'creative_approval'
  severity TEXT NOT NULL,              -- 'critical' | 'high' | 'medium'
  summary TEXT NOT NULL,
  verbatim_quote TEXT,
  owner_handle TEXT,
  due_at TIMESTAMPTZ,
  source_message_id TEXT,
  status TEXT NOT NULL DEFAULT 'open', -- 'open' | 'resolved' | 'dismissed'
  detected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_open_loops_status_sev ON client_open_loops (status, severity, detected_at DESC);
```

### Step 1.2 — Seed Staff & Group Mappings (Fixes `Client1` Mislabeling)
1. Seed `cvc_staff_line_users` from `[AI] LineAlert` → `LineProfile` (all `"Convertcake Team"` rows + missing staff IDs like Cream `Ud5f1f771d96a20af63724a4f7378fc49`).
2. Seed `line_groups` from `LineProfile` (`Group_ID`, `group_name`) mapped to `client_registry`.

### Step 1.3 — Add `POST /line/webhook` Ingest Handler
1. Verify `x-line-signature` (`HMAC-SHA256` with LINE Channel Secret), return `200 OK` immediately.
2. For each group message event:
   - Check `cvc_staff_line_users` first → `'cvc_team'`.
   - Otherwise look up `line_group_members`, calling LINE `GET /v2/bot/group/{groupId}/member/{userId}` on cache miss (works even if the user hasn't friended Cake Bot), defaulting to `'client'`.
   - Extract URLs from `message.text` and insert into `line_messages` (`ON CONFLICT DO NOTHING`).
3. **Instant critical detector (no LLM needed):** If text matches urgent billing/ad-stop terms (`ตัดบัตรไม่ผ่าน`, `payment failed`, `account disabled`, `ติดยืนยันตัวตน`, `OTP`, `เครดิตหมด`, `งบหมด`), insert a `critical` `billing_blocker` into `client_open_loops` and immediately POST to `company-brain-cvc`'s `/brain/proactive/trigger`.

### Step 1.4 — Schedule Hourly + EOD Lurker Jobs
- **Hourly (09:00–20:00 BKK, Mon–Sat):** Flag `unanswered_question` loops where last message is `sender_role = 'client'` with no `cvc_team` reply for > 3 business hours; auto-resolve loops when `cvc_team` replies.
- **Daily EOD (21:00 BKK):** Summarize each active group's labeled transcript (`[CVC: Cream]` vs `[Client: ...]`) into `client_daily_context` + upsert `team_promise` / `upcoming_events` / `creative_approval` into `client_open_loops`.

---

## Phase 2: Proactive Senior-Analyst MCP Tool & Trigger (Priority 2)

### Step 2.1 — Expose `get_proactive_signals` on `companybrainmcp`
Implement read-only MCP tool `get_proactive_signals({ since_hours?: number, client_filter?: string })` returning:

```json
{
  "generated_at": "2026-11-30T09:00:00+07:00",
  "data_freshness": {
    "ads_max_date": "2026-11-29",
    "line_max_ts": "2026-11-30T08:55:00+07:00",
    "meetings_max_date": "2026-11-29"
  },
  "signals": [
    {
      "signal_id": "sig_20261130_nuui_billing",
      "client_name": "Nuui World",
      "pm": "cream",
      "ao": "mind.k",
      "category": "billing_blocker | cpr_spike | zero_spend | pacing_risk | creative_fatigue | unanswered_line | promise_due | silence_drop | kpi_gap",
      "severity": "critical | high | medium",
      "headline": "Meta card declined + Payday Live standby requested",
      "metrics": { "spend_7d": 45200, "cpr_7d": 215.4, "cpr_wow_pct": 53.6 },
      "evidence": [{ "source": "line_open_loops", "timestamp": "...", "text": "..." }]
    }
  ]
}
```

Include deterministic SQL rules for:
1. Open `critical` `billing_blocker` / `live_event_standby`
2. Active client with `spend = 0` for ≥ 2 consecutive days
3. 7-day CPR jump ≥ 40% WoW (on spend ≥ 10,000 THB)
4. MTD pacing < 70% or > 115% after day 7 of the month
5. Unanswered client LINE > 3 business hours
6. Silence drop (7d LINE msgs < 15% of prior 28d weekly avg + worsening CPR or meeting score ≤ 2/5)

### Step 2.2 — Connect Mac Mini Cron / Instant Alerts → `company-brain-cvc`
Store `PROACTIVE_TRIGGER_SECRET` in Mac Mini `.env` (matching the secret set via `bunx wrangler secret put PROACTIVE_TRIGGER_SECRET`).

Trigger command (for cron at 09:00 & 14:00 BKK, or instant push on critical LINE events):
```sh
curl -X POST "https://<your-worker-domain>/brain/proactive/trigger" \
  -H "Authorization: Bearer $PROACTIVE_TRIGGER_SECRET" \
  -H "Content-Type: application/json" \
  -d '{
    "channelId": "C0CG8STQNSK",
    "sinceHours": 24
  }'
```
*(For instant LINE billing alerts, pass `"clientName"` and `"signals": [...]` in the JSON body.)*

### Step 2.3 — Fix Existing Broken Automations
- Replace the placeholder text (`[วาง SQL ขั้นที่ 1 เดิมทั้งหมด]`) in the `Protect Churn` automation with real SQL (or retire it once `get_proactive_signals` replaces it).
- Fix `social-media-ads-mcp` OAuth token refresh so live Meta/Google/TikTok UTM & ad-status checks don't expire.
- Fix `client_registry.industry` gaps (dental clinics, PropFit, B2B clients).

---

## Phase 3: Whole-Company Knowledge Sync (Priority 3 — CEO Goal)

1. **Curated Company Knowledge Drive Sync (nightly):**
   - Create one shared Google Drive folder (`CVC Knowledge Base`) containing: Rate Cards & Packages, SOPs, Company Credentials, Case Studies, Brand CIs, and a 1-tab **Contract & Non-Compete / Exclusivity Registry**.
   - Sync into `companybrainmcp` + Supermemory nightly.
2. **Full-Funnel Revenue & Delivery Truth:**
   - Sync **Single Analysis Table** (Shopee/Lazada + Meta/Google/TikTok) and standardized **Lead Tracker** (`Quality Lead`, `Lead Stage`) into `companybrainmcp`.
   - Sync **Asana active tasks** (last 90 days + open tasks, excluding stale 2019–2022 boards, with complete staff ID mapping for `Nam`, `Game`, etc.).
3. **3-Tier Access Control (for CEO P&L / Margins / HR):**
   - **Tier 1 (Team):** Ads, LINE Lurker, Meetings, Asana, SOPs, Rate Cards, Case Studies, Non-Compete flags.
   - **Tier 2 (Private/Squad):** Private Slack channels & personal Google Workspace.
   - **Tier 3 (Exec-Only):** Client profitability/margins, company P&L, overdue invoices, HR/salaries — accessible only in CEO/Exec DM or approved Exec channel.
