-- Delia Distributing Procurement Monitor
-- D1 Database Schema
-- Run: wrangler d1 execute delia-procurement --file=schema.sql

CREATE TABLE IF NOT EXISTS opportunities (
  id TEXT PRIMARY KEY,                    -- SAM.gov notice ID
  title TEXT NOT NULL,
  solicitation_number TEXT,
  agency TEXT,
  sub_agency TEXT,
  posted_date TEXT,
  response_deadline TEXT,
  naics_code TEXT,
  psc_code TEXT,
  set_aside TEXT,
  classification_code TEXT,
  type TEXT,                              -- o=solicitation, p=presolicitation, r=sources sought, etc.
  url TEXT,
  description_snippet TEXT,               -- First 500 chars of description
  relevance_score INTEGER DEFAULT 0,      -- Claude-scored 1-10
  relevance_summary TEXT,                 -- Claude 2-sentence summary
  alerted INTEGER DEFAULT 0,             -- 1 = email sent
  briefed INTEGER DEFAULT 0,             -- 1 = included in morning brief
  first_seen_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_posted_date ON opportunities(posted_date);
CREATE INDEX IF NOT EXISTS idx_alerted ON opportunities(alerted);
CREATE INDEX IF NOT EXISTS idx_briefed ON opportunities(briefed);
CREATE INDEX IF NOT EXISTS idx_relevance ON opportunities(relevance_score);

-- Track API usage for rate limiting awareness
CREATE TABLE IF NOT EXISTS api_usage (
  date TEXT PRIMARY KEY,                  -- YYYY-MM-DD
  sam_calls INTEGER DEFAULT 0,
  claude_calls INTEGER DEFAULT 0,
  emails_sent INTEGER DEFAULT 0
);
