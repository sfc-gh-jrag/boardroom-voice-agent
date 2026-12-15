# Snowy demo narratives

One story per customer: **Provider** (a three-campus hospital system) and **Payer** (Cascadia Health Plan). Each one shows the whole product: analytics, digging into a metric, revising the chart by voice, checking the numbers against the room's own documents and opening the cited page, then assigning actions.

**Three ways to run each story**
- **Full** (about 9 min): every beat.
- **Quick** (about 5 min): the **6-question path** at the top of each story, wrap-up included. Run on the live app on 12-15, all six passed in both rooms.
- **Document-led** (about 5 min, for governance, contracting or finance audiences): the beat order given at the end of each story.

**Validation.** Beats without a mark were run live on the deployed app and checked against the data and documents (12-10). Chart revisions were re-run live on 12-14 (`app/server/test/refine.live.ts`). **†** = not yet run live; rehearse it once.

The data behind each number is in `DEMO_DATA_STORY.md`. Older scripts and bonus modules (Medicaid, Stars) are in `TALK_TRACKS.md`.

---

## Before every demo
1. Open Settings. If it says "N days behind today", click **Refresh data**. Dates move forward; numbers and stories stay identical. The documents are undated, so they never need refreshing.
2. Click **Reset demo** so the wrap-up covers only this story.
3. Pick the domain and turn hands-free on.

## How it behaves
- **Opening.** The room opens on "Good morning. What do you want to know?" with no chart, and Snowy greets with the same line. The first question builds the screen; let the room see that happen.
- **Wake word.** Start every new thread with "Hey Snowy". Follow-ups within about 45 s don't need it, and Snowy understands "that policy", "those delays" or "the same agreement" from the turn before.
- **Every answer is a Snowflake lookup.** Snowy has no briefing: each figure she says comes from a query made for that question ("what should we worry about?" builds the five storyline tiles live).
- **Timing.** Live-SQL turns take 1 to 2 s. Agent and document turns take 20 to 35 s; fill the gap with the presenter line.
- **Chart revisions.** Snowy can change the chart on screen: by campus or region ("split this by regions", "break it out by campuses", "per LOB"), one campus or region ("just West"), the period ("last 30 days"), weekly or daily, bar or line, labels, legend, pie, table, and "make it clearer". She reports what the app put on screen; she doesn't see pixels.
- **Documents.** Questions that mention a *policy, contract, agreement, playbook, criteria* or *what does ... say* are answered from the documents. Snowy names the document and page and shows **Sources** chips. To open the real page with the cited lines highlighted, tap a chip or say **"Snowy, open the document"**. "Show me page two", "next page" and "close it" also work. Say it to the room: "That's not Snowy's opinion, that's page 2 of our policy."
- **Typed fallback.** If the room can't hear, use the typed box (keyboard icon). It uses the same routes.

**The line that ties it together:** "The data tells us where it broke. The documents tell us what we agreed to do about it. Snowy put both on one screen and showed us the page."

---

# PROVIDER: "The ED isn't the problem"
**Audience:** COO, CMO, CNO, CFO.
**Story:** West ED boarding has doubled. It isn't staffing: discharges are stuck waiting on skilled-nursing beds, mostly for Medicare Advantage patients. Our own policy already says what to do, and our contract says the plan owes us a faster decision.

## 6-question path (about 5 min)
| # | Shows | Say | On screen / Snowy (live run 12-15) |
|---|---|---|---|
| 1 | Analytics | **Hey Snowy, what should we worry about today?** | Five storyline tiles; **West ED boarding 692 h**, discharges before noon 23%, Tele agency $240K. About 3 s. |
| 2 | Change the screen | **Show ED boarding on the screen, split by campuses** | One line per campus; **West worst at 692 h**. |
| 3 | Dig deeper | **Which payers are the SNF placement delays at West tied to? Show it as a pie chart** | Pie: **Medicare Advantage 91 of 184 (49%)**. About 17 s. |
| 4 | Document | **Under our placement policy, what status is West in, given how many discharges were held up waiting for a post-acute bed this week?** | **Red**: 57 held vs more than 20; COO recovery plan within one business day. Sources chip, Placement Policy p. 3: tap it to show the page. About 17 s. |
| 5 | Action | **Snowy, assign the COO a West discharge-before-noon recovery plan by Friday** | Action card. |
| 6 | Wrap-up | **Snowy, wrap up the meeting** | Summary, 1 decision, 1 action, watch list. About 4 s. |

The full story below is the 9-minute version.

