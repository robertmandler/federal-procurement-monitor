// ============================================================
// DELIA PROCUREMENT MONITOR v6.2
// Weekly Sunday brief only — no instant alerts
// Drone/CCF/kit focus | Minerals broad capture | DAWG scan
// SOFWERX scraper | AFRL Munitions scraper | Gauntlet fit-assess
// v6.2: Brief survives email-send failure; SELECT * fix; error-resilient
// ============================================================

var DELIA_CONFIG = {
  // SAM NAICS codes — kept for DIBBS and prime award scans
  naics_codes: [
    "336411","336413","541715","326199","325998","332710",
    "339999","423510","213114","331410","423520","425120","488510"
  ],
  // PSC codes relevant to minerals
  mineral_psc_codes: ["9610","9620","9330","9390","9650"],
  // DIBBS FSC codes
  dibbs_fsc_codes: ["1560","1550","1270","5999","3461","9610","9620","9650","9330","9390"],
  // Minimum scores to store (not alert — alerting is weekly brief only)
  min_store_score_sam: 5,
  min_store_score_minerals: 5,
  min_store_score_dibbs: 5,
  // Minimum score to appear in weekly brief
  min_brief_score: 7,
  // Max items in the weekly brief total (across all channels)
  max_brief_items: 5,
  // Days of week allowed for brief: 0=Sun,1=Mon,2=Tue,3=Wed,4=Thu
  brief_days: [0,1,2,3,4]
};

var SAM_API_BASE = "https://api.sam.gov/prod/opportunities/v2/search";

// ============================================================
// ENTRY POINT
// ============================================================
var index_default = {
  async scheduled(event, env, ctx) {
    const now = new Date();
    const dayOfWeek = now.getUTCDay(); // 0=Sun ... 6=Sat

    // Sunday noon UTC = weekly brief
    if (event.cron === "0 12 * * 0") {
      ctx.waitUntil(runWeeklyBrief(env));
    } else {
      // All other cron triggers = data collection only, no emails
      ctx.waitUntil(runAllScans(env));
    }
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/scan")            return json(await runAllScans(env));
    if (url.pathname === "/scan/sam")        return json(await runSAMScan(env));
    if (url.pathname === "/scan/dawg")       return json(await runDAWGScan(env));
    if (url.pathname === "/scan/dibbs")      return json(await runDIBBSScan(env));
    if (url.pathname === "/scan/primes")     return json(await runPrimeAwardScan(env));
    if (url.pathname === "/scan/minerals")   return json(await runMineralScan(env));
    if (url.pathname === "/scan/sofwerx")    return json(await runSOFWERXScan(env));
    if (url.pathname === "/scan/afrl")       return json(await runAFRLScan(env));
    if (url.pathname === "/brief") {
      await runWeeklyBrief(env);
      return new Response("Weekly brief sent.");
    }
    if (url.pathname === "/status")  return json(await getStats(env));
    if (url.pathname === "/debug")   return json(await debugAll(env));
    if (url.pathname === "/rescore/dibbs") {
      const minScore = parseInt(url.searchParams.get("min") || "5", 10);
      const limit    = parseInt(url.searchParams.get("limit") || "200", 10);
      const verify   = url.searchParams.get("verify") === "1";
      return json(await rescoreDibbs(env, { minScore, limit, verify }));
    }
    if (url.pathname === "/verify/l31") {
      const sol = url.searchParams.get("sol");
      if (!sol) return new Response("Missing ?sol=", { status: 400 });
      return json(await verifyL31(env, sol));
    }
    return new Response(
      "Delia Procurement Monitor v6.2\n" +
      "GET /scan\nGET /scan/sam\nGET /scan/dawg\nGET /scan/dibbs\n" +
      "GET /scan/primes\nGET /scan/minerals\nGET /scan/sofwerx\nGET /scan/afrl\n" +
      "GET /brief\nGET /status\nGET /debug\n" +
      "GET /rescore/dibbs?min=5&verify=1\nGET /verify/l31?sol=SPE4A726T279C\n",
      { headers: { "Content-Type": "text/plain" } }
    );
  }
};

function json(obj) {
  return new Response(JSON.stringify(obj, null, 2), { headers: { "Content-Type": "application/json" } });
}

// ============================================================
// SCAN ORCHESTRATOR — writes to DB only, never emails
// ============================================================
async function runAllScans(env) {
  const [s, da, d, p, m, sw, af] = await Promise.allSettled([
    runSAMScan(env),
    runDAWGScan(env),
    runDIBBSScan(env),
    runPrimeAwardScan(env),
    runMineralScan(env),
    runSOFWERXScan(env),
    runAFRLScan(env)
  ]);
  return {
    sam:      s.status  === "fulfilled" ? s.value  : { error: s.reason?.message },
    dawg:     da.status === "fulfilled" ? da.value : { error: da.reason?.message },
    dibbs:    d.status  === "fulfilled" ? d.value  : { error: d.reason?.message },
    primes:   p.status  === "fulfilled" ? p.value  : { error: p.reason?.message },
    minerals: m.status  === "fulfilled" ? m.value  : { error: m.reason?.message },
    sofwerx:  sw.status === "fulfilled" ? sw.value : { error: sw.reason?.message },
    afrl:     af.status === "fulfilled" ? af.value : { error: af.reason?.message }
  };
}

// ============================================================
// SAM QUERY HELPER
// ============================================================
async function querySAM(env, params) {
  const qs = new URLSearchParams({ api_key: env.SAM_API_KEY, ...params });
  const resp = await fetch(`${SAM_API_BASE}?${qs.toString()}`);
  if (!resp.ok) throw new Error(`SAM ${resp.status}: ${await resp.text()}`);
  const data = await resp.json();
  return data.opportunitiesData || [];
}

// ============================================================
// SAM SCAN — drone/kit/CCF focus, AM gate in scoring
// ============================================================
async function runSAMScan(env) {
  const { postedFrom, postedTo } = dateRange(7);

  // Broad search terms — match how DoD actually titles solicitations.
  // Claude scoring tightens to drone/kit/CCF; search casts a wide net.
  const searchTerms = [
    "unmanned aircraft system",
    "unmanned aerial system",
    "UAS",
    "sUAS",
    "small unmanned",
    "Group 1 UAS",
    "Group 2 UAS",
    "Group 3 UAS",
    "drone",
    "quadcopter",
    "FPV",
    "loitering munition",
    "attritable",
    "tactical resupply",
    "TRUAS",
    "swarming",
    "swarm",
    "autonomous systems",
    "expendable UAS",
    "one-way UAS",
    "additive manufacturing",
    "3D printing",
    "continuous carbon fiber",
    "composite airframe",
  ];

  // Sources sought / RFI — same broad net, ptype filter narrows to pre-solicitation
  const ssTerms = [
    "unmanned aircraft",
    "UAS",
    "drone",
    "small UAS",
    "additive manufacturing",
    "composite manufacturing",
  ];

  let all = [];

  for (const term of searchTerms) {
    try { all.push(...await querySAM(env, { postedFrom, postedTo, limit: 25, offset: 0, q: term })); }
    catch (e) {}
  }
  for (const term of ssTerms) {
    try { all.push(...await querySAM(env, { postedFrom, postedTo, limit: 25, offset: 0, q: term, ptype: "r" })); }
    catch (e) {}
    try { all.push(...await querySAM(env, { postedFrom, postedTo, limit: 25, offset: 0, q: term, ptype: "i" })); }
    catch (e) {}
  }

  await trackUsage(env, "sam_calls", searchTerms.length + ssTerms.length * 2);

  const unique  = deduplicateBy(all, "noticeId");
  const newOpps = await filterNew(env, unique, "opportunities", "id", o => o.noticeId);

  if (newOpps.length === 0) return { status: "complete", channel: "sam", new: 0, stored: 0 };

  const scored = await scoreItems(env, newOpps, "sam");
  let stored = 0;

  for (const opp of scored) {
    if ((opp.relevanceScore || 0) < DELIA_CONFIG.min_store_score_sam) continue;
    try {
      await env.DB.prepare(`
        INSERT OR IGNORE INTO opportunities
          (id,title,solicitation_number,agency,sub_agency,posted_date,
           response_deadline,naics_code,psc_code,set_aside,type,url,
           description_snippet,relevance_score,relevance_summary,channel)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).bind(
        opp.noticeId,
        opp.title || "Untitled",
        opp.solicitationNumber || "",
        opp.fullParentPathName || opp.departmentName || "",
        opp.subtierName || "",
        opp.postedDate || "",
        opp.responseDeadLine || "",
        opp.naicsCode || "",
        opp.classificationCode || "",
        opp.typeOfSetAside || "",
        opp.type || "",
        `https://sam.gov/opp/${opp.noticeId}/view`,
        (opp.description || "").substring(0, 500),
        opp.relevanceScore || 0,
        opp.relevanceSummary || "",
        "sam"
      ).run();
      stored++;
    } catch (e) {}
  }

  return { status: "complete", channel: "sam", new: newOpps.length, scored: scored.length, stored };
}

