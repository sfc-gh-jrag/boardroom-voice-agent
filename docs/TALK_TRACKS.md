> **Demo script to follow: `DEMO_NARRATIVES.md`.** This file keeps the older step-by-step tracks and the bonus Medicaid and Stars modules that the narratives point to.

# Snowy talk tracks

There are six scripted tracks, three for Provider and three for Payer. Every question was validated live on 2026-12-08 against the app on port 3011 (data "today" = Fri 2026-12-04). The latencies shown are the measured server times. Allow about 1 s more on stage for speech.

**Paths:** **Live SQL** means the fast path or chart engine queries the semantic view (about 0.3 to 2 s). **Cortex Agent** reasons over the semantic view and its tables (about 9 to 18 s). **Data to Chart** is the agent plus an auto-chart. **Action item** writes ACTION_ITEMS (about 2 to 3 s). **Wrap-up** produces the summary, decisions and actions (about 4 to 6 s; up to 13 s seen).

---

## How to run

1. Open the app and pick the domain (Provider or Payer). Click **Start voice** and allow the microphone.
2. Turn on **Hands-free** so there is no push-to-talk.
3. **Wake word:** start every new thread with "Hey Snowy, ...". Follow-ups within about 45 s of Snowy's last answer can skip the wake word. If you pause longer, say "Hey Snowy" again.
4. **Wait for each answer** to finish speaking and for the screen to update before you ask the next question. Agent turns take 10 to 18 s, so fill that time with the presenter line or the so-what bridge. Don't talk over Snowy.
5. **Reset demo** between tracks. It ends the call and clears the transcript, canvas, actions and decisions, so each wrap-up covers only that track.
6. Action and wrap-up lines begin with "Snowy, ..." so they route to the write and summary paths. "Assign ...", "have the ...", "capture an action for ...", "add a to-do for ..." and "log a follow-up for ..." all create an action card.
7. **Snowy doesn't see the screen.** She knows what the app put there (metric, scope, period, chart type), not the pixels. Ask for edits she can make: "make it clearer" (adds value labels and a legend), "add labels", "add a legend", "show it as a bar chart", "last 30 days", "by campus". Colours, fonts and axes aren't supported, and she says so.
8. Due dates resolve from the demo "today", Friday 2026-12-04 (`DEMO_TODAY`): "by Monday" is December 7, "by Friday" is December 11.

---

# PROVIDER

## P1. West ED capacity crisis
| # | Presenter line | Say | Expected answer (gist) | On screen | Path / latency |
|---|---|---|---|---|---|
| 1 | "Let's start where we always start: what's on fire." | **Hey Snowy, what should we worry about today?** | West ED: boarding more than doubled, **312 to 692 h**. LWBS about **2% to 6%** and door-to-provider wait up. | Briefing answer + canvas | Cortex Agent, about 16-21 s |
| 2 | "Is this system-wide?" | **How's ED boarding across all campuses this week?** | **1,360 h** this week vs 977 last week (typical about 1,076). | KPI / chart | Live SQL, about 1.2 s |
| 3 | "Why West?" | **Why did ED boarding at West double this week?** | Inpatient discharges stalled. Patients wait for SNF / post-acute beds (**57 late** discharges). DBN **33% to 10%**, occupancy about 97%. | Agent answer | Cortex Agent, about 12-17 s |
| 4 | "Show me where flow broke." | **Show discharges before noon for Tele at West, last two weeks** | Tele at West DBN is **5%** this week. | Daily line, 14 days | Live SQL chart, about 0.8 s |
| 4a | "Make that readable for the back row." | **Make it a bit clearer** | "On screen: ... now with value labels and a legend." | Same chart, values on points + legend | Canvas edit, no query |
| 5 | "Who are those patients?" | **Why are discharges delayed at West, and which payers are the SNF placement delays tied to?** | SNF waits **9 to 57**: **34 MA**, 12 Medicare, 9 Medicaid, 2 Commercial. Other reasons flat. | Agent answer | Cortex Agent, about 12 s |
| 6 | "What's it costing us?" | **What's the cost of the excess days at West this week?** | Excess days above GMLOS **161 vs 72**. (Snowy gives days only. Presenter adds: about 89 extra days x $2,750 = **about $245k/week**.) | KPI | Live SQL, about 0.9 s |
| 7 | "Let's own it." | **Snowy, assign the COO a West discharge-before-noon recovery plan by Friday** | "COO owns ... due Friday, December 11." | Action card | Action item, about 2-3 s |
| 8 | "Close it out." | **Snowy, wrap up the meeting** | Summary: boarding 692, LWBS 6%, SNF cause. 1 decision, 1 action. | Wrap-up panel | Wrap-up, about 4 s |