## Act 1. Spot it
| # | Presenter line | Say | On screen / Snowy |
|---|---|---|---|
| 1 | "What's on fire?" | **Hey Snowy, what should we worry about today?** | 2x2 board: West ED boarding **692 h (+122%)**, West LWBS **5.7% (from 1.7%)**, Central falls **7 (+4)**, "inpatient flow is the bottleneck". |
| 2 | "Is it a staffing problem?" | **Is it a staffing problem? What is RN vacancy at West ED this week?** | **4%**, the same as last week and the 90-day average. Staffing is ruled out. |
| 3 | "How serious is this by our own rules?" | **West ED boarding is far above normal. According to the surge playbook, what level is West in and what must the COO do?** | Live chart of West daily boarding peaking at **117 h**, plus a board: **Level 3 surge** (100 to 129 h); the COO leads a daily 11:00 flow huddle. Source: Surge Playbook pp. 1-2. Data and document in one answer. |

## Act 2. Dig in and reshape the screen
| # | Presenter line | Say | On screen / Snowy |
|---|---|---|---|
| 4 | "Is it just West?" | **Show ED boarding on the screen, split by campuses** † (combined line; if it misfires, say "Show ED boarding on the screen", then "Split this by campuses") | One line per campus; **West worst at about 692 h this week**. |
| 5 | "Focus on West." | **Only West** | West alone. |
| 6 | "Make it readable for the room." | **Last 14 days as weekly bars** | Weekly bar chart. |
| 7 | "Watch these two together." | **Show ED boarding and discharges before noon at West side by side** | Boarding climbs to **117 h** a day while discharges before noon fall to about **8 to 10%**. |
| 8 | "Who are those patients?" | **Which payers are the SNF placement delays at West tied to? Show it as a pie chart** | 90-day pie: **Medicare Advantage 91 of 184 (49%)**. |
| 9 | "Now just this week." | **Just this week, as a pie** | **57 delays: MA 34 (60%), Medicare 12, Medicaid 9, Commercial 2.** |

## Act 3. What our paperwork says
| # | Presenter line | Say | On screen / Snowy |
|---|---|---|---|
| 10 | "We have a policy for this. Are we following it?" | **Under our placement policy, what status is West in, given how many discharges were held up waiting for a post-acute bed this week?** | **Red**: 57 held vs 9 last week, against the policy's "more than 20 in seven days". Red means a daily executive huddle, payer escalation for every held patient, and a COO recovery plan within one business day. Source: Placement Policy p. 3. |
| 11 | "Show us the page." | **Snowy, open the document** † | The policy page opens with the cited lines highlighted. |
| 12 | "Most of these are Medicare Advantage. What did the plan sign up to?" | **Close it.** Then: **Most of those delays are Medicare Advantage patients. What does our contract with the plan say about how fast they must decide?** | **24 h** for SNF-ready patients (expedited); 72 h standard; escalation acknowledged within 2 h. "Any MA patient held past 24 hours without a decision is a contract miss to escalate." Source: MA Agreement, Exhibit C pp. 1-2. |
| 13 | "If we push discharges faster, is that safe?" | **Does the surge playbook set a safety guardrail for discharging faster, and are West readmissions inside it?** | Guardrail: readmissions may not rise more than 2 points above the trailing 90-day average. West is **about 12% this week vs 11%**, average about 12%: inside it. Snowy notes the data starts in mid-September. Source: Surge Playbook p. 2. |
| 14 | "What's the bill?" | **What is the cost of the excess days at West this week?** | **161 excess days vs 72 last week.** Presenter: about 89 extra days x $2,750 (the per-day figure in our MA contract) is **about $245k a week**. |

## Act 4. Commit
| # | Presenter line | Say | On screen / Snowy |
|---|---|---|---|
| 15 | "The policy says the COO owes a plan within a day." | **Snowy, assign the COO a West discharge-before-noon recovery plan by Friday** | "COO owns ..., due Friday." Action card. |
| 16 | "And hold the plan to its contract." | **Snowy, log a follow-up for the CMO to run an SNF placement escalation for Medicare Advantage by next Wednesday** | "CMO owns ..., due Wednesday." |
| 17 | "Say it so it's on the record." | **Snowy, note the decision: we agree the root cause is SNF placement delays, not ED staffing** | "Root cause agreed" card (57 delays, about 60% MA, 161 excess days). |
| 18 | "Close it out." | **Snowy, wrap up the meeting** † | Headline KPI, decisions, action items, watch list. |

**So-what:** "The ED isn't understaffed. Beds don't open because post-acute placement stalled, mostly for Medicare Advantage. Our policy already put West in Red, which tells the COO what to do today. Our contract says the plan owes us a decision in 24 hours, and the fix is safe because readmissions are flat."

**Document-led order:** 3, 10, then **"And what does that policy require of the COO at that status?"** (a written recovery plan within one business day; the CMO owns payer escalation; any patient held 72 h brings in the COO and CMO the same day; Placement Policy pp. 2-3), then 11, 12, 13, 15, 18. Close: "Nobody in this room had to remember the policy. Snowy read it, checked West against it, and the actions came straight from page 3."