// ============================================================
// DAWG / DDP SCAN — new channel, stores in opportunities table
// ============================================================
async function runDAWGScan(env) {
  const { postedFrom, postedTo } = dateRange(7);

  const dawgTerms = [
    "DAWG",
    "Drone Dominance",
    "DDP",
    "Drone Dominance Package",
    "Gauntlet",
    "attritable UAS",
    "attritable autonomous",
    "one-way UAS",
    "expendable drone",
    "autonomous systems attritable",
  ];

  let all = [];
  for (const term of dawgTerms) {
    try { all.push(...await querySAM(env, { postedFrom, postedTo, limit: 50, offset: 0, q: term })); }
    catch (e) {}
    // Also check sources sought and OTAs
    try { all.push(...await querySAM(env, { postedFrom, postedTo, limit: 25, offset: 0, q: term, ptype: "r" })); }
    catch (e) {}
  }

  await trackUsage(env, "sam_calls", dawgTerms.length * 2);

  const unique  = deduplicateBy(all, "noticeId");
  const newOpps = await filterNew(env, unique, "opportunities", "id", o => o.noticeId);

  if (newOpps.length === 0) return { status: "complete", channel: "dawg", new: 0, stored: 0 };

  const scored = await scoreItems(env, newOpps, "dawg");
  let stored = 0;

  for (const opp of scored) {
    try {
      await env.DB.prepare(`
        INSERT OR IGNORE INTO opportunities
          (id,title,solicitation_number,agency,sub_agency,posted_date,
           response_deadline,naics_code,psc_code,set_aside,type,url,
           description_snippet,relevance_score,relevance_summary,channel)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).bind(
        opp.noticeId,
        opp.title || "Untitled",
        opp.solicitationNumber || "",
        opp.fullParentPathName || opp.departmentName || "",
        opp.subtierName || "",
        opp.postedDate || "",
        opp.responseDeadLine || "",
        opp.naicsCode || "",
        opp.classificationCode || "",
        opp.typeOfSetAside || "",
        opp.type || "",
        `https://sam.gov/opp/${opp.noticeId}/view`,
        (opp.description || "").substring(0, 500),
        opp.relevanceScore || 0,
        opp.relevanceSummary || "",
        "dawg"
      ).run();
      stored++;
    } catch (e) {}
  }

  return { status: "complete", channel: "dawg", new: newOpps.length, scored: scored.length, stored };
}

// ============================================================
// MINERALS SCAN — NDS-first, precision PSC filter, no loose DLA sweep
// ============================================================
async function runMineralScan(env) {
  const { postedFrom, postedTo } = dateRange(14); // 2 weeks for minerals — they post less frequently

  // Broad solicitation-language terms — match how DLA SM and others actually post
  const ndsTerms = [
    "National Defense Stockpile",
    "Defense Production Act Title III",
    "DPA Title III",
    "critical minerals",
    "critical materials",
    "strategic materials",
    "strategic and critical materials",
    "rare earth",
    "rare earth elements",
    "REE",
    "DLA Strategic Materials",
  ];

  // Commodity searches — broader than before, lighter PSC filter
  // PSC 9610=copper, 9620=lithium/battery materials, 9330=silver, 9390=other strategic
  const commoditySearches = [
    { q: "copper cathode",     psc: ["9610","96"] },
    { q: "copper",             psc: ["9610"] },
    { q: "lithium carbonate",  psc: ["9620","96"] },
    { q: "lithium hydroxide",  psc: ["9620","96"] },
    { q: "lithium",            psc: ["9620"] },
    { q: "silver bullion",     psc: ["9330"] },
    { q: "silver",             psc: ["9330"] },
    { q: "boron",              psc: ["9390","9650","96"] },
    { q: "cobalt",             psc: ["9610","9620","96"] },
    { q: "nickel",             psc: ["9610","9620","96"] },
    { q: "tungsten",           psc: ["9610","9650","96"] },
    { q: "gallium",            psc: ["9620","9650","96"] },
    { q: "germanium",          psc: ["9620","9650","96"] },
    { q: "graphite",           psc: ["9620","9650","96"] },
    { q: "antimony",           psc: ["9610","9650","96"] },
  ];

  let all = [];

  // NDS terms — no PSC filter, these are the right solicitations by definition
  for (const term of ndsTerms) {
    try { all.push(...await querySAM(env, { postedFrom, postedTo, limit: 50, offset: 0, q: term })); }
    catch (e) {}
    try { all.push(...await querySAM(env, { postedFrom, postedTo, limit: 25, offset: 0, q: term, ptype: "r" })); }
    catch (e) {}
  }

  // Commodity searches — pull results then filter by PSC code
  for (const { q, psc } of commoditySearches) {
    try {
      const results = await querySAM(env, { postedFrom, postedTo, limit: 50, offset: 0, q });
      // Only keep results whose PSC code matches our target list
      const filtered = results.filter(r =>
        psc.some(p => (r.classificationCode || "").startsWith(p))
      );
      all.push(...filtered);
    } catch (e) {}
  }

  // Also directly query DLA Strategic Materials by NAICS
  const mineralNAICS = ["423510","213114","331410","423520"];
  for (const ncode of mineralNAICS) {
    try {
      const results = await querySAM(env, { postedFrom, postedTo, limit: 50, offset: 0, ncode });
      // Filter to only DLA Strategic Materials or DLA-adjacent agencies
      const filtered = results.filter(r => {
        const agency = (r.fullParentPathName || "").toUpperCase();
        const psc    = r.classificationCode || "";
        return (
          agency.includes("STRATEGIC MATERIALS") ||
          agency.includes("DLA STRATEGIC") ||
          DELIA_CONFIG.mineral_psc_codes.some(p => psc.startsWith(p))
        );
      });
      all.push(...filtered);
    } catch (e) {}
  }

  await trackUsage(env, "sam_calls", ndsTerms.length * 2 + commoditySearches.length + mineralNAICS.length);

  const unique  = deduplicateBy(all, "noticeId");
  const newOpps = await filterNew(env, unique, "mineral_opportunities", "id", o => o.noticeId);

  if (newOpps.length === 0) return { status: "complete", channel: "minerals", new: 0, stored: 0 };

  const scored = await scoreItems(env, newOpps, "minerals");
  let stored = 0;

  for (const opp of scored) {
    if ((opp.relevanceScore || 0) < DELIA_CONFIG.min_store_score_minerals) continue;
    try {
      await env.DB.prepare(`
        INSERT OR IGNORE INTO mineral_opportunities
          (id,title,solicitation_number,agency,posted_date,
           response_deadline,naics_code,psc_code,url,
           description_snippet,relevance_score,relevance_summary)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
      `).bind(
        opp.noticeId,
        opp.title || "Untitled",
        opp.solicitationNumber || "",
        opp.fullParentPathName || opp.departmentName || "",
        opp.postedDate || "",
        opp.responseDeadLine || "",
        opp.naicsCode || "",
        opp.classificationCode || "",
        `https://sam.gov/opp/${opp.noticeId}/view`,
        (opp.description || "").substring(0, 500),
        opp.relevanceScore || 0,
        opp.relevanceSummary || ""
      ).run();
      stored++;
    } catch (e) {}
  }

  return { status: "complete", channel: "minerals", new: newOpps.length, scored: scored.length, stored };
}

// ============================================================
// DIBBS SCAN — unchanged logic, AM/L31 verification intact
// ============================================================
async function runDIBBSScan(env) {
  const { postedFrom, postedTo } = dateRange(3);

  const searches = [
    { q: "drone airframe component",   ptype: "k" },
    { q: "unmanned aircraft component",ptype: "k" },
    { q: "composite airframe part",    ptype: "k" },
    { q: "carbon fiber structural",    ptype: "k" },
    { q: "drone airframe",             ptype: "k" },
    { q: "UAS frame component",        ptype: "k" },
    { ncode: "336411",                 ptype: "k" },
    { ncode: "336413",                 ptype: "k" },
  ];

  let all = [];
  for (const params of searches) {
    try {
      const results = await querySAM(env, { postedFrom, postedTo, limit: 50, offset: 0, ...params });
      all.push(...results.filter(r =>
        (r.fullParentPathName || "").toUpperCase().includes("DEFENSE LOGISTICS") ||
        (r.fullParentPathName || "").toUpperCase().includes("DLA")
      ));
    } catch (e) {}
  }

  await trackUsage(env, "sam_calls", searches.length);

  const unique  = deduplicateBy(all, "noticeId");
  const newRFQs = await filterNew(env, unique, "dibbs_rfqs", "id", o => o.noticeId);

  if (newRFQs.length === 0) return { status: "complete", channel: "dibbs", new: 0, stored: 0 };

  const scored = await scoreItems(env, newRFQs, "dibbs");

  // L31 verification for high-scoring items
  for (const rfq of scored) {
    if ((rfq.relevanceScore || 0) >= 5 && rfq.solicitationNumber) {
      try {
        const v = await verifyL31(env, rfq.solicitationNumber);
        rfq.l31Status = v.status;
        if (v.status !== "explicitly_authorized") {
          rfq.relevanceScore = 3;
          rfq.relevanceSummary = `[L31: ${v.status}] ${v.evidence || rfq.relevanceSummary || ""}`.substring(0, 500);
          if (v.status === "verified_excluded") rfq.l31Status = "esa_candidate";
        }
      } catch (e) { rfq.l31Status = "unknown"; }
    } else {
      rfq.l31Status = "assumed_excluded";
    }
  }

  let stored = 0;
  for (const rfq of scored) {
    if ((rfq.relevanceScore || 0) < DELIA_CONFIG.min_store_score_dibbs) continue;
    try {
      await env.DB.prepare(`
        INSERT OR IGNORE INTO dibbs_rfqs
          (id,nsn,part_name,solicitation_number,posted_date,
           response_deadline,url,relevance_score,relevance_summary,l31_status)
        VALUES (?,?,?,?,?,?,?,?,?,?)
      `).bind(
        rfq.noticeId,
        rfq.classificationCode || rfq.naicsCode || "",
        rfq.title || "Untitled",
        rfq.solicitationNumber || "",
        rfq.postedDate || "",
        rfq.responseDeadLine || "",
        `https://sam.gov/opp/${rfq.noticeId}/view`,
        rfq.relevanceScore || 0,
        rfq.relevanceSummary || "",
        rfq.l31Status || "assumed_excluded"
      ).run();
      stored++;
    } catch (e) {}
  }

  return { status: "complete", channel: "dibbs", new: newRFQs.length, scored: scored.length, stored };
}

