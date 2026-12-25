# Federal procurement monitor

A Cloudflare Worker that watches federal contracting sources, has Claude score every new
item against a written company profile, and emails one short brief a week with the few
items worth a person's time.

Built for Delia Distributing Inc by Robert Mandler. I specified what it should do, tested it
against live data and directed six rounds of fixes; the code was written with Claude.
This is version 6.2 (June 2026).

![How the monitor works](docs/architecture.svg)

## What it does

- **Collects.** Every six hours it runs seven scans side by side: three SAM.gov searches
  (drone airframes, the Drone Autonomy Working Group, critical minerals), DLA parts
  requests, recent contract awards, SOFWERX events and AFRL Munitions Directorate notices.
  One source failing does not stop the others.
- **Remembers.** Anything already in the database is dropped, so nothing is scored or
  reported twice.
- **Scores.** Each channel has its own profile and its own 1 to 10 rules, written in plain
  English in the code. Items scoring 5 or more are stored.
- **Reads the fine print.** For DLA parts requests it fetches the solicitation PDF and asks
  one question: is additive manufacturing allowed? If the PDF cannot be retrieved it assumes
  the answer is no.
- **Briefs.** On Sunday it emails the top items scoring 7 or more that have not been
  reported yet, five at most, then marks them as reported. There are no instant alerts.
- **Reports on itself.** `/status` and `/debug` return counts, daily API usage and live
  connection checks against SAM.gov, Claude and the email service.

## Files

| Path | What it is |
|---|---|
| `src/index.js` | The Worker: scans, scoring prompts, brief, status routes |
| `schema.sql` | The two original tables. Five tables added in later versions were created directly in the database and are not in this file yet |
| `wrangler.toml` | Cloudflare configuration, with placeholder IDs |

## Running your own

Set four secrets with `wrangler secret put`: `SAM_API_KEY`, `CLAUDE_API_KEY`,
`RESEND_API_KEY` and `ALERT_EMAIL`. Put your own account and database IDs in `wrangler.toml`.

The HTTP routes have no authentication in this version. Add a shared-secret check or put
the Worker behind Cloudflare Access before you deploy it.

## Changed for publication

- Cloudflare account and database IDs replaced with placeholders.
- A named government contact replaced with a placeholder address.
- The product specification used by the fit-assessment step removed.
- The company profile inside the scoring prompts is left in as the worked example. It is
  the profile as it stood in June 2026.

No license has been chosen yet. All rights reserved until one is added.