# Demo data story (synthetic)

Fixed "today" is Friday 2026-12-04. This week is 11-28..12-04 and last week is 11-21..11-27. For the payer, QTD is 10-01..12-04 and Q3 is 07-01..09-30. All data is deterministic and HASH-seeded, so a rerun gives the same numbers. The scripts are `snowflake/setup.sql` (OPS) and `snowflake/setup_payer.sql` (PAYER). Every METRIC_DAILY key is defined in `METRIC_CATALOG`, which gives its unit, its kind (additive, rate or level) and its synonyms.

Each storyline below runs in the same order: headline, then why (drill-down), then so what (lever / dollars). The tables in brackets hold the proof.

---

## Provider: three campuses (Central, West, North), schema VOICE_EXEC_ROOM.OPS

Provider data starts 2026-09-06, so Q3 covers only Sep 6-30. Tell the provider story week over week.

### 1. West ED boarding doubled. The cause is inpatient flow, not ED staffing.
| Step | Number (this wk vs last wk) | Proof |
|---|---|---|
| Headline | West ED boarding **692 vs 312 h**. Central and North are flat (668 vs 665). West ED LOS 4.2 to 4.8 h | `METRIC_DAILY` ed_boarding_hours, ed_los_hours |
| Not staffing | West ED RN vacancy ~4% vs 4% | rn_vacancy_pct |
| Flow | West discharges before noon **33% to 10%**. West inpatient occupancy 97% | discharges_before_noon_pct (campus row = null unit), occupancy_pct |
| Why | Discharges waiting on SNF / post-acute placement rose **9 to 57**: 34 Medicare Advantage, 12 Medicare, 9 Medicaid, 2 Commercial. Late physician orders were steady (36 to 32) | `DISCHARGE_DETAILS`.DELAY_REASON, PAYER |
| LOS | West LOS vs GMLOS **+0.3 to +0.9 days**. Excess days **72 to 161** | gmlos_variance_days, excess_days |
| Front door | West LWBS **1.7% to 5.7%**. Door-to-provider **24 to 48 min**. Diversion hours appear | lwbs_pct, door_to_provider_min, `ED_DAILY_FLOW`, `ED_TRIAGE` |
| Experience | West HCAHPS overall top box 71 to 58%. Discharge information 84 to 71% | hcahps_top_box_pct, hcahps_discharge_info_pct, `PATIENT_SURVEYS` |
| Guardrail | 30-day readmissions flat at ~12% (earlier discharge is safe) | readmit_30d_pct |
| So what | ~89 extra patient days x ~$2,750 is **~$245k per week**. About 4 extra LWBS per day is lost ED revenue. Lever: SNF placement huddle and MA auth escalation | excess_days (the $2,750/day is in the catalog description) |

Capacity lever: `UNITS.LICENSED_BEDS` minus STAFFED_BEDS gives beds closed for staffing on each unit (for example, 4 on 4 West).

### 2. Tele agency spend is 3.5x. The float pool moved to West.
| Step | Number | Proof |
|---|---|---|
| Headline | Tele agency **$240k vs $68k** (all campuses) | agency_spend_usd |
| Why | Tele float pool hours **504 to 0**. West 4 West, ICU and Med-Surg float hours **72 to 1,008** | float_pool_hours, `NURSE_LABOR_HOURS`.HOUR_TYPE |
| Backfill | Tele agency hours 504 to 1,776. Tele overtime 205 to 866 h | agency_hours, overtime_hours |
| So what | Agency costs $135/h, overtime $82.50 and float $62. Fixing West flow (story 1) brings the float pool home. Tele NHPPD also rose from 9.6 to 12.0, so the backfill overshoots: Tele is paying premium rates for more hours | nursing_hours_per_patient_day |