// ============================================================
// PRIME AWARD SCAN — unchanged logic
// ============================================================
async function runPrimeAwardScan(env) {
  const { postedFrom, postedTo } = dateRange(14);

  const searches = [
    { q: "drone manufacturing",           ptype: "a" },
    { q: "unmanned aerial system",        ptype: "a" },
    { q: "UAS production",                ptype: "a" },
    { q: "additive manufacturing defense",ptype: "a" },
    { q: "drone airframe",                ptype: "a" },
    { q: "critical minerals supply",      ptype: "a" },
    { ncode: "336411",                    ptype: "a" },
    { ncode: "336413",                    ptype: "a" },
  ];

  let all = [];
  for (const params of searches) {
    try { all.push(...await querySAM(env, { postedFrom, postedTo, limit: 25, offset: 0, ...params })); }
    catch (e) {}
  }

  await trackUsage(env, "sam_calls", searches.length);

  const unique     = deduplicateBy(all, "noticeId");
  const newAwards  = await filterNew(env, unique, "prime_awards", "id", o => o.noticeId);

  if (newAwards.length === 0) return { status: "complete", channel: "primes", new: 0 };

  const analyzed = await analyzePrimes(env, newAwards);
  for (const a of analyzed) {
    try {
      await env.DB.prepare(`
        INSERT OR IGNORE INTO prime_awards
          (id,title,agency,awardee,naics_code,award_date,solicitation_number,url)
        VALUES (?,?,?,?,?,?,?,?)
      `).bind(
        a.noticeId, a.title || "Untitled",
        a.fullParentPathName || a.departmentName || "",
        a.awardee || "Unknown Prime",
        a.naicsCode || "", a.postedDate || "",
        a.solicitationNumber || "",
        `https://sam.gov/opp/${a.noticeId}/view`
      ).run();
    } catch (e) {}
  }

  return { status: "complete", channel: "primes", new: newAwards.length, stored: analyzed.length };
}

// ============================================================
// CLAUDE SCORING — channel-specific prompts
// ============================================================
async function callClaude(env, prompt) {
  const resp = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": env.CLAUDE_API_KEY,
      "anthropic-version": "2023-06-01"
    },
    body: JSON.stringify({
      model: "claude-haiku-4-5-20251001",
      max_tokens: 2000,
      messages: [{ role: "user", content: prompt }]
    })
  });
  if (!resp.ok) throw new Error(`Claude ${resp.status}: ${await resp.text()}`);
  const data = await resp.json();
  return data.content?.[0]?.text || "[]";
}

async function scoreItems(env, items, channel) {
  const scored = [];

  for (const batch of chunkArray(items, 10)) {
    const summaries = batch.map((o, i) =>
      `[${i+1}] Title: ${o.title || "N/A"}\n` +
      `Agency: ${o.fullParentPathName || o.departmentName || "N/A"}\n` +
      `Type: ${o.type || "N/A"} | NAICS: ${o.naicsCode || "N/A"} | PSC: ${o.classificationCode || "N/A"}\n` +
      `Description: ${(o.description || "No description").substring(0, 300)}`
    ).join("\n\n");

    let context = "";

    // ── SAM CHANNEL ──────────────────────────────────────────
    if (channel === "sam") {
      context = `
You are scoring federal procurement opportunities for Delia Distributing Inc. (CAGE 11T94, Freeport FL).

WHAT DELIA DOES:
- Manufactures drone frames, drone kits, and drone airframe components using Continuous Carbon Fiber (CCF) 3D printing ONLY
- CCF = continuous carbon fiber reinforced polymer, additively manufactured
- No CNC machining, no casting, no forging, no injection molding — CCF ONLY
- Target products: complete drone kits, drone airframes, sUAS frames, attritable drone bodies, FPV airframes

WHAT DELIA DOES NOT DO:
- Does NOT manufacture general aircraft structural parts (wing ribs, bulkheads, fasteners, etc.)
- Does NOT manufacture avionics, electronics, sensors, motors, propellers, or batteries
- Does NOT manufacture traditional aerospace components
- Does NOT manufacture helicopter, fixed-wing manned aircraft, or satellite parts

AM ACCEPTABILITY GATE (CRITICAL):
If a solicitation explicitly requires traditional manufacturing methods (casting, forging, machining, injection molding) OR explicitly excludes additive manufacturing / 3D printing, cap the score at 2 regardless of how drone-adjacent it sounds. A drone frame solicitation requiring metal casting is a 2 for Delia.

SCORING RULES:
9-10: Solicitation specifically for drone frames, drone kits, sUAS airframes, attritable drone bodies, OR Sources Sought/RFI asking for CCF/AM drone manufacturers. AM not excluded.
7-8:  Solicitation for UAS structural components where CCF/AM appears feasible and not excluded. Small UAS airframe procurement with open manufacturing method.
5-6:  Adjacent — UAS-related but unclear if AM is acceptable. Requires manual review.
3-4:  Drone/UAS adjacent but AM likely excluded, or component Delia can't make (avionics, motors, sensors).
1-2:  Traditional aircraft parts, manned aviation, AM explicitly excluded, or completely unrelated.

STORE THRESHOLD: Only items scored 5+ will be stored. Be precise — a score of 7 means Robert should look at this seriously.
`;
    }
    // ── DAWG CHANNEL ─────────────────────────────────────────
    else if (channel === "dawg") {
      context = `
You are scoring federal procurement opportunities for Delia Distributing Inc. (CAGE 11T94, Freeport FL).

DELIA'S DAWG INTEREST:
- DAWG = Drone Autonomy Working Group, under SOCOM at MacDill AFB
- Delia manufactures CCF (continuous carbon fiber) 3D-printed drone frames and airframes
- Delia is 22 miles from Eglin AFB, 28 miles from Hurlburt Field (AFSOC HQ)
- Target: any solicitation, OTA, BAA, Sources Sought, or RFI related to DAWG, Drone Dominance Package (DDP), Gauntlet, attritable UAS, or one-way autonomous systems

SCORING RULES:
9-10: Directly names DAWG, DDP, Drone Dominance, Gauntlet, or attritable autonomous systems procurement. Any vehicle (OTA, BAA, solicitation, Sources Sought).
7-8:  Attritable UAS, one-way drone, expendable autonomous system procurement without explicit DAWG naming. SOCOM or AFSOC sourcing of small UAS.
5-6:  Small UAS procurement that could be DAWG-adjacent. Autonomous systems R&D with airframe component.
3-4:  UAS-related but focused on sensors, software, or non-airframe components.
1-2:  Unrelated. Manned aircraft. Ground vehicles.
`;
    }
    // ── DIBBS CHANNEL ────────────────────────────────────────
    else if (channel === "dibbs") {
      context = `
DLA parts RFQs for Delia Distributing Inc. (CAGE 11T94, Freeport FL).

CRITICAL — L31 DEFAULT:
DLA attaches DFARS clause L31 (Additive Manufacturing) to virtually all parts solicitations by default. L31 PROHIBITS additive manufacturing unless explicitly authorized. Assume AM is PROHIBITED unless the visible description contains explicit AM-authorization language ("additive manufacturing authorized", "AM acceptable", "3D printing authorized").

COMPANY PROFILE:
- Manufactures via continuous carbon fiber (CCF) 3D printing ONLY
- Focus: drone airframe components, not general aircraft parts
- If L31 applies and no AM authorization is stated, Delia CANNOT bid

SCORING RULES:
7-10: Description EXPLICITLY authorizes AM. AM-qualified NSN. Sources Sought asking for AM suppliers. Drone-specific structural component with AM language.
5-6:  Description mentions AM, 3D printing, or additive terminology. Unclear AM status — flag for L31 verify.
3-4:  Structural/composite airframe part where AM would fit IF authorized. ESA qualification candidate for future buys.
1-2:  DLA Parts RFQ with no explicit AM authorization. Assume L31 applies. Do not alert.
`;
    }
    // ── MINERALS CHANNEL ─────────────────────────────────────
    else if (channel === "minerals") {
      context = `
Federal procurement for Delia Distributing Inc. — critical minerals division.

DELIA'S MINERALS POSITION:
- Argentine SRL entity with import/export authority
- U.S.-Argentina Critical Minerals Framework Agreement signed February 4, 2026
- Primary commodities: copper cathodes (PSC 9610), lithium carbonate (PSC 9620), silver (PSC 9330), boron (PSC 9390)
- Primary buyer target: DLA Strategic Materials, National Defense Stockpile
- Model: inventory-based — buy first in Argentina, sell to U.S. government
- Silver: newly designated critical mineral, no existing U.S. stockpile — open competitive field
- Contact at DLA NDS BAA: nds-baa-contact@example.gov

HIGH-VALUE SIGNALS:
- "National Defense Stockpile" solicitations — these are the actual DLA SM buys
- Defense Production Act Title III — separate Air Force Research Lab program
- PSC codes 9610/9620/9330/9390/9650 with explicit commodity names
- Sources Sought asking for foreign-source mineral suppliers

SCORING RULES:
9-10: National Defense Stockpile solicitation, DPA Title III, or DLA Strategic Materials buy for ANY critical mineral. Sources Sought from DLA SM for raw material supply.
7-8:  Copper, lithium, silver, boron, cobalt, nickel, tungsten, gallium, germanium, graphite, antimony, or rare earth procurement by DoD/DLA. Any value. Even if not Argentine-sourced, this is intel worth tracking.
5-6:  Critical/strategic minerals broadly — alloys, ores, processing services where Delia could position via Argentine SRL or partner.
3-4:  General metals/minerals procurement that doesn't fit a known critical materials list.
1-2:  Unrelated. Finished battery packs (not raw material). Industrial bulk chemicals. Recycled scrap only.

NOTE: Score high on ANY raw critical mineral procurement — even those Delia doesn't currently source. Robert needs market visibility, not just bid-ready opportunities. Finished battery packs are NOT critical minerals procurement.
`;
    }

    const prompt = `You are evaluating procurement items. ${context}

Score each item 1-10. Respond ONLY in JSON array: [{"index":1,"score":7,"summary":"One sentence why this is relevant or not."}]

ITEMS:
${summaries}`;

    try {
      const text   = await callClaude(env, prompt);
      const scores = JSON.parse(text.replace(/```json|```/g, "").trim());
      scores.forEach(s => {
        const o = batch[s.index - 1];
        if (o) {
          o.relevanceScore   = s.score;
          o.relevanceSummary = s.summary;
          scored.push(o);
        }
      });
      await trackUsage(env, "claude_calls", 1);
    } catch (e) {
      batch.forEach(o => {
        o.relevanceScore   = 4;
        o.relevanceSummary = "Auto-scored — manual review needed.";
        scored.push(o);
      });
    }
  }

  return scored;
}