**So-what bridge:** "The ED isn't understaffed, because RN vacancy is flat. Beds don't open because post-acute placement stalled, and most of it is Medicare Advantage. That gives us one lever: an SNF huddle and MA auth escalation."
**Recovery:** If turn 5 returns a number with no payer split, say "**Break the SNF delays at West down by payer**" (the agent path). If a visual ask gets "Nothing changed", be specific: "**Add labels and a legend**" or "**Show it as a bar chart**".

## P2. Nursing labor cost spike (Tele agency)
| # | Presenter line | Say | Expected answer (gist) | On screen | Path / latency |
|---|---|---|---|---|---|
| 1 | "Labor is our biggest controllable cost." | **Hey Snowy, what's agency spend on Tele this week?** | **$240k** vs $68k last week (typical about $81k). | KPI | Live SQL, about 0.7 s |
| 2 | "Is that a blip?" | **Show agency spend for Tele across all campuses, full 90 days, weekly** | Flat, then a spike to $240k in the latest week. | Weekly chart | Live SQL chart, about 0.3-0.7 s |
| 3 | "What happened?" | **What's driving the Tele agency spend increase?** | More hours, not higher rates. Float pool went **504 to 0 h**, and agency plus overtime filled the gap. | Agent answer | Cortex Agent, about 17-19 s |
| 4 | "Is it a hiring problem?" | **Is the agency spend spike explained by RN vacancies?** | No. Tele RN vacancy is 0% at all three campuses in both weeks. | Agent answer | Cortex Agent, about 14-18 s |
| 5 | "So where did the float pool go?" | **Where did the Tele float pool hours go?** | Tele float hours **0 vs 504** (typical about 465). Presenter adds: they went to West 4 West / ICU / Med-Surg (**72 to 1,008 h**). | KPI | Live SQL, about 0.9 s |
| 6 | "Let's act." | **Snowy, assign the CFO a review of Tele agency contracts by next Monday** | "CFO owns ... due Monday, December 7." | Action card | Action item, about 2.5 s |
| 7 | "Wrap." | **Snowy, wrap up the meeting** | Agency $240k, float to zero, not vacancies. 1 decision, 1 action. | Wrap-up panel | Wrap-up, about 3.5 s |

**So-what bridge:** "This is the West ED story again. We moved the float pool to fix West flow, and Tele backfilled at $135 an hour. Fix discharges at West and the float pool comes home."
**Recovery:** If turn 5 only gives a number, follow up with "**Why did Tele lose its float pool hours?**" (the agent path, which names the West units).