**Optional ripple (60 s):** **What's driving the Tele agency spend increase?** Agency **$240k vs $68k**; float pool **504 h to 0**. "Fix West discharges and the float pool comes home."

---

# PAYER: "The margin squeeze, and the revenue we're leaving behind"
**Audience:** CFO, CMO, VP Network, VP Stars.
**Story:** Medicare Advantage loss ratio is climbing because of GLP-1 volume, not price, driven by one fee-for-service group in the South. Our own policy already flags that group. And the same region stopped coding when its chart-review vendor fell short of its contract: revenue we can win back.

## 6-question path (about 5 min)
| # | Shows | Say | On screen / Snowy (live run 12-15) |
|---|---|---|---|
| 1 | Analytics | **Show me Medicare Advantage MLR on the screen** | MLR tile and chart: flat near 84% through September, climbing since October, **91% this week**. |
| 2 | Change the screen | **Can you show bar graphs by region, and just focus on the latest quarter** | Weekly bars by region, quarter to date; **South worst at 88%**. |
| 3 | Dig deeper | **Show weekly GLP-1 claims by provider group in the South as a line chart for the last 12 weeks** | **Pinecrest 44 to 66 a week**, Harborview flat near 40. About 20 s. |
| 4 | Document | **Does Pinecrest meet the review trigger in our GLP-1 policy?** | **Yes: +50% vs plan +21%**, against the policy's ">40% while the plan is under 25%". Sources chip, GLP-1 Policy p. 2: tap it to show the page. About 25 s. |
| 5 | Action | **Snowy, assign the CMO a GLP-1 step therapy and prior auth review for Pinecrest by next Wednesday** | Action card. |
| 6 | Wrap-up | **Snowy, wrap up** | Summary (South MA MLR 88% QTD, Pinecrest +50%, CMO review), 1 decision, 1 action, watch list. About 6 s. |

The full story below is the 9-minute version.

## Act 1. The number, and where it is
| # | Presenter line | Say | On screen / Snowy |
|---|---|---|---|
| 1 | "How bad is it?" | **Hey Snowy, what is Medicare Advantage MLR this quarter?** | **86%** QTD vs **84%** last quarter. |
| 2 | "Put it up." | **Show me Medicare Advantage MLR on the screen** | MA MLR, all regions, 180 days: flat near 84% through September, then climbing every week since October; about **91% this week**. |
| 3 | "Where is it coming from?" | **Can you show this split by regions** | One line per region; all three rise from October, **South first and steepest**. |
| 4 | "That's hard to read." | **Make it a bit clearer** | Weekly with labels and a legend: **South about 93%, North 90%, Central 89%** this week. |
| 5 | "Focus on South." | **Just South** | South alone: about 84% through September, **93% this week**. |

## Act 2. Price or volume, and who
| # | Presenter line | Say | On screen / Snowy |
|---|---|---|---|
| 6 | "Contracting or utilization?" | **Show GLP-1 utilizers and GLP-1 cost per utilizer side by side** | Utilizers and spend rising; cost per utilizer **flat at about $1,293**. Volume, not price. |
| 7 | "Who's driving it?" | **Show weekly GLP-1 claims by provider group in the South as a line chart for the last 12 weeks** | Six groups; **Pinecrest climbs fastest, 44 to 66 a week**. |
| 8 | "Just the two that matter." | **Just Pinecrest and Harborview** | **Pinecrest 44 to 66** (fee-for-service), **Harborview flat near 40** (value-based). |

## Act 3. What our paperwork says
| # | Presenter line | Say | On screen / Snowy |
|---|---|---|---|
| 9 | "Why would two groups behave so differently?" | **What do our provider group agreements say about GLP-1 prescribing for fee-for-service groups compared with value-based groups?** | Both must follow the GLP-1 policy. Value-based groups carry pharmacy cost in their total cost of care, so they have a reason to comply; fee-for-service groups don't, so the plan monitors claims. Sources: Provider Group Agreement Terms p. 2; GLP-1 Policy p. 2. |
| 10 | "Does Pinecrest cross our line?" | **Does Pinecrest meet the review trigger in our GLP-1 policy?** | **Yes.** Tiles: **Pinecrest +50%** (44 to 66) vs **plan +21%** (252 to 306), against the policy's ">40% for the group while the plan is under 25%". A table shows every group and whether it follows protocol. Source: GLP-1 Policy p. 2. |
| 11 | "Show us the page." | **Snowy, open the policy** | Page 2 opens with the trigger highlighted. |
| 12 | "And the criteria themselves?" | **Show me page one**, then **close it** | Page 1 (coverage criteria) opens, then the viewer closes and the screen is back. The policy has 2 pages and the trigger is on the last, so use "page one", not "next page". |
| 13 | "So what happens now?" | **What does our GLP-1 policy say happens to a group that is flagged for review?** | A notice, an education visit, and prior authorization for **all new starts for six months**; review by the pharmacy director. "This applies to Pinecrest." |