// ============================================================
// PRIME AWARD ANALYZER
// ============================================================
async function analyzePrimes(env, awards) {
  if (awards.length === 0) return [];

  const summaries = awards.slice(0, 20).map((o, i) =>
    `[${i+1}] Title: ${o.title || "N/A"}\nAgency: ${o.fullParentPathName || "N/A"}\n` +
    `NAICS: ${o.naicsCode || "N/A"}\nDesc: ${(o.description || "").substring(0, 200)}`
  ).join("\n\n");

  const prompt = `These are recent federal contract awards. Identify which primes Delia Distributing Inc. (CCF 3D-printed drone frames AND critical minerals supply from Argentina, CAGE 11T94) should approach for subcontracting or teaming.

AWARDS:
${summaries}

Score 1-10. Extract awardee company name.
Respond ONLY in JSON: [{"index":1,"score":7,"awardee":"Company Name","summary":"Why approach them."}]`;

  try {
    const text   = await callClaude(env, prompt);
    const scores = JSON.parse(text.replace(/```json|```/g, "").trim());
    scores.forEach(s => {
      const o = awards[s.index - 1];
      if (o) {
        o.relevanceScore   = s.score;
        o.awardee          = s.awardee || "Unknown";
        o.relevanceSummary = s.summary;
      }
    });
    await trackUsage(env, "claude_calls", 1);
  } catch (e) {
    awards.forEach(o => { o.relevanceScore = 3; o.awardee = "Unknown"; o.relevanceSummary = "Manual review needed."; });
  }

  return awards.filter(o => (o.relevanceScore || 0) >= 3);
}

// ============================================================
// L31 VERIFICATION (DIBBS)
// ============================================================
async function fetchSolicitationPdf(solicitationNumber) {
  const clean = (solicitationNumber || "").trim();
  if (!clean) return null;
  for (const url of [
    `https://dibbs2.bsm.dla.mil/Downloads/RFQ/${clean}.PDF`,
    `https://dibbs2.bsm.dla.mil/Downloads/RFQ/${clean}.pdf`,
    `https://dibbs.bsm.dla.mil/Downloads/RFQ/${clean}.PDF`
  ]) {
    try {
      const resp = await fetch(url, { headers: { "User-Agent": "Delia-Procurement-Monitor/5.0" } });
      if (resp.ok) {
        const ct = resp.headers.get("content-type") || "";
        if (ct.includes("pdf") || ct.includes("octet-stream")) {
          const buf = await resp.arrayBuffer();
          return { url, buf };
        }
      }
    } catch (e) {}
  }
  return null;
}

async function verifyL31(env, solicitationNumber) {
  const pdf = await fetchSolicitationPdf(solicitationNumber);
  if (!pdf) return { status: "assumed_excluded", evidence: "Solicitation PDF not retrievable; assuming L31 default exclusion.", url: null };

  const b64    = arrayBufferToBase64(pdf.buf);
  const prompt = `You are analyzing a DLA solicitation PDF for one question: is additive manufacturing (AM) / 3D printing allowed?

DFARS clause L31 "Additive Manufacturing (JUN 2018)" is DLA's default posture — AM is PROHIBITED unless explicitly authorized.

If the solicitation explicitly authorizes AM (e.g. "additive manufacturing is authorized", AM-qualified NSN, AM drawing reference), AM is allowed.

Respond in this exact JSON format (no markdown, no prose):
{"status": "explicitly_authorized" | "verified_excluded" | "unknown", "evidence": "one-sentence quote or summary"}`;

  try {
    const resp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": env.CLAUDE_API_KEY, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: "claude-haiku-4-5-20251001", max_tokens: 300,
        messages: [{ role: "user", content: [
          { type: "document", source: { type: "base64", media_type: "application/pdf", data: b64 } },
          { type: "text", text: prompt }
        ]}]
      })
    });
    if (!resp.ok) throw new Error(`Claude PDF ${resp.status}`);
    const data   = await resp.json();
    await trackUsage(env, "claude_calls", 1);
    const text   = (data.content?.[0]?.text || "").replace(/```json|```/g, "").trim();
    const parsed = JSON.parse(text);
    return { status: parsed.status || "unknown", evidence: (parsed.evidence || "").substring(0, 400), url: pdf.url };
  } catch (e) {
    return { status: "assumed_excluded", evidence: `Verify failed: ${e.message}`, url: pdf.url };
  }
}

async function rescoreDibbs(env, { minScore, limit, verify }) {
  const rows = await env.DB.prepare(
    "SELECT id,part_name,solicitation_number,relevance_score FROM dibbs_rfqs WHERE relevance_score>=? ORDER BY relevance_score DESC LIMIT ?"
  ).bind(minScore, limit).all();

  const items = (rows.results || []).map(r => ({
    noticeId: r.id, title: r.part_name, solicitationNumber: r.solicitation_number,
    description: "", fullParentPathName: "Defense Logistics Agency",
    type: "DLA Parts RFQ", naicsCode: "", classificationCode: "", _originalScore: r.relevance_score
  }));

  if (items.length === 0) return { status: "complete", rescored: 0 };
  const scored = await scoreItems(env, items, "dibbs");

  if (verify) {
    for (const rfq of scored) {
      if ((rfq.relevanceScore || 0) >= 5 && rfq.solicitationNumber) {
        try {
          const v = await verifyL31(env, rfq.solicitationNumber);
          rfq.l31Status = v.status;
          if (v.status !== "explicitly_authorized") {
            rfq.relevanceScore = 3;
            rfq.relevanceSummary = `[L31: ${v.status}] ${v.evidence || rfq.relevanceSummary || ""}`.substring(0, 500);
            if (v.status === "verified_excluded") rfq.l31Status = "esa_candidate";
          }
        } catch (e) { rfq.l31Status = "unknown"; }
      } else { rfq.l31Status = "assumed_excluded"; }
    }
  }

  let updated = 0;
  for (const r of scored) {
    try {
      await env.DB.prepare("UPDATE dibbs_rfqs SET relevance_score=?,relevance_summary=?,l31_status=? WHERE id=?")
        .bind(r.relevanceScore || 0, (r.relevanceSummary || "").substring(0, 1000), r.l31Status || "assumed_excluded", r.noticeId).run();
      updated++;
    } catch (e) {}
  }

  const dist   = scored.reduce((acc, r) => { const s = r.relevanceScore || 0; acc[s] = (acc[s] || 0) + 1; return acc; }, {});
  const byL31  = scored.reduce((acc, r) => { const s = r.l31Status || "none"; acc[s] = (acc[s] || 0) + 1; return acc; }, {});
  return { status: "complete", requested: items.length, rescored: updated, verify_pdfs: !!verify, score_dist: dist, l31_dist: byL31 };
}