### 3. Central 4 West falls: 6 vs 2
| Step | Number | Proof |
|---|---|---|
| Headline | **6 vs 2** falls. System-wide 9 vs 5 | falls |
| Why | All 6 were on the night shift and 5 of 6 had the bed alarm off. The night sitter was pulled (4 West sitter hours 168 to 84, night = 0) with the float redeployment | `FALL_DETAILS`, sitter_hours |
| Signal | 4 West staff responsiveness HCAHPS drops | hcahps_responsiveness_pct |
| So what | Restore the night sitter and run a bed-alarm compliance audit. Pressure injuries and medication errors are stable | pressure_injuries, medication_errors |

### 4. OR first-case on-time 92% to 52% (North 45%)
| Step | Number | Proof |
|---|---|---|
| Headline | FCOTS **92 to 52%**. North is weakest at 45% | or_first_case_on_time_pct |
| Why | Instrument trays (sterile processing) caused **24 of 58** late first cases (last week 3 of 10). Patient not ready (H&P / consent) caused 13, 7 of them at North | `OR_CASE_DETAILS`.DELAY_REASON |
| Knock-on | North turnover **35 to 50 min**. North same-day cancellations 3 to 10. North utilization 76 to 72% | turnover_min, or_same_day_cancellations, or_utilization_pct |
| So what | Run a sterile processing review and pre-op readiness (H&P / consent) checks, starting at North |  |

---

## Payer: Cascadia Health Plan, schema VOICE_EXEC_ROOM.PAYER

In METRIC_DAILY, FACILITY_NAME is the region (North, Central, South) and UNIT_NAME is the line of business.

### 1. MA MLR is climbing because of GLP-1 utilization, not price, plus short-stay admits
| Step | Number | Proof |
|---|---|---|
| Headline | MA MLR **92% vs 88%** week over week and **87% vs 84%** QTD vs Q3. South is 96% this week (89% vs 84% QTD) | mlr_pct |
| Driver | Specialty Rx (GLP-1) is **+71%** over the Q3 weekly run rate. MA inpatient claims are +19% | specialty_rx_cost_usd, `CLAIMS` |
| Utilization vs price | MA GLP-1 utilizers **5.4k (9/30) to 9.1k (12/4)**, +67%. Cost per utilizer is flat at **~$1,400/month** (+2%) | glp1_utilizers, glp1_cost_per_utilizer_usd, `GLP1_UTILIZATION_DAILY` |
| Who | South fee-for-service group **Pinecrest Health System**: GLP-1 claims ~14 to ~25 per week (+84%). Value-based Harborview is flat. The incremental scripts come from FFS groups that don't follow the plan GLP-1 protocol. New starts shift to the weight-loss indication (25% to ~65%) | `CLAIMS`.PROVIDER_GROUP_ID, `PROVIDER_GROUPS`, NEW_STARTS_WEIGHT_LOSS |
| Inpatient | MA admits per 1000 ~73 (Q3) to ~86 this week (78 QTD). ALOS 5.6 to 4.8 days. Cost per admit $55k to $49k. Growth is 1-2 day ER admits (chest pain, cellulitis, dehydration / UTI, COPD) | admits_per_1000, inpatient_alos_days, cost_per_admit_usd, short_stay_admit_pct, `INPATIENT_ADMISSIONS` |
| So what | GLP-1 step therapy / PA in South and FFS groups, plus a value-based contract conversation with Pinecrest. Run an observation-status review for short stays. Pricing (contracting) is not the lever | `RX_DRUG_CLASS_DAILY` for the class mix |

### 2. Medicaid membership -5.6% in 90 days (Central -10%), mostly paperwork
| Step | Number | Proof |
|---|---|---|
| Headline | Medicaid **110.0k (9/5) to 103.8k (12/4)**. Central is down ~10% | members, `MEMBERSHIP_DAILY` |
| Why | Central QTD terminations are **1,700 procedural (no response) vs 1,500 ineligible** (53%; elsewhere roughly 1/3). Outreach reached only ~25% of Central terminated members vs ~60% elsewhere | `MEDICAID_REDETERMINATIONS`.OUTCOME, OUTREACH_CONTACTED |
| Trend | Central renewal completion **67% QTD vs 93% Q3** | renewal_retention_pct, redeterminations_due, procedural_terminations |
| So what | Procedural losses are recoverable: ~30% re-enroll within 90 days even without help. Run a Central outreach push, ex parte auto-renewal and ID-card / enrollment call handling | REENROLLED_WITHIN_90D, `CALL_CENTER_DAILY` |