## P3. Safety & OR throughput
| # | Presenter line | Say | Expected answer (gist) | On screen | Path / latency |
|---|---|---|---|---|---|
| 1 | "Safety first." | **Hey Snowy, how many falls at Central this week?** | **7** vs 3 last week (typical about 4). Note: the story table says 4 West is 6 vs 2. | KPI | Live SQL, about 0.8 s |
| 2 | "Why?" | **Why are falls up at Central?** | 4 West **2 to 6**. All on the night shift, bed alarm off on 5 of 6, night sitter pulled. | Agent answer | Cortex Agent, about 18-20 s |
| 3 | "Show me 4 West." | **Show falls on 4 West at Central, last 30 days** | Daily chart. This week: **6**. | Daily chart | Live SQL chart, about 0.9 s |
| 4 | "Now the OR." | **How are OR first-case on-time starts this week?** | **52%** vs 92% last week (90-day average 83%). | KPI | Live SQL, about 0.4-0.7 s |
| 5 | "Where and why?" | **Which campus is worst on OR first-case on-time starts and why does it matter?** | North at **45%** (West about 53%, Central about 58%). Instrument trays / sterile processing are the top delay reason, then patient not ready. | Agent answer | Cortex Agent, about 17 s |
| 6 | "Two owners." | **Snowy, assign the CNO a falls huddle on Central 4 West by Wednesday** | "CNO owns ... due Wednesday, December 9." | Action card | Action item, about 2.7 s |
| 7 | (no pause) | **Snowy, capture an action for the CMO to fix OR first-case starts at North by Thursday** | "CMO owns ... due Thursday, December 10." | Action card | Action item, about 1.6-2.8 s |
| 8 | "Wrap." | **Snowy, wrap up the meeting** | Falls 7 (6 on 4 West at night) and OR 52% / North 45%. 2 decisions, 2 actions. | Wrap-up panel | Wrap-up, about 5.5 s |

**So-what bridge:** "Both problems trace to resource moves. The sitter was pulled with the float pool, and sterile processing can't keep trays ready. Neither is a people-quality problem. They are process fixes we can make this week."
**Recovery:** If turn 5 skips the cause, ask "**What are the top OR delay reasons at North this week?**"

### Provider 5-minute exec cut
1. **Hey Snowy, what should we worry about today?** (Agent)
2. **Why did ED boarding at West double this week?** (Agent)
3. **What's the cost of the excess days at West this week?** (Live SQL, then say "about $245k a week")
4. **What's driving the Tele agency spend increase?** (Agent, the knock-on cost)
5. **Snowy, assign the COO a West discharge-before-noon recovery plan by Friday**, then **Snowy, wrap up the meeting**

---

# PAYER

## Y1. MA margin under pressure (GLP-1)
| # | Presenter line | Say | Expected answer (gist) | On screen | Path / latency |
|---|---|---|---|---|---|
| 1 | "Quarter view: what's at risk?" | **Hey Snowy, what should we worry about this quarter?** | MA cost: MLR up about 3 pts to **87%** QTD, PMPM up about 4% to about $1,085, admissions up. | Briefing answer | Cortex Agent, about 16-18 s |
| 2 | "Confirm the number." | **What's Medicare Advantage MLR this quarter?** | **87%** QTD vs 84% Q3 (180-day average 85%). | KPI | Live SQL, about 0.9-2 s |
| 3 | "Where?" | **Compare MLR across regions** | MA MLR by region. Worst this week: **South 96%**. | Region chart | Live SQL chart, about 0.3-1.6 s |
| 3a | "Easier to read, please." | **Make it a bit clearer** | "On screen: ... now with value labels and a legend." | Same region chart, values + legend | Canvas edit, no query |
| 4 | "Why?" | **Why is Medicare Advantage MLR climbing?** | GLP-1 specialty Rx is about **$2.2M/week**, about $470k above the Q3 run rate, and is most of the increase. Plus inpatient admits. | Agent answer | Cortex Agent, about 14-17 s |
| 5 | "Price or volume?" | **Is GLP-1 cost growth driven by more utilizers or higher cost per utilizer?** | Utilizers: about **5k to 9k (+67%)**. Cost per utilizer only about +3% (about $1,430/month). | Agent answer | Cortex Agent, about 15 s |
| 6 | "Who's prescribing?" | **Which provider groups in the South are driving GLP-1 claims?** | **Pinecrest Health System** (FFS, off-protocol): **14 to 25 claims/week**, about $316k to $574k/week. Harborview (value-based) flat. | Agent answer | Cortex Agent, about 15-17 s |
| 7 | "Act." | **Snowy, assign the CMO a GLP-1 utilization management review for the South by next Wednesday.** | "CMO owns ... due Wednesday, December 9." | Action card | Action item, about 2.5-3.5 s |
| 8 | "Wrap." | **Snowy, wrap up.** | MLR 87%, GLP-1 volume not price, South 96%, Pinecrest. 1 decision, 1 action. | Wrap-up panel | Wrap-up, about 4 s |