// ============================================================
// SOFWERX OPEN ENGAGEMENTS SCRAPER
// Posts outside SAM — scrapes sofwerx.org directly
// ============================================================
async function runSOFWERXScan(env) {
  const pages = [
    "https://www.sofwerx.org/open-engagements/",
    "https://www.sofwerx.org/tech-tuesday/"
  ];

  let rawItems = [];

  for (const pageUrl of pages) {
    try {
      const resp = await fetch(pageUrl, {
        headers: { "User-Agent": "Delia-Procurement-Monitor/6.0 (federal contractor research)" }
      });
      if (!resp.ok) continue;
      const html = await resp.text();

      // Extract engagement cards — SOFWERX uses h2/h3 tags for titles and anchor hrefs
      // Pattern: find all linked headings with their surrounding text block
      const cardPattern = /<(?:h2|h3|h4)[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([^<]+)<\/a>\s*<\/(?:h2|h3|h4)>([\s\S]*?)(?=<(?:h2|h3|h4)|$)/gi;
      let match;
      while ((match = cardPattern.exec(html)) !== null) {
        const [, href, title, body] = match;
        if (!title.trim() || title.length < 5) continue;

        // Strip HTML tags from body for snippet
        const snippet = body.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().substring(0, 400);

        // Extract close date if present
        const dateMatch = snippet.match(/(?:close|deadline|due|submit by)[:\s]+([A-Za-z]+\s+\d+,?\s+\d{4})/i);
        const closeDate = dateMatch ? dateMatch[1] : "";

        const fullUrl = href.startsWith("http") ? href : `https://www.sofwerx.org${href}`;
        const id = `sofwerx_${Buffer.from(fullUrl).toString("base64").substring(0, 32)}`;

        rawItems.push({ id, title: title.trim(), url: fullUrl, snippet, closeDate, source: pageUrl });
      }

      // Fallback: also grab any standalone links that look like engagement titles
      const linkPattern = /<a[^>]+href="(https:\/\/www\.sofwerx\.org\/[^"]+)"[^>]*>([^<]{10,80})<\/a>/gi;
      while ((match = linkPattern.exec(html)) !== null) {
        const [, href, title] = match;
        if (title.includes("Tweet") || title.includes("Share") || title.includes("Click")) continue;
        const id = `sofwerx_${Buffer.from(href).toString("base64").substring(0, 32)}`;
        if (!rawItems.find(i => i.id === id)) {
          rawItems.push({ id, title: title.trim(), url: href, snippet: "", closeDate: "", source: pageUrl });
        }
      }
    } catch (e) {
      console.error(`SOFWERX fetch error ${pageUrl}: ${e.message}`);
    }
  }

  if (rawItems.length === 0) return { status: "complete", channel: "sofwerx", scraped: 0, new: 0, stored: 0 };

  // Deduplicate
  const seen = new Map();
  for (const item of rawItems) if (!seen.has(item.id)) seen.set(item.id, item);
  const unique = Array.from(seen.values());

  // Filter to new only
  const newItems = [];
  for (const item of unique) {
    try {
      const existing = await env.DB.prepare("SELECT id FROM sofwerx_engagements WHERE id=?").bind(item.id).first();
      if (!existing) newItems.push(item);
    } catch { newItems.push(item); }
  }

  if (newItems.length === 0) return { status: "complete", channel: "sofwerx", scraped: unique.length, new: 0, stored: 0 };

  // Score with Claude
  const scored = await scoreSOFWERXItems(env, newItems);

  let stored = 0;
  for (const item of scored) {
    if ((item.relevanceScore || 0) < 5) continue;
    try {
      await env.DB.prepare(`
        INSERT OR IGNORE INTO sofwerx_engagements
          (id, title, url, close_date, description_snippet, relevance_score, relevance_summary, gauntlet_fit)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).bind(
        item.id, item.title, item.url, item.closeDate || "",
        item.snippet || "", item.relevanceScore || 0,
        item.relevanceSummary || "", item.gauntletFit || ""
      ).run();
      stored++;
    } catch (e) {}
  }

  return { status: "complete", channel: "sofwerx", scraped: unique.length, new: newItems.length, stored };
}

async function scoreSOFWERXItems(env, items) {
  const scored = [];
  for (const batch of chunkArray(items, 8)) {
    const summaries = batch.map((o, i) =>
      `[${i+1}] Title: ${o.title}\nURL: ${o.url}\nSnippet: ${o.snippet.substring(0, 250)}`
    ).join("\n\n");

    const prompt = `You are scoring SOFWERX open engagements for Delia Distributing Inc. (CAGE 11T94, Freeport FL).

SOFWERX is SOCOM's open innovation hub at Tampa, FL. It runs:
- Tech Tuesdays: monthly industry engagement events
- Collaboration Events: structured problem-solving with SOCOM operators
- Experimentation Events: prototype testing opportunities
- Prize Challenges: competitive technical challenges with awards

DELIA'S PROFILE:
- Manufactures CCF (continuous carbon fiber) 3D-printed drone frames and airframes
- 22 miles from Eglin AFB, 28 miles from Hurlburt Field (AFSOC HQ)
- Interceptor v1.2: [specification omitted from the public copy]
- Target missions per DAWG plan: [omitted from the public copy]
- Goal: establish SOFWERX relationship as Phase 1 DAWG action (Month 2-3)

SCORING RULES:
9-10: Directly relevant to small UAS, attritable drone, airframe manufacturing, CCF/AM materials, or DAWG/SOCOM autonomous systems. Delia should respond immediately.
7-8:  UAS-adjacent, autonomous systems, drone technology, or SOFWERX event Delia should attend (Tech Tuesday, relevant Collaboration Event).
5-6:  Defense manufacturing, advanced materials, or rapid prototyping that Delia could stretch toward.
3-4:  Defense tech but not UAS/drone/manufacturing focused.
1-2:  Unrelated (cyber, logistics, medical, EOD without UAS angle).

Also provide a one-sentence gauntlet_fit note: does this engagement align with Delia's Interceptor v1.2 specs (see the specification)?

Respond ONLY in JSON: [{"index":1,"score":7,"summary":"Why relevant.","gauntlet_fit":"How it maps to Interceptor v1.2 or DAWG mission."}]

ITEMS:
${summaries}`;

    try {
      const text = await callClaude(env, prompt);
      const scores = JSON.parse(text.replace(/```json|```/g, "").trim());
      scores.forEach(s => {
        const o = batch[s.index - 1];
        if (o) {
          o.relevanceScore   = s.score;
          o.relevanceSummary = s.summary;
          o.gauntletFit      = s.gauntlet_fit || "";
          scored.push(o);
        }
      });
      await trackUsage(env, "claude_calls", 1);
    } catch (e) {
      batch.forEach(o => { o.relevanceScore = 4; o.relevanceSummary = "Manual review needed."; o.gauntletFit = ""; scored.push(o); });
    }
  }
  return scored;
}

// ============================================================
// AFRL MUNITIONS DIRECTORATE SCRAPER
// Posts BAAs, Industry Days, and open topics on afrl.af.mil
// ============================================================
async function runAFRLScan(env) {
  const afrlPages = [
    "https://www.afrl.af.mil/Divisions/Munitions-Directorate/",
    "https://www.afrl.af.mil/News/",
    "https://www.afrl.af.mil/Portals/90/", // AFRL RW BAA page
  ];

  // Also check SAM for AFRL-issued BAAs — they do post some there
  const { postedFrom, postedTo } = dateRange(14);
  let rawItems = [];

  // Web scrape AFRL pages
  for (const pageUrl of afrlPages) {
    try {
      const resp = await fetch(pageUrl, {
        headers: { "User-Agent": "Delia-Procurement-Monitor/6.0 (federal contractor research)" }
      });
      if (!resp.ok) continue;
      const html = await resp.text();

      // Extract links and their surrounding text
      const linkPattern = /<a[^>]+href="([^"]*(?:baa|broad|industry|solicitation|announcement|rfp|rfi|topic|munition|drone|UAS|autonomous)[^"]*)"[^>]*>([^<]{5,120})<\/a>/gi;
      let match;
      while ((match = linkPattern.exec(html)) !== null) {
        const [, href, title] = match;
        if (!title.trim()) continue;
        const fullUrl = href.startsWith("http") ? href : `https://www.afrl.af.mil${href}`;
        const id = `afrl_${Buffer.from(fullUrl).toString("base64").substring(0, 32)}`;
        rawItems.push({ id, title: title.trim(), url: fullUrl, snippet: "", closeDate: "", source: "afrl_web" });
      }

      // Also grab any news items
      const newsPattern = /<(?:h2|h3)[^>]*>\s*(?:<a[^>]+href="([^"]+)"[^>]*>)?([^<]{10,100})(?:<\/a>)?\s*<\/(?:h2|h3)>/gi;
      while ((match = newsPattern.exec(html)) !== null) {
        const [, href, title] = match;
        if (!title.trim() || !href) continue;
        const fullUrl = href.startsWith("http") ? href : `https://www.afrl.af.mil${href}`;
        const id = `afrl_news_${Buffer.from(fullUrl).toString("base64").substring(0, 28)}`;
        if (!rawItems.find(i => i.id === id)) {
          rawItems.push({ id, title: title.trim(), url: fullUrl, snippet: "", closeDate: "", source: "afrl_news" });
        }
      }
    } catch (e) {
      console.error(`AFRL fetch error ${pageUrl}: ${e.message}`);
    }
  }

  // Also query SAM for AFRL Munitions Directorate solicitations
  const afrlSAMTerms = [
    "AFRL Munitions",
    "RW BAA",
    "munitions directorate",
    "autonomous weapons",
    "precision strike autonomous",
  ];
  for (const term of afrlSAMTerms) {
    try {
      const results = await querySAM(env, { postedFrom, postedTo, limit: 25, offset: 0, q: term });
      const afrlResults = results.filter(r =>
        (r.fullParentPathName || "").toUpperCase().includes("AFRL") ||
        (r.fullParentPathName || "").toUpperCase().includes("AIR FORCE RESEARCH")
      );
      for (const r of afrlResults) {
        rawItems.push({
          id: `afrl_sam_${r.noticeId}`,
          title: r.title || "Untitled",
          url: `https://sam.gov/opp/${r.noticeId}/view`,
          snippet: (r.description || "").substring(0, 400),
          closeDate: r.responseDeadLine || "",
          source: "sam"
        });
      }
    } catch (e) {}
  }
  await trackUsage(env, "sam_calls", afrlSAMTerms.length);

  if (rawItems.length === 0) return { status: "complete", channel: "afrl", scraped: 0, new: 0, stored: 0 };

  // Deduplicate
  const seen = new Map();
  for (const item of rawItems) if (!seen.has(item.id)) seen.set(item.id, item);
  const unique = Array.from(seen.values());

  // Filter to new only
  const newItems = [];
  for (const item of unique) {
    try {
      const existing = await env.DB.prepare("SELECT id FROM afrl_opportunities WHERE id=?").bind(item.id).first();
      if (!existing) newItems.push(item);
    } catch { newItems.push(item); }
  }

  if (newItems.length === 0) return { status: "complete", channel: "afrl", scraped: unique.length, new: 0, stored: 0 };

  // Score with Claude
  const scored = await scoreAFRLItems(env, newItems);

  let stored = 0;
  for (const item of scored) {
    if ((item.relevanceScore || 0) < 5) continue;
    try {
      await env.DB.prepare(`
        INSERT OR IGNORE INTO afrl_opportunities
          (id, title, url, close_date, description_snippet, relevance_score, relevance_summary)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).bind(
        item.id, item.title, item.url, item.closeDate || "",
        item.snippet || "", item.relevanceScore || 0, item.relevanceSummary || ""
      ).run();
      stored++;
    } catch (e) {}
  }

  return { status: "complete", channel: "afrl", scraped: unique.length, new: newItems.length, stored };
}

async function scoreAFRLItems(env, items) {
  const scored = [];
  for (const batch of chunkArray(items, 8)) {
    const summaries = batch.map((o, i) =>
      `[${i+1}] Title: ${o.title}\nURL: ${o.url}\nSnippet: ${o.snippet.substring(0, 250)}`
    ).join("\n\n");

    const prompt = `You are scoring AFRL Munitions Directorate opportunities for Delia Distributing Inc. (CAGE 11T94, Freeport FL).

AFRL Munitions Directorate (RW) is at Eglin AFB, FL — 22 miles from Delia's facility.
RW develops precision strike weapons, autonomous munitions, and emerging weapons systems.
Key programs: AFRL RW BAAs, Industry Days, small business outreach, autonomous systems R&D.

DELIA'S PROFILE:
- CCF 3D-printed drone frames and airframes — attritable, expendable platforms
- Interceptor v1.2: [specification omitted from the public copy]
- Geographic adjacency: Eglin is Delia's nearest major installation
- Goal per DAWG plan: AFRL Industry Day attendance (Month 4), Title III unsolicited proposal (Month 6)

SCORING RULES:
9-10: AFRL RW BAA, Industry Day, or open topic directly relevant to autonomous weapons, attritable UAS airframes, or CCF/AM manufacturing. Delia must respond.
7-8:  AFRL RW opportunity touching autonomous systems, small UAS, precision strike, or advanced manufacturing. Attend or submit white paper.
5-6:  AFRL opportunity adjacent to Delia's capability — advanced materials, rapid prototyping, propulsion.
3-4:  AFRL but different directorate (sensors, ISR, space) with indirect relevance.
1-2:  Unrelated AFRL work or other agency.

Respond ONLY in JSON: [{"index":1,"score":7,"summary":"Why relevant to Delia and DAWG plan."}]

ITEMS:
${summaries}`;

    try {
      const text = await callClaude(env, prompt);
      const scores = JSON.parse(text.replace(/```json|```/g, "").trim());
      scores.forEach(s => {
        const o = batch[s.index - 1];
        if (o) { o.relevanceScore = s.score; o.relevanceSummary = s.summary; scored.push(o); }
      });
      await trackUsage(env, "claude_calls", 1);
    } catch (e) {
      batch.forEach(o => { o.relevanceScore = 4; o.relevanceSummary = "Manual review needed."; scored.push(o); });
    }
  }
  return scored;
}

// ============================================================
// GAUNTLET FIT-ASSESSMENT
// Called on DAWG items scoring 8+ — second Claude pass
// comparing against Interceptor v1.2 documented specs
// ============================================================
async function assessGauntletFit(env, item) {
  const INTERCEPTOR_SPECS = `
[Airframe specification omitted from the public copy. Put your own product specification here.]
`;

  const prompt = `You are a defense procurement analyst assessing fit between a solicitation and a specific vendor platform.

${INTERCEPTOR_SPECS}

SOLICITATION:
Title: ${item.title}
Agency: ${item.agency || item.fullParentPathName || ""}
Description: ${(item.description_snippet || item.relevanceSummary || "").substring(0, 500)}

Assess:
1. Does this solicitation's performance requirements align with Interceptor v1.2 specs?
2. What specific requirement gaps exist (range, payload, speed, autonomy level)?
3. What is the probability Delia can bid competitively as a prime or sub?

Respond in JSON only:
{
  "fit_score": 1-10,
  "aligned_specs": ["list of specs that match"],
  "gaps": ["list of gaps or unknowns"],
  "bid_posture": "prime" | "sub" | "too_early" | "no_fit",
  "action": "one sentence on what Robert should do"
}`;

  try {
    const text = await callClaude(env, prompt);
    const result = JSON.parse(text.replace(/```json|```/g, "").trim());
    await trackUsage(env, "claude_calls", 1);
    return result;
  } catch (e) {
    return { fit_score: 0, gaps: ["Assessment failed"], bid_posture: "unknown", action: "Manual review required." };
  }
}


async function runWeeklyBrief(env) {
  const now = new Date();
  const dayOfWeek = now.getUTCDay();

  // Gate: only send Sun–Thu (0–4)
  if (!DELIA_CONFIG.brief_days.includes(dayOfWeek)) {
    console.log(`Brief suppressed — day ${dayOfWeek} not in allowed window (Sun–Thu).`);
    return { status: "suppressed", reason: "day_of_week" };
  }

  const today    = now.toISOString().split("T")[0];
  const dateStr  = now.toLocaleDateString("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric" });

  // ── Pull top items by score, unbriefed, across all channels ──

  // SAM + DAWG opportunities (channel column distinguishes them)
  const samRows = await env.DB.prepare(`
    SELECT * FROM opportunities
    WHERE briefed=0 AND relevance_score>=?
    ORDER BY relevance_score DESC, first_seen_at DESC
    LIMIT 20
  `).bind(DELIA_CONFIG.min_brief_score).all();

  // Run Gauntlet fit-assessment on any DAWG items scoring 8+
  const dawgHighItems = (samRows.results || []).filter(o => o.channel === "dawg" && o.relevance_score >= 8);
  const gauntletFits = {};
  for (const item of dawgHighItems) {
    try {
      const fit = await assessGauntletFit(env, item);
      gauntletFits[item.id] = fit;
    } catch (e) {}
  }

  // DIBBS — AM-authorized or unknown only
  const dibbsRows = await env.DB.prepare(`
    SELECT * FROM dibbs_rfqs
    WHERE briefed=0 AND relevance_score>=?
      AND (l31_status='explicitly_authorized' OR l31_status='unknown' OR l31_status IS NULL)
    ORDER BY relevance_score DESC
    LIMIT 10
  `).bind(DELIA_CONFIG.min_brief_score).all();

  // Minerals
  const mineralRows = await env.DB.prepare(`
    SELECT * FROM mineral_opportunities
    WHERE briefed=0 AND relevance_score>=?
    ORDER BY relevance_score DESC
    LIMIT 10
  `).bind(DELIA_CONFIG.min_brief_score).all();

  // Prime awards
  const primeRows = await env.DB.prepare(`
    SELECT * FROM prime_awards
    WHERE briefed=0
    ORDER BY award_date DESC
    LIMIT 5
  `).all();

  // ESA candidates (log-only, no score gate)
  const esaRows = await env.DB.prepare(`
    SELECT * FROM dibbs_rfqs
    WHERE briefed=0 AND l31_status='esa_candidate'
    ORDER BY created_at DESC LIMIT 5
  `).all();

  // SOFWERX engagements
  const sofwerxRows = await env.DB.prepare(`
    SELECT * FROM sofwerx_engagements
    WHERE briefed=0 AND relevance_score>=?
    ORDER BY relevance_score DESC LIMIT 5
  `).bind(DELIA_CONFIG.min_brief_score).all();

  // AFRL opportunities
  const afrlRows = await env.DB.prepare(`
    SELECT * FROM afrl_opportunities
    WHERE briefed=0 AND relevance_score>=?
    ORDER BY relevance_score DESC LIMIT 5
  `).bind(DELIA_CONFIG.min_brief_score).all();

  // Deadlines this week
  const nextWeek = new Date(Date.now() + 7 * 864e5).toISOString().split("T")[0];
  const deadlineRows = await env.DB.prepare(`
    SELECT * FROM opportunities
    WHERE response_deadline>=? AND response_deadline<=? AND relevance_score>=6
    ORDER BY response_deadline ASC LIMIT 5
  `).bind(today, nextWeek).all();

  // ── Merge and rank to top 5 across SAM+DAWG+DIBBS+minerals+SOFWERX+AFRL ──
  const allItems = [];
  for (const o of (samRows.results || [])) {
    allItems.push({ ...o, _table: "sam", _label: o.channel === "dawg" ? "🎯 DAWG" : "📄 SAM", _color: o.channel === "dawg" ? "#7d3c98" : "#1a5276", _fit: o.channel === "dawg" ? gauntletFits[o.id] : null });
  }
  for (const o of (dibbsRows.results || [])) {
    allItems.push({ ...o, title: o.part_name || o.title, _table: "dibbs", _label: "🔩 DLA/DIBBS", _color: "#1e8449", _fit: null });
  }
  for (const o of (mineralRows.results || [])) {
    allItems.push({ ...o, _table: "minerals", _label: "⛏️ Minerals", _color: "#7e5109", _fit: null });
  }
  for (const o of (sofwerxRows.results || [])) {
    allItems.push({ ...o, _table: "sofwerx", _label: "🤖 SOFWERX", _color: "#1a7a4a", _fit: null });
  }
  for (const o of (afrlRows.results || [])) {
    allItems.push({ ...o, _table: "afrl", _label: "🚀 AFRL RW", _color: "#1f4e79", _fit: null });
  }

  // Sort by score descending, take top 5
  allItems.sort((a, b) => (b.relevance_score || 0) - (a.relevance_score || 0));
  const top5 = allItems.slice(0, DELIA_CONFIG.max_brief_items);

  // Stats for header
  const samTotal      = (await env.DB.prepare("SELECT COUNT(*) as c FROM opportunities").first())?.c || 0;
  const dibbsTotal    = (await env.DB.prepare("SELECT COUNT(*) as c FROM dibbs_rfqs").first())?.c || 0;
  const mineralTotal  = (await env.DB.prepare("SELECT COUNT(*) as c FROM mineral_opportunities").first())?.c || 0;
  const highRel       = (await env.DB.prepare("SELECT COUNT(*) as c FROM opportunities WHERE relevance_score>=7").first())?.c || 0;
  const dawgCount     = (await env.DB.prepare("SELECT COUNT(*) as c FROM opportunities WHERE channel='dawg'").first())?.c || 0;
  const sofwerxTotal  = (await env.DB.prepare("SELECT COUNT(*) as c FROM sofwerx_engagements").first())?.c || 0;
  const afrlTotal     = (await env.DB.prepare("SELECT COUNT(*) as c FROM afrl_opportunities").first())?.c || 0;

  // ── Build HTML ──────────────────────────────────────────────
  const topRows = top5.map(o => {
    const fit = o._fit;
    const fitBlock = fit ? `
      <div style="margin-top:8px;padding:8px;background:#f5eef8;border-left:3px solid #7d3c98;border-radius:3px;font-size:12px;">
        <strong>Gauntlet Fit: ${fit.fit_score || "?"}/10</strong> — ${fit.bid_posture || ""}<br>
        ${fit.action || ""}<br>
        ${(fit.gaps || []).length > 0 ? `<span style="color:#888;">Gaps: ${fit.gaps.join(", ")}</span>` : ""}
      </div>` : "";
    return `
    <tr style="border-bottom:1px solid #e0e0e0;">
      <td style="padding:12px;vertical-align:top;width:60px;">
        <span style="background:${scoreColor(o.relevance_score)};color:white;border-radius:4px;padding:3px 8px;font-weight:bold;">${o.relevance_score}/10</span>
      </td>
      <td style="padding:12px;">
        <div style="font-size:11px;color:${o._color};font-weight:bold;">${o._label}</div>
        <a href="${o.url}" style="color:${o._color};font-weight:bold;font-size:15px;">${o.title || "Untitled"}</a><br>
        <span style="color:#555;font-size:13px;">${o.agency || o.fullParentPathName || ""}</span><br>
        <span style="font-size:13px;">${o.relevance_summary || o.relevanceSummary || ""}</span><br>
        <span style="font-size:12px;color:#888;">
          ${o.response_deadline || o.close_date ? `<strong>Due:</strong> ${o.response_deadline || o.close_date}` : "<em>No deadline listed</em>"}
          ${o.set_aside ? ` | <strong>Set-Aside:</strong> ${o.set_aside}` : ""}
          ${o.l31_status ? ` | <strong>L31:</strong> ${o.l31_status}` : ""}
        </span>
        ${fitBlock}
      </td>
    </tr>`;
  }).join("");

  const mineralSection = (mineralRows.results || []).length > 0 ? `
    <div style="padding:16px 20px 0;">
      <h3 style="margin:0 0 10px 0;color:#7e5109;">⛏️ Minerals — NDS & DLA Strategic Materials</h3>
      <table style="width:100%;border-collapse:collapse;">
        ${(mineralRows.results || []).slice(0,3).map(o => `
          <tr style="border-bottom:1px solid #e0e0e0;">
            <td style="padding:10px;vertical-align:top;width:55px;">
              <span style="background:${scoreColor(o.relevance_score)};color:white;border-radius:4px;padding:2px 7px;font-weight:bold;">${o.relevance_score}/10</span>
            </td>
            <td style="padding:10px;">
              <a href="${o.url}" style="color:#7e5109;font-weight:bold;">${o.title}</a><br>
              <span style="color:#666;font-size:13px;">${o.agency || ""}</span><br>
              <span style="font-size:13px;">${o.relevance_summary || ""}</span>
            </td>
          </tr>
        `).join("")}
      </table>
    </div>
  ` : "";

  const esaSection = (esaRows.results || []).length > 0 ? `
    <div style="padding:16px 20px 0;">
      <h3 style="margin:0 0 8px 0;color:#566573;">📚 ESA Qualification Candidates (long-game)</h3>
      <table style="width:100%;border-collapse:collapse;">
        ${(esaRows.results || []).map(o => `
          <tr style="border-bottom:1px solid #eee;">
            <td style="padding:8px 10px;">
              <a href="${o.url}" style="color:#566573;">${o.part_name || o.title}</a>
              <span style="font-size:11px;color:#888;"> · ${o.solicitation_number || ""}</span>
            </td>
          </tr>
        `).join("")}
      </table>
      <div style="font-size:11px;color:#888;padding:4px 0;">L31-excluded parts worth pursuing via ESA qualification for future buys.</div>
    </div>
  ` : "";

  const primeSection = (primeRows.results || []).length > 0 ? `
    <div style="padding:16px 20px 0;">
      <h3 style="margin:0 0 10px 0;color:#7d3c98;">🤝 Prime Subcontracting Targets</h3>
      <table style="width:100%;border-collapse:collapse;">
        ${(primeRows.results || []).map(o => `
          <tr style="border-bottom:1px solid #e0e0e0;">
            <td style="padding:10px;">
              <a href="${o.url}" style="color:#7d3c98;font-weight:bold;">${o.title}</a><br>
              <span style="color:#7d3c98;font-size:13px;font-weight:bold;">Prime: ${o.awardee || "Unknown"}</span>
            </td>
          </tr>
        `).join("")}
      </table>
    </div>
  ` : "";

  const deadlineSection = (deadlineRows.results || []).length > 0 ? `
    <div style="padding:16px 20px 0;">
      <h3 style="margin:0 0 10px 0;color:#c0392b;">⏰ Deadlines This Week</h3>
      <table style="width:100%;border-collapse:collapse;">
        ${(deadlineRows.results || []).map(o => `
          <tr style="border-bottom:1px solid #eee;">
            <td style="padding:8px 10px;color:#c0392b;font-weight:bold;white-space:nowrap;">${o.response_deadline}</td>
            <td style="padding:8px 10px;"><a href="${o.url}" style="color:#1a5276;">${o.title}</a></td>
          </tr>
        `).join("")}
      </table>
    </div>
  ` : "";

  const sofwerxSection = (sofwerxRows.results || []).length > 0 ? `
    <div style="padding:16px 20px 0;">
      <h3 style="margin:0 0 10px 0;color:#1a7a4a;">🤖 SOFWERX Open Engagements</h3>
      <table style="width:100%;border-collapse:collapse;">
        ${(sofwerxRows.results || []).map(o => `
          <tr style="border-bottom:1px solid #e0e0e0;">
            <td style="padding:10px;vertical-align:top;width:55px;">
              <span style="background:${scoreColor(o.relevance_score)};color:white;border-radius:4px;padding:2px 7px;font-weight:bold;">${o.relevance_score}/10</span>
            </td>
            <td style="padding:10px;">
              <a href="${o.url}" style="color:#1a7a4a;font-weight:bold;">${o.title}</a><br>
              <span style="font-size:13px;">${o.relevance_summary || ""}</span>
              ${o.gauntlet_fit ? `<br><span style="font-size:12px;color:#7d3c98;font-style:italic;">Interceptor fit: ${o.gauntlet_fit}</span>` : ""}
              ${o.close_date ? `<br><span style="font-size:12px;color:#888;"><strong>Closes:</strong> ${o.close_date}</span>` : ""}
            </td>
          </tr>
        `).join("")}
      </table>
    </div>
  ` : "";

  const afrlSection = (afrlRows.results || []).length > 0 ? `
    <div style="padding:16px 20px 0;">
      <h3 style="margin:0 0 10px 0;color:#1f4e79;">🚀 AFRL Munitions Directorate (Eglin)</h3>
      <table style="width:100%;border-collapse:collapse;">
        ${(afrlRows.results || []).map(o => `
          <tr style="border-bottom:1px solid #e0e0e0;">
            <td style="padding:10px;vertical-align:top;width:55px;">
              <span style="background:${scoreColor(o.relevance_score)};color:white;border-radius:4px;padding:2px 7px;font-weight:bold;">${o.relevance_score}/10</span>
            </td>
            <td style="padding:10px;">
              <a href="${o.url}" style="color:#1f4e79;font-weight:bold;">${o.title}</a><br>
              <span style="font-size:13px;">${o.relevance_summary || ""}</span>
              ${o.close_date ? `<br><span style="font-size:12px;color:#888;"><strong>Closes:</strong> ${o.close_date}</span>` : ""}
            </td>
          </tr>
        `).join("")}
      </table>
    </div>
  ` : "";

  const noNew = top5.length === 0 && (mineralRows.results || []).length === 0 && (sofwerxRows.results || []).length === 0 && (afrlRows.results || []).length === 0;

  const html = `
<div style="font-family:Arial,sans-serif;max-width:700px;margin:0 auto;">
  <div style="background:#1a5276;color:white;padding:20px;">
    <h1 style="margin:0;font-size:22px;">☀️ Good Morning, Robert</h1>
    <p style="margin:4px 0 0 0;font-size:13px;opacity:0.85;">Weekly Procurement Brief — ${dateStr}</p>
  </div>

  <div style="background:#eaf2f8;padding:12px 20px;font-size:13px;">
    📄 <strong>${samTotal}</strong> SAM &nbsp;|&nbsp;
    🎯 <strong>${dawgCount}</strong> DAWG &nbsp;|&nbsp;
    🤖 <strong>${sofwerxTotal}</strong> SOFWERX &nbsp;|&nbsp;
    🚀 <strong>${afrlTotal}</strong> AFRL &nbsp;|&nbsp;
    🔩 <strong>${dibbsTotal}</strong> DLA &nbsp;|&nbsp;
    ⛏️ <strong>${mineralTotal}</strong> minerals &nbsp;|&nbsp;
    ⭐ <strong>${highRel}</strong> high-relevance
  </div>

  ${deadlineSection}

  ${top5.length > 0 ? `
  <div style="padding:16px 20px 0;">
    <h3 style="margin:0 0 10px 0;color:#1a5276;">🏆 Top ${top5.length} This Week (Score 7+)</h3>
    <table style="width:100%;border-collapse:collapse;background:#fafafa;">${topRows}</table>
  </div>
  ` : ""}

  ${mineralSection}
  ${sofwerxSection}
  ${afrlSection}
  ${esaSection}
  ${primeSection}

  ${noNew ? `<div style="padding:20px;color:#666;text-align:center;">No new high-relevance items this week. Monitor running normally.</div>` : ""}

  <div style="padding:10px 20px;background:#eaf2f8;font-size:12px;color:#555;">
    💡 Sources Sought &amp; RFIs are pre-solicitation — respond now to shape requirements.<br>
    ⛏️ NDS BAA contact: <a href="mailto:nds-baa-contact@example.gov">nds-baa-contact@example.gov</a> (open through Jan 2029)<br>
    🎯 DAWG/DDP: Watching for Gauntlet 2 — high-scoring items include Interceptor v1.2 fit assessment.<br>
    🤖 SOFWERX: <a href="https://www.sofwerx.org/open-engagements/">sofwerx.org/open-engagements</a> — register as industry partner (Month 2-3 action)<br>
    🚀 AFRL RW: 22 miles away — Industry Day target Month 4 per DAWG plan.
  </div>

  <div style="padding:12px 20px;font-size:11px;color:#999;background:#f0f0f0;border-radius:0 0 6px 6px;">
    Delia Distributing Inc. • CAGE: 11T94 • UEI: DPU2R4WBFXV9 • delia.farm
  </div>
</div>`;

  let emailStatus = "sent";
  try {
    await sendEmail(env, { subject: `[Delia Weekly] ${dateStr} — ${top5.length} top item${top5.length === 1 ? "" : "s"}`, html });
    await trackUsage(env, "emails_sent", 1);
  } catch (e) {
    emailStatus = `email_failed: ${e.message}`;
    console.error(`Email send failed: ${e.message}`);
  }

  // Mark all pulled items as briefed
  for (const o of (samRows.results || []))       await env.DB.prepare("UPDATE opportunities SET briefed=1 WHERE id=?").bind(o.id).run();
  for (const o of (dibbsRows.results || []))     await env.DB.prepare("UPDATE dibbs_rfqs SET briefed=1 WHERE id=?").bind(o.id).run();
  for (const o of (esaRows.results || []))       await env.DB.prepare("UPDATE dibbs_rfqs SET briefed=1 WHERE id=?").bind(o.id).run();
  for (const o of (mineralRows.results || []))   await env.DB.prepare("UPDATE mineral_opportunities SET briefed=1 WHERE id=?").bind(o.id).run();
  for (const o of (primeRows.results || []))     await env.DB.prepare("UPDATE prime_awards SET briefed=1 WHERE id=?").bind(o.id).run();
  for (const o of (sofwerxRows.results || []))   await env.DB.prepare("UPDATE sofwerx_engagements SET briefed=1 WHERE id=?").bind(o.id).run();
  for (const o of (afrlRows.results || []))      await env.DB.prepare("UPDATE afrl_opportunities SET briefed=1 WHERE id=?").bind(o.id).run();

  return { status: emailStatus, top_items: top5.length, date: dateStr };
}

// ============================================================
// EMAIL
// ============================================================
async function sendEmail(env, { subject, html }) {
  const resp = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": `Bearer ${env.RESEND_API_KEY}` },
    body: JSON.stringify({ from: "Delia Monitor <alerts@delia.farm>", to: [env.ALERT_EMAIL], subject, html })
  });
  if (!resp.ok) throw new Error(`Email failed: ${resp.status} - ${await resp.text()}`);
  console.log(`Email sent: ${subject}`);
}

// ============================================================
// STATUS / DEBUG
// ============================================================
async function getStats(env) {
  const today = new Date().toISOString().split("T")[0];
  return {
    sam: {
      total:        (await env.DB.prepare("SELECT COUNT(*) as c FROM opportunities").first())?.c || 0,
      dawg:         (await env.DB.prepare("SELECT COUNT(*) as c FROM opportunities WHERE channel='dawg'").first())?.c || 0,
      high_rel:     (await env.DB.prepare("SELECT COUNT(*) as c FROM opportunities WHERE relevance_score>=7").first())?.c || 0,
      unbriefed:    (await env.DB.prepare("SELECT COUNT(*) as c FROM opportunities WHERE briefed=0 AND relevance_score>=7").first())?.c || 0,
    },
    dibbs: {
      total:  (await env.DB.prepare("SELECT COUNT(*) as c FROM dibbs_rfqs").first())?.c || 0,
      by_l31: (await env.DB.prepare("SELECT l31_status,COUNT(*) as c FROM dibbs_rfqs GROUP BY l31_status").all()).results || [],
    },
    minerals: {
      total:     (await env.DB.prepare("SELECT COUNT(*) as c FROM mineral_opportunities").first())?.c || 0,
      high_rel:  (await env.DB.prepare("SELECT COUNT(*) as c FROM mineral_opportunities WHERE relevance_score>=7").first())?.c || 0,
      unbriefed: (await env.DB.prepare("SELECT COUNT(*) as c FROM mineral_opportunities WHERE briefed=0 AND relevance_score>=7").first())?.c || 0,
    },
    sofwerx: {
      total:     (await env.DB.prepare("SELECT COUNT(*) as c FROM sofwerx_engagements").first())?.c || 0,
      high_rel:  (await env.DB.prepare("SELECT COUNT(*) as c FROM sofwerx_engagements WHERE relevance_score>=7").first())?.c || 0,
      unbriefed: (await env.DB.prepare("SELECT COUNT(*) as c FROM sofwerx_engagements WHERE briefed=0 AND relevance_score>=7").first())?.c || 0,
    },
    afrl: {
      total:     (await env.DB.prepare("SELECT COUNT(*) as c FROM afrl_opportunities").first())?.c || 0,
      high_rel:  (await env.DB.prepare("SELECT COUNT(*) as c FROM afrl_opportunities WHERE relevance_score>=7").first())?.c || 0,
      unbriefed: (await env.DB.prepare("SELECT COUNT(*) as c FROM afrl_opportunities WHERE briefed=0 AND relevance_score>=7").first())?.c || 0,
    },
    primes:   { total: (await env.DB.prepare("SELECT COUNT(*) as c FROM prime_awards").first())?.c || 0 },
    today_usage: await env.DB.prepare("SELECT * FROM api_usage WHERE date=?").bind(today).first() || { sam_calls: 0, claude_calls: 0, emails_sent: 0 },
    recent_high: (await env.DB.prepare("SELECT id,title,relevance_score,channel,agency FROM opportunities WHERE relevance_score>=7 ORDER BY first_seen_at DESC LIMIT 10").all()).results || []
  };
}

async function debugAll(env) {
  const { postedFrom, postedTo } = dateRange(7);
  const r = {};
  try {
    const resp = await fetch(`${SAM_API_BASE}?api_key=${env.SAM_API_KEY}&limit=3&offset=0&postedFrom=${postedFrom}&postedTo=${postedTo}`);
    const data = await resp.json();
    r.sam_api = { status: resp.status, works: resp.status === 200, totalRecords: data.totalRecords };
  } catch (e) { r.sam_api = { error: e.message }; }

  try {
    const resp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": env.CLAUDE_API_KEY, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: "claude-haiku-4-5-20251001", max_tokens: 10, messages: [{ role: "user", content: "ping" }] })
    });
    r.claude_api = { status: resp.status, works: resp.status === 200 };
  } catch (e) { r.claude_api = { error: e.message }; }

  try {
    const resp = await fetch("https://api.resend.com/domains", { headers: { "Authorization": `Bearer ${env.RESEND_API_KEY}` } });
    r.resend_api = { status: resp.status, works: resp.status === 200 };
  } catch (e) { r.resend_api = { error: e.message }; }

  r.database = {
    sam_opportunities:    (await env.DB.prepare("SELECT COUNT(*) as c FROM opportunities").first())?.c || 0,
    dawg_opportunities:   (await env.DB.prepare("SELECT COUNT(*) as c FROM opportunities WHERE channel='dawg'").first())?.c || 0,
    dibbs_rfqs:           (await env.DB.prepare("SELECT COUNT(*) as c FROM dibbs_rfqs").first())?.c || 0,
    prime_awards:         (await env.DB.prepare("SELECT COUNT(*) as c FROM prime_awards").first())?.c || 0,
    mineral_opportunities:(await env.DB.prepare("SELECT COUNT(*) as c FROM mineral_opportunities").first())?.c || 0,
  };

  return r;
}

// ============================================================
// UTILITIES
// ============================================================
function dateRange(days) {
  const today    = new Date();
  const fromDate = new Date(today);
  fromDate.setDate(fromDate.getDate() - days);
  return { postedFrom: formatDateSAM(fromDate), postedTo: formatDateSAM(today) };
}

function formatDateSAM(d) {
  return `${String(d.getMonth()+1).padStart(2,"0")}/${String(d.getDate()).padStart(2,"0")}/${d.getFullYear()}`;
}

function deduplicateBy(arr, key) {
  const seen = new Map();
  for (const item of arr) if (item[key] && !seen.has(item[key])) seen.set(item[key], item);
  return Array.from(seen.values());
}

async function filterNew(env, items, table, idCol, keyFn) {
  const newItems = [];
  for (const item of items) {
    const key = keyFn(item);
    if (!key) continue;
    try {
      const existing = await env.DB.prepare(`SELECT ${idCol} FROM ${table} WHERE ${idCol}=?`).bind(key).first();
      if (!existing) newItems.push(item);
    } catch { newItems.push(item); }
  }
  return newItems;
}

function chunkArray(arr, size) {
  const chunks = [];
  for (let i = 0; i < arr.length; i += size) chunks.push(arr.slice(i, i + size));
  return chunks;
}

function scoreColor(score) {
  if (score >= 8) return "#27ae60";
  if (score >= 6) return "#2980b9";
  if (score >= 4) return "#f39c12";
  return "#95a5a6";
}

function arrayBufferToBase64(buf) {
  let binary = "";
  const bytes = new Uint8Array(buf), chunk = 32768;
  for (let i = 0; i < bytes.length; i += chunk)
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  return btoa(binary);
}

async function trackUsage(env, field, count) {
  const today = new Date().toISOString().split("T")[0];
  try {
    await env.DB.prepare(
      `INSERT INTO api_usage (date,${field}) VALUES (?,?) ON CONFLICT(date) DO UPDATE SET ${field}=${field}+?`
    ).bind(today, count, count).run();
  } catch (e) {}
}

export { index_default as default };