### 3. Commercial imaging PA: slower, more denials, and the denials don't stick
| Step | Number | Proof |
|---|---|---|
| Headline | Turnaround **70 h this week vs 57 last week vs 38 in Q3**. Denials **14% vs 8%** | pa_turnaround_hours, `PRIOR_AUTHS` |
| Why | Review moved to the vendor **ClearView RBM** on 10-01 | `PRIOR_AUTHS`.REVIEW_VENDOR |
| Quality of denials | ClearView denials are **overturned on appeal 68%** of the time (30 of 44) vs 29% in-house | `APPEALS`, appeal_overturn_pct |
| So what | Provider abrasion, PA-status calls and admin cost. Lever: a vendor performance review, turnaround SLA and gold-carding | calls by reason "Prior auth status" |

### 4. Stars at risk: breast cancer screening, CAHPS and service
| Step | Number | Proof |
|---|---|---|
| Headline | MA BCS gap closure **63% this week vs 67%**, **68% QTD vs 71% Q3** (4-star cut is 74) | `CARE_GAPS`, care_gap_closure_pct |
| Measures | Today's BCS measure rate is 62 (2 stars) in all regions and CAHPS ~85 vs 86 cut (3 stars). South diabetes adherence 85.1 vs 86 cut (3 stars), linked to GLP-1 starts and discontinuations | `STARS_MEASURE_DAILY`, bcs_screening_pct, cahps_plan_rating_pct, med_adherence_diabetes_pct |
| Rating | South projected **3.6 (rounds to 3.5)** vs 3.9 in Q3. North and Central 3.8 (rounds to 4.0) | stars_projected_rating |
| Service | MA complaints per 1000: **43 vs 36 last week vs 25 in Q3**. Speed of answer **35 s (Q3) to 100 s**. Abandonment 3.3% to 6.6%. Pharmacy coverage and PA status calls are driving it | complaints_per_1000, call_asa_sec, call_abandon_pct |
| So what | Below 4 stars loses the ~5% quality bonus. For South (~22k MA members x $1,250 PMPM, about $330M a year) that is **~$16M at risk** (illustrative). Lever: mammography outreach and call center staffing |  |

### 5. Revenue offset: risk adjustment in South has stalled
| Step | Number | Proof |
|---|---|---|
| Headline | HCC gap closure today: **South 48%** vs North 64% and Central 62%. South RAF is flat at ~1.11 in Q4 while the others rise | hcc_gap_closure_pct, raf_score |
| Why | The South chart-review vendor contract ended 9/30. Chart reviews fell from ~88 to ~11 per day | `RISK_ADJUSTMENT_DAILY`.CHART_REVIEWS_COMPLETED |
| So what | Each 0.01 RAF is ~1% of MA premium, so restarting South coding partly offsets the MLR pressure |  |

Stable controls: Commercial and Medicaid MLR, claim denials (~6%) and ER per 1000 (~300).

---

## Verified queries (AI_VERIFIED_QUERIES)
There are 15 per semantic view and each one maps to a step above.

- **Provider:** boarding by campus, DBN, delay reasons, SNF by payer, LOS vs GMLOS, LWBS / door-to-provider, Tele agency, Tele labor mix, float pool, 4 West falls and root cause, FCOTS by campus, OR delay reasons, HCAHPS.
- **Payer:** MA MLR periods and by region, GLP-1 run rate, utilizers vs cost per utilizer, GLP-1 by provider group, inpatient utilization vs unit cost, short-stay DRGs, Medicaid drop, redetermination outcomes, imaging PA by vendor, appeal overturn, BCS closure, Stars measures, RAF / HCC, call center.