**So-what bridge:** "This isn't a contracting problem, since price per utilizer is flat. It's a protocol problem in one FFS group. Step therapy in the South plus a value-based conversation with Pinecrest is the lever."
**Recovery:** If turn 6 is generic, ask "**How do Pinecrest and Harborview compare on GLP-1 claims?**"

## Y2. Medicaid membership & renewals
| # | Presenter line | Say | Expected answer (gist) | On screen | Path / latency |
|---|---|---|---|---|---|
| 1 | "Membership is revenue." | **Hey Snowy, what's Medicaid membership in Central this quarter?** | **40k** QTD vs 44k last quarter (**-7.4%**). | KPI | Live SQL, about 0.9-1 s |
| 2 | "Is it just Central?" | **Compare Medicaid membership by region** | Medicaid members by region over 180 days. Central declining. (The caption says "worst: North 29k" because North is the smallest region, not the one that dropped most.) | Region chart | Live SQL chart, about 0.3-0.7 s |
| 3 | "Why Central?" | **Why is Medicaid membership down in Central?** | Renewals: mostly **procedural** (no response), not ineligibility. Low pre-renewal outreach. About 29-30% re-enroll within 90 days. | Agent answer | Cortex Agent, about 16 s |
| 4 | "Quantify it." | **How many Central Medicaid terminations were procedural versus ineligible this quarter?** | About **3,200** terminated: **1,700 procedural (53%)** vs about 1,500 ineligible. | Agent answer | Cortex Agent, about 9 s |
| 5 | "That's recoverable. Act." | **Snowy, have the VP of Network launch Medicaid re-enrollment outreach in Central by December 18.** | "VP Network owns ... due Friday, December 18." | Action card | Action item, about 1.5-2.5 s |
| 6 | "Wrap." | **Snowy, wrap up.** | Central 40k (-7.4%), procedural 1,700, outreach. 1 decision, 1 action. | Wrap-up panel | Wrap-up, about 4-13 s |

**So-what bridge:** "More than half of these members are still eligible. They didn't return paperwork. Outreach, ex parte auto-renewal and call handling win them back. This is revenue we can recover, not members who are gone."
**Recovery:** If the region chart caption confuses the room, say "**Just Central**" (chart command) and point at the decline.

## Y3. Stars & member experience
| # | Presenter line | Say | Expected answer (gist) | On screen | Path / latency |
|---|---|---|---|---|---|
| 1 | "Stars drive our bonus." | **Hey Snowy, why is breast cancer screening gap closure below the Stars target?** | Below the **74%** target everywhere. MA about **68% QTD** (down from 71% in Q3), about 870 open gaps. Data shows where, not why. | Agent answer | Cortex Agent, about 17 s |
| 2 | "What does that do to the rating?" | **What's the projected Stars rating by region?** | Region chart. Worst: **South 3.6** (rounds to 3.5). | Region chart | Live SQL chart, about 0.3-1.1 s |
| 3 | "And service?" | **What are complaints per thousand for Medicare Advantage this week?** | **42.9** vs 36.4 last week (180-day average 27.8). | KPI | Live SQL, about 0.8-1 s |
| 4 | "Why?" | **Why are Medicare Advantage complaints up?** | About 37 a week vs 29 in Q3, led by pharmacy and prior auth (South), plus access in North. Billing is flat. | Agent answer | Cortex Agent, about 13-19 s |
| 5 | "Break it out." | **Bar chart of Medicare Advantage complaints by category this quarter** | 348 QTD: pharmacy 81, access 73, PA 67, service 65, billing 62. | Agent answer (+ chart when generated) | Cortex Agent / Data to Chart, about 12 s |
| 6 | "Act." | **Snowy, assign the VP of Stars a breast screening outreach plan by Friday.** | "VP Stars owns ... due Friday, December 11." | Action card | Action item, about 2.2 s |
| 7 | "Wrap." | **Snowy, wrap up.** | BCS 68% vs 74%, 870 gaps, complaints 42.9, pharmacy-led. 1 decision, 1 action. | Wrap-up panel | Wrap-up, about 5 s |