## Act 4. The offset
| # | Presenter line | Say | On screen / Snowy |
|---|---|---|---|
| 14 | "Is anything pushing the other way?" | **How is HCC gap closure by region?** | **South flatlines on October 1 at 49%**; North 65%, Central 63%. |
| 15 | "We pay a vendor for this. Are they delivering?" | **Is each region meeting the chart review minimum in our vendor agreement?** | Bar chart against the **70 a day** minimum: **South 11 a day, below it on all 47 business days this quarter: a service level failure.** Central about 73 and North about 81 comply. Sources: Chart Review Agreement pp. 1-2. |
| 16 | "Does that reach the CFO?" | **And under the same agreement, is South far enough behind on HCC gap closure to trigger a review with the CFO?** | **Yes**: South about 49% vs Central 63% and North 65%, 14 to 16 points behind; the agreement triggers a vendor and CFO review at more than 10 points. |

## Act 5. Commit
| # | Presenter line | Say | On screen / Snowy |
|---|---|---|---|
| 17 | "Pull the cost lever the policy gives us." | **Snowy, assign the CMO a GLP-1 step therapy and prior auth review for the South by next Wednesday** | "CMO owns ..., due Wednesday." |
| 18 | "And the revenue lever the contract gives us." | **Snowy, add an action for the CFO to restart South chart review coding by December 18** | "CFO owns ..., due December 18." |
| 19 | "Close it out." | **Snowy, wrap up** † | MA MLR QTD, a decision, 2 actions, watch list. |

**So-what:** "Price per utilizer is flat. One fee-for-service group in the South grew 50% while the plan grew 21%, and our own GLP-1 policy already flags it. In the same region our coding vendor has missed its contract minimum every day this quarter. Each 0.01 of risk score is worth about 1% of MA premium, so enforcing that contract offsets part of the cost pressure."

**Document-led order:** 9, 10, 11, 13, 15, 16, 17, 18, 19. Close: "Two partners, two contracts, two clear breaches, found in five minutes, each with the page that proves it."

---

## Recovery lines
- **"Nothing changed"** or the wrong chart: ask for one concrete change at a time, for example "Split this by regions", "Just West", "Last 30 days", "Show it as a bar chart".
- **A combined line misfires** (marked †): say each part separately.
- **A chart is hard to read:** "**Make it a bit clearer**" (long daily charts roll up to weekly with labels and a legend).
- **A pie covers 90 days when you wanted this week:** "**Just this week, as a pie**".
- **"By unit" on ED boarding** gets "tracked by campus, not by unit". That is correct; use falls ("Show falls broken down by unit").
- **A document question came back as a number:** rephrase with the document's name, for example "**According to our placement policy, ...**".
- **No Sources chip, so nothing to open:** ask the document question again, naming the document.
- **"HCC gap closure" shows the generic care-gap chart:** "**Show HCC coding gap closure by region**".
- **Avoid** "Would discharging earlier be safe? Show 30 day readmissions": it matches discharges before noon. Use Provider beat 13.

## The documents
All six are synthetic and undated. They live in `documents/src` and are searched with Cortex Search; adding one is a markdown file plus three scripts (see `HANDOFF_PLAN.md`).

| Domain | Document | Used for |
|---|---|---|
| Provider | Post-Acute Placement and Escalation Policy | Escalation tiers (24/48/72 h), Green/Amber/Red status, COO and CMO duties |
| Provider | ED Boarding and Capacity Surge Playbook | Surge levels by boarding hours, actions per level, readmission guardrail |
| Provider | Medicare Advantage Participation Agreement, Exhibit C | 24 h expedited SNF decisions, escalation acknowledgement, $2,750 per avoidable day |
| Payer | GLP-1 Coverage and Step Therapy Policy | Coverage criteria, the group review trigger (>40% vs plan <25%), consequences of a flag |
| Payer | Provider Group Agreement Terms | Fee-for-service vs value-based utilization, pharmacy and quality terms |
| Payer | Chart Review Services Agreement and Coding Guideline | 70 reviews per region per day, failure rule, 10-point gap-closure review trigger, renewal notice |

## Known rough edges
- Document and agent turns are the slow part (20 to 35 s).
- The last data label can be clipped at the right edge; labels on a long flat series repeat.
- The wrap-up watch list can repeat the lead metric. Table headers can read "Mlr 180d".
- Recording a decision replaces the action-items card on screen until the wrap-up (the Actions count is unchanged).