**So-what bridge:** "South at 3.6 rounds to 3.5 stars, which loses the roughly 5% quality bonus. On about 22k MA members that's **about $16M at risk** (illustrative). Mammography outreach and call center staffing are the levers."
**Recovery:** Don't use "Top 5 complaint categories ..." after a chart is on screen. It re-charts the on-screen metric. Use the turn 5 wording above.

### Payer 5-minute exec cut
1. **Hey Snowy, what should we worry about this quarter?** (Agent)
2. **Why is Medicare Advantage MLR climbing?** (Agent)
3. **Is GLP-1 cost growth driven by more utilizers or higher cost per utilizer?** (Agent)
4. **Why is Medicaid membership down in Central?** (Agent)
5. **Snowy, assign the CMO a GLP-1 utilization management review for the South by next Wednesday.**, then **Snowy, wrap up.**

---

## Joint Provider + Payer closing (about 60 s)
Run Provider P1 turn 5 (SNF delays, **34 of 57 are MA**), click **Reset demo**, switch to Payer, then run Y1 turn 4.

> "On the provider side, West beds are blocked by patients waiting on post-acute placement, and most of them are Medicare Advantage. On the payer side, MA cost is up, and short-stay admits are part of it. That's the same patient seen from two sides. Snowy answered both from governed semantic views in Snowflake, live, with the same definitions. Faster SNF authorization helps the hospital's flow and the plan's medical cost. That's the conversation these two teams should have this week."

Optional payer line: **Why is Medicare Advantage inpatient utilization rising?** (Agent). It covers 1-2 day ER admits; this question was not part of the validated run.

---

## Chart refinement beats (validated live on SPCS, 2026-12-09)
Say these after any chart is on screen. All were checked against the screen and the saved transcript.

| Say | What Snowy does | Path |
|---|---|---|
| **Make it a bit clearer** | Daily chart over 30+ days: rolls up to weekly, adds value labels and a legend. Otherwise adds labels and a legend. | Canvas edit, about 1-2 s |
| **Show it as a bar chart** / **Back to a line chart** | Re-renders the same data. If it is already that type: "Nothing changed ...". | Live SQL, about 1 s |
| **Last 14 days** / **Last 30 days** / **Make it weekly** | Changes period or grain. | Live SQL, about 1 s |
| **Just West** / **Break it down by campus** | Filters or splits by campus. | Live SQL, about 1 s |
| **Show it as a pie chart** / **as a table** | Agent builds it from the same question. Pie totals and table numbers match the line chart. | Cortex Agent, about 15-20 s |
| **Show it as a stacked bar** (by campus) | Agent builds it. Totals match (1,360 h). | Cortex Agent, about 15-20 s |
| **Show a histogram of daily ED boarding hours at West over the last 90 days** then **Make it a bar chart**, **Last 30 days** | Each refinement re-draws the agent chart and keeps the earlier changes. | Cortex Agent, about 15-25 s each |
| **Make the line red** / **Change the axis** / **Sort it** / **Rename the chart** | Declines honestly: "I can't ... yet", and lists what she can do. | Canvas edit |

**Presenter note:** Snowy doesn't see pixels. She reports what the app tells her is on screen. Agent turns take 15-25 s, so fill the gap with the so-what line.
