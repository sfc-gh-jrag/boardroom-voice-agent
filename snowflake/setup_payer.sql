-- ===========================================================================
-- Voice Exec Room: PAYER schema setup (idempotent). Run as ACCOUNTADMIN.
--   snow sql -c hcls_demo -f snowflake/setup_payer.sql
-- Fictional plan "Cascadia Health Plan". All data synthetic and deterministic
-- (HASH-based, no RANDOM). Fixed demo "today" = 2026-12-04.
-- 180 days: 2026-06-08 .. 2026-12-04.
-- This week = 2026-11-28 .. 2026-12-04, prior week = 2026-11-21 .. 2026-11-27.
-- This quarter (QTD) = 2026-10-01 .. 2026-12-04, last quarter = 2026-07-01 .. 2026-09-30.
-- Room tables and CREATE_ACTION_ITEM are reused from VOICE_EXEC_ROOM.OPS.
-- ===========================================================================

USE ROLE ACCOUNTADMIN;
USE WAREHOUSE VOICE_ROOM_WH;
CREATE SCHEMA IF NOT EXISTS VOICE_EXEC_ROOM.PAYER;
USE SCHEMA VOICE_EXEC_ROOM.PAYER;

-- a. Helpers -----------------------------------------------------------------
-- Deterministic uniform [0,1) from a seed string.
CREATE OR REPLACE FUNCTION U01(SEED VARCHAR) RETURNS FLOAT
  AS 'MOD(ABS(HASH(SEED)), 10000)::FLOAT / 10000.0';

-- Storyline ramp: 0 before Q4, rises to 0.55 by 2026-11-27, 1.0 in the current week.
CREATE OR REPLACE FUNCTION RAMP(D DATE) RETURNS FLOAT
  AS $$(CASE WHEN D < '2026-10-01'::DATE THEN 0
            WHEN D <= '2026-11-27'::DATE THEN 0.55 * DATEDIFF(day, '2026-10-01'::DATE, D) / 57.0
            ELSE 1.0 END)::FLOAT$$;

-- b. Segments (region x line of business) ------------------------------------
CREATE OR REPLACE TABLE SEGMENTS (
  SEG_ID NUMBER PRIMARY KEY, REGION VARCHAR, LOB VARCHAR, BASE_MEMBERS NUMBER,
  PREMIUM_PMPM FLOAT, BASE_MLR FLOAT, MA_REGFAC FLOAT, MCD_DROP FLOAT, ER_RATE FLOAT)
  COMMENT = 'Region x line of business segments of Cascadia Health Plan. Synthetic.';
INSERT INTO SEGMENTS VALUES
  (1, 'North',   'Commercial',         60000,  560, 0.830, 0,   0,     150),
  (2, 'Central', 'Commercial',         50000,  560, 0.825, 0,   0,     150),
  (3, 'South',   'Commercial',         45000,  560, 0.835, 0,   0,     150),
  (4, 'North',   'Medicare Advantage', 20000, 1250, 0.840, 0.6, 0,     300),
  (5, 'Central', 'Medicare Advantage', 18000, 1250, 0.835, 0.6, 0,     300),
  (6, 'South',   'Medicare Advantage', 22000, 1250, 0.845, 1.1, 0,     300),
  (7, 'North',   'Medicaid',           30000,  480, 0.880, 0,   0.025, 450),
  (8, 'Central', 'Medicaid',           45000,  480, 0.875, 0,   0.100, 450),
  (9, 'South',   'Medicaid',           35000,  480, 0.885, 0,   0.025, 450);

CREATE OR REPLACE TABLE DAYS AS
SELECT N, DATEADD(day, N - 179, '2026-12-04'::DATE) AS D
FROM (SELECT ROW_NUMBER() OVER (ORDER BY SEQ4()) - 1 AS N FROM TABLE(GENERATOR(ROWCOUNT => 180)));

CREATE OR REPLACE TABLE K100 AS
SELECT ROW_NUMBER() OVER (ORDER BY SEQ4()) - 1 AS K FROM TABLE(GENERATOR(ROWCOUNT => 100));

-- b2. Network provider groups (fictional). Odd ids are value-based, even ids fee-for-service.
CREATE OR REPLACE TABLE PROVIDER_GROUPS (
  PROVIDER_GROUP_ID NUMBER PRIMARY KEY, PROVIDER_GROUP_NAME VARCHAR, REGION VARCHAR, CONTRACT_TYPE VARCHAR,
  QUALITY_SCORE FLOAT, GLP1_PRESCRIBING_PROTOCOL BOOLEAN)
  COMMENT = 'Fictional network provider groups, two per region. QUALITY_SCORE is a 1-5 network quality rating; GLP1_PRESCRIBING_PROTOCOL = group follows the plan GLP-1 step-therapy protocol.';
INSERT INTO PROVIDER_GROUPS VALUES
  (1, 'Summit Medical Partners', 'North', 'Value-based', 4.4, TRUE),
  (2, 'Northgate Physicians', 'North', 'Fee-for-service', 3.6, FALSE),
  (3, 'Riverbend Health', 'Central', 'Value-based', 4.3, TRUE),
  (4, 'Cedar Valley Physicians', 'Central', 'Fee-for-service', 3.7, FALSE),
  (5, 'Harborview Clinic Network', 'South', 'Value-based', 4.2, TRUE),
  (6, 'Pinecrest Health System', 'South', 'Fee-for-service', 3.3, FALSE);

-- c. Members and membership ----------------------------------------------------
-- Roster sample: 1 row per 100 members at the start of the window.
CREATE OR REPLACE TABLE MEMBERS AS
SELECT s.SEG_ID * 100000 + k.N AS MEMBER_ID, s.REGION, s.LOB,
       DATEADD(day, MOD(ABS(HASH('enr', s.SEG_ID, k.N)), 2000), '2020-06-01'::DATE) AS ENROLL_DATE,
       IFF(s.MCD_DROP > 0 AND k.N < s.BASE_MEMBERS / 100 * s.MCD_DROP,
           DATEADD(day, FLOOR(90 * k.N / (s.BASE_MEMBERS / 100 * s.MCD_DROP)), '2026-09-05'::DATE), NULL) AS DISENROLL_DATE,
       CASE s.LOB WHEN 'Medicare Advantage' THEN 65 + MOD(ABS(HASH('age', s.SEG_ID, k.N)), 26)
                  WHEN 'Commercial' THEN 18 + MOD(ABS(HASH('age', s.SEG_ID, k.N)), 47)
                  ELSE MOD(ABS(HASH('age', s.SEG_ID, k.N)), 65) END AS AGE,
       IFF(MOD(ABS(HASH('sex', s.SEG_ID, k.N)), 2) = 0, 'F', 'M') AS GENDER,
       DECODE(s.REGION, 'North', 1, 'Central', 3, 5) + MOD(ABS(HASH('pcp', s.SEG_ID, k.N)), 2) AS PROVIDER_GROUP_ID
FROM SEGMENTS s
JOIN (SELECT ROW_NUMBER() OVER (ORDER BY SEQ4()) - 1 AS N FROM TABLE(GENERATOR(ROWCOUNT => 600))) k
  ON k.N < s.BASE_MEMBERS / 100;

CREATE OR REPLACE TABLE MEMBERSHIP_DAILY AS
SELECT s.REGION, s.LOB, d.D AS MEMBER_DATE,
       ROUND(s.BASE_MEMBERS
         * IFF(s.LOB = 'Medicaid',
               1 - s.MCD_DROP * LEAST(1, GREATEST(0, DATEDIFF(day, '2026-09-05'::DATE, d.D) / 90.0)),
               1 + 0.00005 * d.N)
         * (1 + (U01('mem' || s.SEG_ID || '-' || d.N) - 0.5) * 0.002)) AS MEMBERS
FROM SEGMENTS s CROSS JOIN DAYS d;

CREATE OR REPLACE TABLE PREMIUMS AS
SELECT m.REGION, m.LOB, m.MEMBER_DATE AS PREMIUM_DATE, m.MEMBERS,
       ROUND(m.MEMBERS * s.PREMIUM_PMPM * 12 / 365, 2) AS PREMIUM_USD
FROM MEMBERSHIP_DAILY m JOIN SEGMENTS s ON s.REGION = m.REGION AND s.LOB = m.LOB;

-- d. Claims --------------------------------------------------------------------
-- Daily paid target per segment x category = premium x base MLR x share x uplift.
-- MA uplift: specialty pharmacy (GLP-1) +92% x ramp x region factor, inpatient +6%.
CREATE OR REPLACE TABLE CLAIMS AS
WITH mix (LOB, CAT, SHARE, CNT) AS (
  SELECT * FROM VALUES
  ('Commercial','Inpatient',.22,4),('Commercial','Outpatient',.22,8),('Commercial','Professional',.30,12),
  ('Commercial','Pharmacy-Specialty(GLP-1)',.10,4),('Commercial','Pharmacy-Retail',.11,10),('Commercial','ER',.05,0),
  ('Medicare Advantage','Inpatient',.30,4),('Medicare Advantage','Outpatient',.18,8),('Medicare Advantage','Professional',.22,12),
  ('Medicare Advantage','Pharmacy-Specialty(GLP-1)',.12,4),('Medicare Advantage','Pharmacy-Retail',.13,10),('Medicare Advantage','ER',.05,0),
  ('Medicaid','Inpatient',.25,4),('Medicaid','Outpatient',.18,8),('Medicaid','Professional',.26,12),
  ('Medicaid','Pharmacy-Specialty(GLP-1)',.08,4),('Medicaid','Pharmacy-Retail',.13,10),('Medicaid','ER',.10,0)),
base AS (
  SELECT s.SEG_ID, s.REGION, s.LOB, d.N, d.D, x.CAT,
         p.PREMIUM_USD * s.BASE_MLR * x.SHARE
           * CASE WHEN s.LOB = 'Medicare Advantage' AND x.CAT = 'Pharmacy-Specialty(GLP-1)' THEN 1 + 0.92 * RAMP(d.D) * s.MA_REGFAC
                  WHEN s.LOB = 'Medicare Advantage' AND x.CAT = 'Inpatient' THEN 1 + 0.06 * RAMP(d.D) * s.MA_REGFAC
                  ELSE 1 END AS TARGET,
         IFF(x.CAT = 'ER', FLOOR(p.MEMBERS * s.ER_RATE / 365000 + U01('er' || s.SEG_ID || '-' || d.N)),
             CASE WHEN s.LOB = 'Medicare Advantage' AND x.CAT = 'Inpatient'
                  THEN FLOOR(x.CNT * (1 + 0.25 * RAMP(d.D) * s.MA_REGFAC) + U01('ip' || s.SEG_ID || '-' || d.N))
                  -- GLP-1 growth is utilization (more scripts), not unit price: paid per script stays ~flat.
                  WHEN s.LOB = 'Medicare Advantage' AND x.CAT = 'Pharmacy-Specialty(GLP-1)'
                  THEN FLOOR(x.CNT * (1 + 0.85 * RAMP(d.D) * s.MA_REGFAC) + U01('rx' || s.SEG_ID || '-' || d.N))
                  ELSE x.CNT END) AS CNT
  FROM SEGMENTS s CROSS JOIN DAYS d
  JOIN PREMIUMS p ON p.REGION = s.REGION AND p.LOB = s.LOB AND p.PREMIUM_DATE = d.D
  JOIN mix x ON x.LOB = s.LOB),
c AS (
  SELECT b.*, k.K, U01('den' || b.SEG_ID || b.CAT || b.N || '-' || k.K) AS UD,
         0.85 + 0.30 * U01('amt' || b.SEG_ID || b.CAT || b.N || '-' || k.K) AS JIT
  FROM base b JOIN K100 k ON k.K < b.CNT)
SELECT ROW_NUMBER() OVER (ORDER BY D, SEG_ID, CAT, K) AS CLAIM_ID,
       SEG_ID * 100000 + MOD(ABS(HASH('mbr', SEG_ID, CAT, N, K)), DECODE(SEG_ID, 1, 600, 2, 500, 3, 450, 4, 200, 5, 180, 6, 220, 7, 300, 8, 450, 350)) AS MEMBER_ID,
       REGION, LOB, D AS SERVICE_DATE, CAT AS SERVICE_CATEGORY,
       IFF(UD < 0.06, 'denied', 'paid') AS CLAIM_STATUS,
       ROUND(TARGET / CNT / 0.94 * JIT / 0.55, 2) AS BILLED_USD,
       IFF(UD < 0.06, 0, ROUND(TARGET / CNT / 0.94 * JIT, 2)) AS PAID_USD,
       -- Rendering / prescribing provider group. Q4 incremental MA GLP-1 scripts and short-stay admits (line K >= 4)
       -- come from the fee-for-service group in each region.
       DECODE(REGION, 'North', 1, 'Central', 3, 5)
         + IFF(LOB = 'Medicare Advantage' AND CAT IN ('Inpatient', 'Pharmacy-Specialty(GLP-1)') AND K >= 4, 1,
               MOD(ABS(HASH('grp', SEG_ID, CAT, N, K)), 2)) AS PROVIDER_GROUP_ID,
       CASE WHEN CAT <> 'Inpatient' THEN NULL
            WHEN LOB = 'Medicare Advantage' AND K >= 4
            THEN DECODE(MOD(ABS(HASH('drg', SEG_ID, N, K)), 4), 0, 'Chest pain / syncope', 1, 'Cellulitis', 2, 'Dehydration / UTI', 'COPD exacerbation')
            ELSE DECODE(MOD(ABS(HASH('drg', SEG_ID, N, K)), 7), 0, 'Sepsis', 1, 'Heart failure', 2, 'Joint replacement', 3, 'Pneumonia',
                        4, 'Stroke', 5, 'Cardiac procedure', 'Other medical') END AS DRG_FAMILY
FROM c;

-- e. Prior authorizations ------------------------------------------------------
-- Commercial imaging turnaround 38h -> ~70h (decided-date lag) and denial rate 8% -> 16% with the ramp.
CREATE OR REPLACE TABLE PRIOR_AUTHS AS
WITH cats (LOB, CAT, BASE_HOURS, CNT) AS (
  SELECT * FROM VALUES
  ('Commercial','Imaging',38,8),('Commercial','Surgery',44,3),('Commercial','Specialty Drug',30,2),('Commercial','DME',26,2),
  ('Medicare Advantage','Imaging',36,5),('Medicare Advantage','Surgery',44,3),('Medicare Advantage','Specialty Drug',30,3),('Medicare Advantage','DME',26,2),
  ('Medicaid','Imaging',36,4),('Medicaid','Surgery',46,2),('Medicaid','Specialty Drug',32,2),('Medicaid','DME',28,2)),
r AS (
  SELECT s.SEG_ID, s.REGION, s.LOB, d.N, d.D, x.CAT, k.K,
         IFF(x.LOB = 'Commercial' AND x.CAT = 'Imaging', 38 + 38 * RAMP(d.D), x.BASE_HOURS)
           * (0.75 + 0.5 * U01('pah' || s.SEG_ID || x.CAT || d.N || '-' || k.K)) AS HRS,
         IFF(x.LOB = 'Commercial' AND x.CAT = 'Imaging', 0.08 + 0.08 * RAMP(d.D), 0.08) AS DEN,
         DATEADD(minute, 480 + FLOOR(600 * U01('pas' || s.SEG_ID || x.CAT || d.N || '-' || k.K)), d.D::TIMESTAMP_NTZ) AS SUB_TS,
         U01('pad' || s.SEG_ID || x.CAT || d.N || '-' || k.K) AS UD
  FROM SEGMENTS s CROSS JOIN DAYS d JOIN cats x ON x.LOB = s.LOB JOIN K100 k ON k.K < x.CNT)
SELECT ROW_NUMBER() OVER (ORDER BY SUB_TS, SEG_ID, CAT, K) AS PA_ID,
       SEG_ID * 100000 + MOD(ABS(HASH('pam', SEG_ID, CAT, N, K)), DECODE(SEG_ID, 1, 600, 2, 500, 3, 450, 4, 200, 5, 180, 6, 220, 7, 300, 8, 450, 350)) AS MEMBER_ID,
       REGION, LOB, CAT AS PA_CATEGORY, SUB_TS AS SUBMITTED_TS,
       IFF(DATEADD(minute, ROUND(HRS * 60), SUB_TS) > '2026-12-04 18:00:00'::TIMESTAMP_NTZ, NULL, DATEADD(minute, ROUND(HRS * 60), SUB_TS)) AS DECIDED_TS,
       CASE WHEN DATEADD(minute, ROUND(HRS * 60), SUB_TS) > '2026-12-04 18:00:00'::TIMESTAMP_NTZ THEN 'pending'
            WHEN UD < DEN THEN 'denied' ELSE 'approved' END AS STATUS,
       IFF(DATEADD(minute, ROUND(HRS * 60), SUB_TS) > '2026-12-04 18:00:00'::TIMESTAMP_NTZ, NULL, ROUND(HRS, 1)) AS TURNAROUND_HOURS,
       -- Commercial imaging review was delegated to a radiology benefit manager on 2026-10-01.
       IFF(LOB = 'Commercial' AND CAT = 'Imaging' AND D >= '2026-10-01', 'ClearView RBM', 'In-house UM') AS REVIEW_VENDOR
FROM r;

-- f. Care gaps (HEDIS / Stars measures) ----------------------------------------
-- MA breast cancer screening closure 71% -> 62% with the ramp (Stars target 74%).
CREATE OR REPLACE TABLE CARE_GAPS AS
WITH ms (MEASURE, RATE) AS (
  SELECT * FROM VALUES ('Breast Cancer Screening',.72),('Diabetes A1c Control',.66),
                       ('Controlling Blood Pressure',.70),('Colorectal Screening',.68)),
r AS (
  SELECT s.SEG_ID, s.REGION, s.LOB, d.N, d.D, m.MEASURE, k.K,
         IFF(s.LOB = 'Medicare Advantage' AND m.MEASURE = 'Breast Cancer Screening', 14, 8) AS CNT,
         IFF(s.LOB = 'Medicare Advantage' AND m.MEASURE = 'Breast Cancer Screening', 0.71 - 0.09 * RAMP(d.D), m.RATE) AS P
  FROM SEGMENTS s CROSS JOIN DAYS d CROSS JOIN ms m JOIN K100 k ON k.K < 14)
SELECT ROW_NUMBER() OVER (ORDER BY D, SEG_ID, MEASURE, K) AS GAP_ID,
       SEG_ID * 100000 + MOD(ABS(HASH('gm', SEG_ID, MEASURE, N, K)), DECODE(SEG_ID, 1, 600, 2, 500, 3, 450, 4, 200, 5, 180, 6, 220, 7, 300, 8, 450, 350)) AS MEMBER_ID,
       REGION, LOB, MEASURE, D AS GAP_DATE,
       IFF((MOD(K * 5 + N, CNT) + U01('gc' || SEG_ID || MEASURE || N || '-' || K)) / CNT < P, 'closed', 'open') AS STATUS,
       IFF((MOD(K * 5 + N, CNT) + U01('gc' || SEG_ID || MEASURE || N || '-' || K)) / CNT < P,
           LEAST(DATEADD(day, FLOOR(20 * U01('gd' || SEG_ID || MEASURE || N || '-' || K)), D), '2026-12-04'::DATE), NULL) AS CLOSED_DATE
FROM r WHERE K < CNT;

-- g. Member complaints (grievances) --------------------------------------------
-- Annualized per 1000: Commercial 18, Medicaid 30, MA 25 -> 45 with the ramp.
CREATE OR REPLACE TABLE MEMBER_COMPLAINTS AS
WITH r AS (
  SELECT s.SEG_ID, s.REGION, s.LOB, d.N, d.D,
         FLOOR(m.MEMBERS * CASE s.LOB WHEN 'Commercial' THEN 18 WHEN 'Medicaid' THEN 30 ELSE 25 + 20 * RAMP(d.D) END / 365000
               + U01('cp' || s.SEG_ID || '-' || d.N)) AS CNT
  FROM SEGMENTS s CROSS JOIN DAYS d
  JOIN MEMBERSHIP_DAILY m ON m.REGION = s.REGION AND m.LOB = s.LOB AND m.MEMBER_DATE = d.D)
SELECT ROW_NUMBER() OVER (ORDER BY D, SEG_ID, K) AS COMPLAINT_ID,
       SEG_ID * 100000 + MOD(ABS(HASH('cm', SEG_ID, N, K)), DECODE(SEG_ID, 1, 600, 2, 500, 3, 450, 4, 200, 5, 180, 6, 220, 7, 300, 8, 450, 350)) AS MEMBER_ID,
       REGION, LOB, D AS COMPLAINT_DATE,
       DECODE(MOD(ABS(HASH('cc', SEG_ID, N, K)), 5), 0, 'Access to care', 1, 'Claims and billing', 2, 'Pharmacy',
              3, 'Customer service', 'Prior authorization') AS CATEGORY,
       IFF(U01('cs' || SEG_ID || N || '-' || K) < 0.2, 'high', 'standard') AS SEVERITY
FROM r JOIN K100 k ON k.K < r.CNT;

-- g2. Driver tables (the "why" behind each storyline) -------------------------
-- Inpatient admissions (one per inpatient claim). MA Q4 growth is short-stay ER admits for low-acuity
-- conditions (1-2 days) from fee-for-service groups: admits per 1000 up, ALOS and cost per admit down.
CREATE OR REPLACE TABLE INPATIENT_ADMISSIONS AS
SELECT CLAIM_ID AS ADMIT_ID, MEMBER_ID, REGION, LOB, SERVICE_DATE AS ADMIT_DATE, PROVIDER_GROUP_ID, DRG_FAMILY,
       DRG_FAMILY IN ('Chest pain / syncope', 'Cellulitis', 'Dehydration / UTI', 'COPD exacerbation') AS SHORT_STAY,
       IFF(SHORT_STAY, 'Emergency', CASE WHEN DRG_FAMILY IN ('Joint replacement', 'Cardiac procedure') THEN 'Elective'
                                         WHEN U01('src' || CLAIM_ID) < 0.12 THEN 'Transfer' ELSE 'Emergency' END) AS ADMIT_SOURCE,
       IFF(SHORT_STAY, 1 + FLOOR(2 * U01('los' || CLAIM_ID)), 3 + ROUND(5 * U01('los' || CLAIM_ID))) AS LOS_DAYS,
       U01('rdm' || CLAIM_ID) < DECODE(LOB, 'Commercial', 0.09, 'Medicaid', 0.13, 0.15) AS READMIT_30D,
       CLAIM_STATUS, PAID_USD
FROM CLAIMS WHERE SERVICE_CATEGORY = 'Inpatient';

-- GLP-1 utilizers and new starts per region x line of business x day.
CREATE OR REPLACE TABLE GLP1_UTILIZATION_DAILY AS
WITH x AS (
  SELECT m.REGION, m.LOB, m.MEMBER_DATE AS UTIL_DATE, m.MEMBERS, s.MA_REGFAC,
         ROUND(m.MEMBERS * CASE m.LOB WHEN 'Commercial' THEN 35 WHEN 'Medicaid' THEN 30
                                ELSE 90 * (1 + 0.85 * RAMP(m.MEMBER_DATE) * s.MA_REGFAC) END / 1000) AS ACTIVE_UTILIZERS,
         U01('g1' || s.SEG_ID || m.MEMBER_DATE) AS UG
  FROM MEMBERSHIP_DAILY m JOIN SEGMENTS s ON s.REGION = m.REGION AND s.LOB = m.LOB)
SELECT REGION, LOB, UTIL_DATE, MEMBERS, ACTIVE_UTILIZERS,
       ROUND(ACTIVE_UTILIZERS / 120 * (1 + IFF(LOB = 'Medicare Advantage', 3 * RAMP(UTIL_DATE) * MA_REGFAC, 0)) * (0.8 + 0.4 * UG)) AS NEW_STARTS,
       ROUND(NEW_STARTS * IFF(LOB = 'Medicare Advantage', 0.25 + 0.40 * RAMP(UTIL_DATE), 0.45)) AS NEW_STARTS_WEIGHT_LOSS,
       NEW_STARTS - NEW_STARTS_WEIGHT_LOSS AS NEW_STARTS_DIABETES,
       ROUND(ACTIVE_UTILIZERS / 120 * (1 + IFF(LOB = 'Medicare Advantage', 1.2 * RAMP(UTIL_DATE) * MA_REGFAC, 0)) * (0.8 + 0.4 * U01('gd' || REGION || LOB || UTIL_DATE))) AS DISCONTINUED
FROM x;

-- Pharmacy spend by drug class. GLP-1 = the specialty category; retail is split by fixed class shares.
CREATE OR REPLACE TABLE RX_DRUG_CLASS_DAILY AS
WITH cl AS (
  SELECT REGION, LOB, SERVICE_DATE AS FILL_DATE, SERVICE_CATEGORY, SUM(PAID_USD) AS PAID
  FROM CLAIMS WHERE SERVICE_CATEGORY LIKE 'Pharmacy%' GROUP BY 1, 2, 3, 4),
cls (CAT, DRUG_CLASS, SHARE, COST_PER_SCRIPT) AS (
  SELECT * FROM VALUES ('Pharmacy-Specialty(GLP-1)', 'GLP-1 agonists', 1.0, 1000),
    ('Pharmacy-Retail', 'Immunology biologics', 0.30, 5500), ('Pharmacy-Retail', 'Oral oncology', 0.22, 9000),
    ('Pharmacy-Retail', 'Insulins', 0.22, 450), ('Pharmacy-Retail', 'Antihypertensives', 0.14, 18), ('Pharmacy-Retail', 'Statins', 0.12, 25))
SELECT cl.REGION, cl.LOB, cl.FILL_DATE, cls.DRUG_CLASS, ROUND(cl.PAID * cls.SHARE, 2) AS PAID_USD,
       ROUND(cl.PAID * cls.SHARE / cls.COST_PER_SCRIPT) AS SCRIPTS
FROM cl JOIN cls ON cls.CAT = cl.SERVICE_CATEGORY;

-- Medicare Advantage risk adjustment. South chart-review program stopped 2026-09-30 (vendor contract ended),
-- so South HCC gap closure and RAF stall in Q4 while North and Central keep climbing.
CREATE OR REPLACE TABLE RISK_ADJUSTMENT_DAILY AS
WITH x AS (
  SELECT m.REGION, m.LOB, m.MEMBER_DATE AS RISK_DATE, m.MEMBERS, DATEDIFF(day, '2026-06-08', m.MEMBER_DATE) AS N,
         IFF(m.REGION = 'South', LEAST(DATEDIFF(day, '2026-06-08', m.MEMBER_DATE), 115) + 0.1 * GREATEST(DATEDIFF(day, '2026-06-08', m.MEMBER_DATE) - 115, 0),
             DATEDIFF(day, '2026-06-08', m.MEMBER_DATE)) / 179.0 AS P
  FROM MEMBERSHIP_DAILY m WHERE m.LOB = 'Medicare Advantage')
SELECT REGION, LOB, RISK_DATE, MEMBERS,
       ROUND(DECODE(REGION, 'North', 1.04, 'Central', 1.01, 1.09) + 0.03 * P, 3) AS AVG_RAF_SCORE,
       ROUND(MEMBERS * 0.9) AS SUSPECTED_HCC_GAPS,
       ROUND(DECODE(REGION, 'North', 30, 'Central', 28, 25) + 35 * P, 1) AS HCC_GAP_CLOSURE_PCT,
       ROUND(SUSPECTED_HCC_GAPS * HCC_GAP_CLOSURE_PCT / 100) AS HCC_GAPS_CLOSED,
       IFF(REGION = 'South' AND RISK_DATE >= '2026-10-01', ROUND(MEMBERS / 10000 * 5), ROUND(MEMBERS / 10000 * 40)) AS CHART_REVIEWS_COMPLETED
FROM x;

-- Medicare Advantage Star measures (rolling measure rate) per region x day, with 4-star cut points.
CREATE OR REPLACE TABLE STARS_MEASURE_DAILY AS
WITH ms (MEASURE, MEASURE_SOURCE, WEIGHT, FOUR_STAR_CUT_PCT) AS (
  SELECT * FROM VALUES ('Breast Cancer Screening', 'HEDIS', 1, 74), ('Diabetes A1c Control', 'HEDIS', 3, 70),
    ('Controlling Blood Pressure', 'HEDIS', 3, 72), ('Medication Adherence - Diabetes', 'Part D', 3, 86),
    ('Medication Adherence - Statins', 'Part D', 3, 88), ('Medication Adherence - RAS', 'Part D', 3, 89),
    ('CAHPS Rating of Health Plan', 'CAHPS', 2, 86)),
x AS (
  SELECT s.REGION, s.LOB, d.D AS MEASURE_DATE, ms.*,
         ROUND(CASE ms.MEASURE WHEN 'Breast Cancer Screening' THEN 100 * (0.71 - 0.09 * RAMP(d.D))
                               WHEN 'Diabetes A1c Control' THEN 72 WHEN 'Controlling Blood Pressure' THEN 74
                               WHEN 'Medication Adherence - Diabetes' THEN 89 - 3.5 * RAMP(d.D) * s.MA_REGFAC
                               WHEN 'Medication Adherence - Statins' THEN 90 WHEN 'Medication Adherence - RAS' THEN 91
                               ELSE 88 - 3 * RAMP(d.D) END + 0.4 * (U01('st' || s.SEG_ID || ms.MEASURE || d.N) - 0.5), 1) AS RATE_PCT
  FROM SEGMENTS s CROSS JOIN DAYS d CROSS JOIN ms WHERE s.LOB = 'Medicare Advantage')
SELECT *, CASE WHEN RATE_PCT >= FOUR_STAR_CUT_PCT + 5 THEN 5 WHEN RATE_PCT >= FOUR_STAR_CUT_PCT THEN 4
               WHEN RATE_PCT >= FOUR_STAR_CUT_PCT - 6 THEN 3 ELSE 2 END AS MEASURE_STARS
FROM x;

-- Medicaid redeterminations (1 roster row = 100 members). Central losses are mostly procedural (paperwork).
CREATE OR REPLACE TABLE MEDICAID_REDETERMINATIONS AS
WITH x AS (
  SELECT MEMBER_ID, REGION, LOB, DISENROLL_DATE,
         COALESCE(DISENROLL_DATE, DATEADD(day, MOD(ABS(HASH('rd', MEMBER_ID)), 365), '2026-01-01'::DATE)) AS RENEWAL_DUE_DATE,
         U01('ro' || MEMBER_ID) AS UO
  FROM MEMBERS WHERE LOB = 'Medicaid')
SELECT MEMBER_ID, REGION, LOB, RENEWAL_DUE_DATE, 100 AS MEMBERS_REPRESENTED,
       CASE WHEN DISENROLL_DATE IS NULL THEN IFF(UO < 0.55, 'Renewed - ex parte', 'Renewed - form returned')
            WHEN UO < IFF(REGION = 'Central', 0.70, 0.40) THEN 'Terminated - procedural (no response)'
            ELSE 'Terminated - ineligible' END AS OUTCOME,
       U01('rc' || MEMBER_ID) < IFF(DISENROLL_DATE IS NULL, 0.70, IFF(REGION = 'Central', 0.25, 0.60)) AS OUTREACH_CONTACTED,
       IFF(OUTCOME LIKE '%procedural%', U01('rw' || MEMBER_ID) < 0.30, FALSE) AS REENROLLED_WITHIN_90D
FROM x WHERE RENEWAL_DUE_DATE BETWEEN '2026-06-08' AND '2026-12-04';

-- Appeals on denied prior auths and claims. ClearView RBM imaging denials are overturned far more often.
CREATE OR REPLACE TABLE APPEALS AS
WITH a AS (
  SELECT 'PA-' || PA_ID AS APPEAL_ID, 'Prior auth' AS SOURCE, MEMBER_ID, REGION, LOB, PA_CATEGORY AS CATEGORY, REVIEW_VENDOR,
         DATEADD(day, 3 + FLOOR(8 * U01('apl' || PA_ID)), DECIDED_TS::DATE) AS FILED_DATE,
         DATEADD(day, 7 + FLOOR(10 * U01('apd' || PA_ID)), FILED_DATE) AS DEC,
         U01('apo' || PA_ID) < IFF(REVIEW_VENDOR = 'ClearView RBM', 0.58, 0.30) AS OVR
  FROM PRIOR_AUTHS WHERE STATUS = 'denied' AND U01('ap' || PA_ID) < 0.35
  UNION ALL
  SELECT 'CL-' || CLAIM_ID, 'Claim', MEMBER_ID, REGION, LOB, SERVICE_CATEGORY, 'In-house UM',
         DATEADD(day, 10 + FLOOR(20 * U01('apl' || CLAIM_ID)), SERVICE_DATE) AS FILED_DATE,
         DATEADD(day, 15 + FLOOR(15 * U01('apd' || CLAIM_ID)), FILED_DATE) AS DEC,
         U01('apo' || CLAIM_ID) < 0.35
  FROM CLAIMS WHERE CLAIM_STATUS = 'denied' AND U01('ap' || CLAIM_ID) < 0.10)
SELECT APPEAL_ID, SOURCE, MEMBER_ID, REGION, LOB, CATEGORY, REVIEW_VENDOR, FILED_DATE,
       IFF(DEC > '2026-12-04', NULL, DEC) AS DECIDED_DATE,
       IFF(DEC > '2026-12-04', 'pending', IFF(OVR, 'overturned', 'upheld')) AS OUTCOME
FROM a WHERE FILED_DATE <= '2026-12-04';

-- Member and provider call center. Q4: MA pharmacy (GLP-1 coverage) calls, Commercial PA-status calls and
-- Central Medicaid enrollment calls rise; one shared queue, so speed of answer and abandonment degrade.
CREATE OR REPLACE TABLE CALL_CENTER_DAILY AS
WITH rs (CALL_REASON, SHARE) AS (
  SELECT * FROM VALUES ('Benefits', 0.25), ('Claims and billing', 0.25), ('Pharmacy coverage', 0.15),
                       ('Prior auth status', 0.15), ('ID card and enrollment', 0.20)),
c AS (
  SELECT m.REGION, m.LOB, m.MEMBER_DATE AS CALL_DATE, rs.CALL_REASON,
         ROUND(m.MEMBERS * DECODE(m.LOB, 'Commercial', 0.0027, 'Medicaid', 0.0039, 0.0048) * rs.SHARE
               * CASE WHEN m.LOB = 'Medicare Advantage' AND rs.CALL_REASON = 'Pharmacy coverage' THEN 1 + 1.5 * RAMP(m.MEMBER_DATE)
                      WHEN m.LOB = 'Commercial' AND rs.CALL_REASON = 'Prior auth status' THEN 1 + 1.2 * RAMP(m.MEMBER_DATE)
                      WHEN m.LOB = 'Medicaid' AND rs.CALL_REASON = 'ID card and enrollment'
                      THEN 1 + 10 * s.MCD_DROP * LEAST(1, GREATEST(0, DATEDIFF(day, '2026-09-05', m.MEMBER_DATE) / 90.0)) ELSE 1 END
               * (0.9 + 0.2 * U01('cc' || s.SEG_ID || rs.CALL_REASON || m.MEMBER_DATE))) AS CALLS
  FROM MEMBERSHIP_DAILY m JOIN SEGMENTS s ON s.REGION = m.REGION AND s.LOB = m.LOB CROSS JOIN rs),
t AS (
  SELECT CALL_DATE, SUM(CALLS) AS TOT FROM c GROUP BY 1),
q AS (
  SELECT CALL_DATE, TOT / AVG(IFF(CALL_DATE BETWEEN '2026-07-01' AND '2026-09-30', TOT, NULL)) OVER () AS LOAD_RATIO FROM t)
SELECT c.REGION, c.LOB, c.CALL_DATE, c.CALL_REASON, c.CALLS,
       ROUND(35 * POWER(q.LOAD_RATIO, 8) * (0.9 + 0.2 * U01('asa' || c.CALL_DATE))) AS AVG_SPEED_ANSWER_SEC,
       FLOOR(c.CALLS * LEAST(25, 1.5 + AVG_SPEED_ANSWER_SEC / 20) / 100 + U01('ab' || c.REGION || c.LOB || c.CALL_REASON || c.CALL_DATE)) AS ABANDONED,
       ROUND(380 + 60 * U01('aht' || c.REGION || c.LOB || c.CALL_REASON || c.CALL_DATE)) AS AVG_HANDLE_SEC
FROM c JOIN q ON q.CALL_DATE = c.CALL_DATE;

-- h. Precomputed daily metrics (region x line of business) ---------------------
CREATE OR REPLACE TABLE METRIC_DAILY (
  FACILITY_NAME VARCHAR, UNIT_NAME VARCHAR, METRIC VARCHAR, METRIC_DATE DATE, VALUE FLOAT)
  COMMENT = 'One value per region (FACILITY_NAME), line of business (UNIT_NAME), metric and day. Synthetic.';
INSERT INTO METRIC_DAILY
WITH cl AS (
  SELECT REGION, LOB, SERVICE_DATE AS D, SUM(PAID_USD) AS PAID,
         SUM(IFF(SERVICE_CATEGORY = 'Pharmacy-Specialty(GLP-1)', PAID_USD, 0)) AS SPEC,
         SUM(IFF(SERVICE_CATEGORY = 'ER', 1, 0)) AS ER_N,
         100 * AVG(IFF(CLAIM_STATUS = 'denied', 1, 0)) AS DEN
  FROM CLAIMS GROUP BY 1, 2, 3),
b AS (
  SELECT p.REGION, p.LOB, p.PREMIUM_DATE AS D, p.MEMBERS, p.PREMIUM_USD, cl.PAID, cl.SPEC, cl.ER_N, cl.DEN,
         -- MLR is reported on a trailing 7 days (paid over earned premium), so the Q4 climb reads as a trend, not daily noise.
         SUM(cl.PAID) OVER (PARTITION BY p.REGION, p.LOB ORDER BY p.PREMIUM_DATE ROWS BETWEEN 6 PRECEDING AND CURRENT ROW) AS PAID_7D,
         SUM(p.PREMIUM_USD) OVER (PARTITION BY p.REGION, p.LOB ORDER BY p.PREMIUM_DATE ROWS BETWEEN 6 PRECEDING AND CURRENT ROW) AS PREMIUM_7D
  FROM PREMIUMS p JOIN cl ON cl.REGION = p.REGION AND cl.LOB = p.LOB AND cl.D = p.PREMIUM_DATE)
SELECT REGION, LOB, 'mlr_pct', D, ROUND(100 * PAID_7D / PREMIUM_7D, 2) FROM b
UNION ALL SELECT REGION, LOB, 'pmpm_cost_usd', D, ROUND(PAID * 365 / 12 / MEMBERS, 2) FROM b
UNION ALL SELECT REGION, LOB, 'members', D, MEMBERS FROM b
UNION ALL SELECT REGION, LOB, 'claim_denial_rate_pct', D, ROUND(DEN, 2) FROM b
UNION ALL SELECT REGION, LOB, 'er_visits_per_1000', D, ROUND(ER_N * 365000 / MEMBERS, 1) FROM b
UNION ALL SELECT REGION, LOB, 'specialty_rx_cost_usd', D, ROUND(SPEC, 2) FROM b
UNION ALL
SELECT REGION, LOB, 'pa_turnaround_hours', DECIDED_TS::DATE, ROUND(AVG(TURNAROUND_HOURS), 1)
  FROM PRIOR_AUTHS WHERE DECIDED_TS IS NOT NULL AND DECIDED_TS::DATE <= '2026-12-04' GROUP BY 1, 2, 3, 4
UNION ALL
SELECT REGION, LOB, 'care_gap_closure_pct', GAP_DATE, ROUND(100 * AVG(IFF(STATUS = 'closed', 1, 0)), 1)
  FROM CARE_GAPS GROUP BY 1, 2, 3, 4
UNION ALL
SELECT m.REGION, m.LOB, 'complaints_per_1000', m.MEMBER_DATE, ROUND(COUNT(c.COMPLAINT_ID) * 365000 / m.MEMBERS, 1)
  FROM MEMBERSHIP_DAILY m LEFT JOIN MEMBER_COMPLAINTS c
    ON c.REGION = m.REGION AND c.LOB = m.LOB AND c.COMPLAINT_DATE = m.MEMBER_DATE
  GROUP BY m.REGION, m.LOB, m.MEMBER_DATE, m.MEMBERS;

-- Driver metrics (region x line of business x day).
INSERT INTO METRIC_DAILY
WITH ip AS (
  SELECT REGION, LOB, ADMIT_DATE AS D, COUNT(*) AS N, AVG(LOS_DAYS) AS ALOS,
         AVG(IFF(CLAIM_STATUS = 'paid', PAID_USD, NULL)) AS CPA, 100 * AVG(IFF(SHORT_STAY, 1, 0)) AS SS
  FROM INPATIENT_ADMISSIONS GROUP BY 1, 2, 3),
sp AS (
  SELECT REGION, LOB, SERVICE_DATE AS D, SUM(PAID_USD) AS SPEC FROM CLAIMS
  WHERE SERVICE_CATEGORY = 'Pharmacy-Specialty(GLP-1)' GROUP BY 1, 2, 3)
SELECT m.REGION, m.LOB, 'admits_per_1000', m.MEMBER_DATE, ROUND(COALESCE(ip.N, 0) * 365000 / m.MEMBERS, 1)
  FROM MEMBERSHIP_DAILY m LEFT JOIN ip ON ip.REGION = m.REGION AND ip.LOB = m.LOB AND ip.D = m.MEMBER_DATE
UNION ALL SELECT REGION, LOB, 'inpatient_alos_days', D, ROUND(ALOS, 2) FROM ip
UNION ALL SELECT REGION, LOB, 'cost_per_admit_usd', D, ROUND(CPA, 0) FROM ip WHERE CPA IS NOT NULL
UNION ALL SELECT REGION, LOB, 'short_stay_admit_pct', D, ROUND(SS, 1) FROM ip
UNION ALL SELECT g.REGION, g.LOB, 'glp1_utilizers', g.UTIL_DATE, g.ACTIVE_UTILIZERS FROM GLP1_UTILIZATION_DAILY g
UNION ALL SELECT g.REGION, g.LOB, 'glp1_new_starts', g.UTIL_DATE, g.NEW_STARTS FROM GLP1_UTILIZATION_DAILY g
UNION ALL SELECT g.REGION, g.LOB, 'glp1_cost_per_utilizer_usd', g.UTIL_DATE, ROUND(sp.SPEC * 365 / 12 / g.ACTIVE_UTILIZERS, 0)
  FROM GLP1_UTILIZATION_DAILY g JOIN sp ON sp.REGION = g.REGION AND sp.LOB = g.LOB AND sp.D = g.UTIL_DATE
UNION ALL SELECT REGION, LOB, 'raf_score', RISK_DATE, AVG_RAF_SCORE FROM RISK_ADJUSTMENT_DAILY
UNION ALL SELECT REGION, LOB, 'hcc_gap_closure_pct', RISK_DATE, HCC_GAP_CLOSURE_PCT FROM RISK_ADJUSTMENT_DAILY
UNION ALL SELECT REGION, LOB, 'stars_projected_rating', MEASURE_DATE, ROUND(SUM(WEIGHT * MEASURE_STARS) / SUM(WEIGHT), 2)
  FROM STARS_MEASURE_DAILY GROUP BY 1, 2, 3, 4
UNION ALL SELECT REGION, LOB, DECODE(MEASURE, 'Breast Cancer Screening', 'bcs_screening_pct', 'Diabetes A1c Control', 'a1c_control_pct',
                                     'Controlling Blood Pressure', 'bp_control_pct', 'Medication Adherence - Diabetes', 'med_adherence_diabetes_pct',
                                     'Medication Adherence - Statins', 'med_adherence_statins_pct', 'CAHPS Rating of Health Plan', 'cahps_plan_rating_pct'),
          MEASURE_DATE, RATE_PCT
  FROM STARS_MEASURE_DAILY WHERE MEASURE <> 'Medication Adherence - RAS'
UNION ALL SELECT REGION, LOB, 'pa_requests', SUBMITTED_TS::DATE, COUNT(*) FROM PRIOR_AUTHS GROUP BY 1, 2, 3, 4
UNION ALL SELECT REGION, LOB, 'pa_denial_rate_pct', DECIDED_TS::DATE, ROUND(100 * AVG(IFF(STATUS = 'denied', 1, 0)), 1)
  FROM PRIOR_AUTHS WHERE DECIDED_TS IS NOT NULL AND DECIDED_TS::DATE <= '2026-12-04' GROUP BY 1, 2, 3, 4
UNION ALL SELECT m.REGION, m.LOB, 'appeals_per_1000', m.MEMBER_DATE, ROUND(COUNT(a.APPEAL_ID) * 365000 / m.MEMBERS, 2)
  FROM MEMBERSHIP_DAILY m LEFT JOIN APPEALS a ON a.REGION = m.REGION AND a.LOB = m.LOB AND a.FILED_DATE = m.MEMBER_DATE
  GROUP BY m.REGION, m.LOB, m.MEMBER_DATE, m.MEMBERS
UNION ALL SELECT REGION, LOB, 'appeal_overturn_pct', DECIDED_DATE, ROUND(100 * AVG(IFF(OUTCOME = 'overturned', 1, 0)), 1)
  FROM APPEALS WHERE DECIDED_DATE IS NOT NULL GROUP BY 1, 2, 3, 4
UNION ALL SELECT REGION, LOB, 'calls', CALL_DATE, SUM(CALLS) FROM CALL_CENTER_DAILY GROUP BY 1, 2, 3, 4
UNION ALL SELECT REGION, LOB, 'call_asa_sec', CALL_DATE, ROUND(SUM(AVG_SPEED_ANSWER_SEC * CALLS) / NULLIF(SUM(CALLS), 0), 0)
  FROM CALL_CENTER_DAILY GROUP BY 1, 2, 3, 4
UNION ALL SELECT REGION, LOB, 'call_abandon_pct', CALL_DATE, ROUND(100 * SUM(ABANDONED) / NULLIF(SUM(CALLS), 0), 1)
  FROM CALL_CENTER_DAILY GROUP BY 1, 2, 3, 4
UNION ALL SELECT m.REGION, m.LOB, k.METRIC, m.MEMBER_DATE,
                 SUM(IFF(r.MEMBER_ID IS NULL, 0, CASE k.METRIC WHEN 'redeterminations_due' THEN 100
                                                  ELSE IFF(r.OUTCOME LIKE '%procedural%', 100, 0) END))
  FROM MEMBERSHIP_DAILY m CROSS JOIN (SELECT COLUMN1 AS METRIC FROM VALUES ('redeterminations_due'), ('procedural_terminations')) k
  LEFT JOIN MEDICAID_REDETERMINATIONS r ON r.REGION = m.REGION AND r.RENEWAL_DUE_DATE = m.MEMBER_DATE
  WHERE m.LOB = 'Medicaid' GROUP BY 1, 2, 3, 4
UNION ALL
-- Trailing 7-day renewal retention (renewed / due) so the daily series is not mostly empty.
SELECT m.REGION, m.LOB, 'renewal_retention_pct', m.MEMBER_DATE, ROUND(100 * AVG(IFF(r.OUTCOME LIKE 'Renewed%', 1, 0)), 1)
  FROM MEMBERSHIP_DAILY m JOIN MEDICAID_REDETERMINATIONS r
    ON r.REGION = m.REGION AND r.RENEWAL_DUE_DATE BETWEEN DATEADD(day, -6, m.MEMBER_DATE) AND m.MEMBER_DATE
  WHERE m.LOB = 'Medicaid' GROUP BY 1, 2, 3, 4;

DROP TABLE IF EXISTS DAYS;
DROP TABLE IF EXISTS K100;

-- h2. Metric catalog (one row per METRIC_DAILY key; the app reads label, unit, kind, synonyms) ---------
CREATE OR REPLACE TABLE METRIC_CATALOG (
  METRIC VARCHAR, LABEL VARCHAR, UNIT VARCHAR, KIND VARCHAR, DESCRIPTION VARCHAR, SYNONYMS ARRAY, DEFAULT_GRAIN VARCHAR)
  COMMENT = 'Definitions for every METRIC_DAILY key. KIND additive = sum over days; rate = average over days; level = take last day (sum across regions).';
INSERT INTO METRIC_CATALOG
SELECT COLUMN1, COLUMN2, COLUMN3, COLUMN4, COLUMN5, SPLIT(COLUMN6, '|'), COLUMN7 FROM VALUES
 ('mlr_pct','Medical loss ratio','pct','rate','Paid claims over earned premium, trailing 7 days, percent.','mlr|loss ratio|medical loss ratio|benefit ratio','region_lob'),
 ('pmpm_cost_usd','Medical cost PMPM','usd_pmpm','rate','Paid claims per member per month.','pmpm|per member per month|cost pmpm','region_lob'),
 ('members','Members','members','level','Enrolled members on the day; take the last day, never sum days.','membership|enrollment|lives','region_lob'),
 ('claim_denial_rate_pct','Claim denial rate','pct','rate','Percent of claims denied.','claim denials|denial rate','region_lob'),
 ('er_visits_per_1000','ER visits per 1000','per_1000','rate','ER visits per 1000 members, annualized.','er utilization|emergency visits','region_lob'),
 ('specialty_rx_cost_usd','Specialty pharmacy (GLP-1) spend','usd','additive','Daily paid specialty pharmacy dollars, mainly GLP-1.','glp-1 spend|specialty pharmacy|specialty rx','region_lob'),
 ('pa_turnaround_hours','Prior auth turnaround','hours','rate','Average hours from PA submission to decision (by decided date).','pa turnaround|auth turnaround|tat','region_lob'),
 ('pa_requests','Prior auth requests','count','additive','Prior authorization requests submitted.','pa volume|auth requests','region_lob'),
 ('pa_denial_rate_pct','Prior auth denial rate','pct','rate','Percent of decided prior auths denied.','pa denials|auth denial rate','region_lob'),
 ('appeals_per_1000','Appeals per 1000','per_1000','rate','Appeals filed per 1000 members, annualized.','appeals|appeal rate','region_lob'),
 ('appeal_overturn_pct','Appeal overturn rate','pct','rate','Percent of decided appeals overturned (original denial reversed).','overturns|appeal overturn','region_lob'),
 ('care_gap_closure_pct','Care gap closure','pct','rate','Percent of HEDIS / Stars care gaps closed (all measures).','gap closure|hedis|care gaps','region_lob'),
 ('complaints_per_1000','Complaints per 1000','per_1000','rate','Member complaints and grievances per 1000 members, annualized.','complaints|grievances|ctm','region_lob'),
 ('admits_per_1000','Inpatient admits per 1000','per_1000','rate','Inpatient admissions per 1000 members, annualized.','admits per thousand|admission rate|inpatient utilization','region_lob'),
 ('inpatient_alos_days','Inpatient average length of stay','days','rate','Average inpatient length of stay in days.','alos|length of stay','region_lob'),
 ('cost_per_admit_usd','Cost per admission','usd_pmpm','rate','Average paid per inpatient admission (unit cost).','unit cost|cost per admit|cost per case','region_lob'),
 ('short_stay_admit_pct','Short-stay admits share','pct','rate','Percent of admissions with 1-2 day stays (low-acuity, observation candidates).','short stay|one day stays|observation','region_lob'),
 ('glp1_utilizers','GLP-1 utilizers','members','level','Members with an active GLP-1 prescription; take the last day.','glp-1 users|glp1 utilizers|ozempic|wegovy','region_lob'),
 ('glp1_new_starts','GLP-1 new starts','count','additive','Members starting a GLP-1 that day.','new starts|glp-1 starts','region_lob'),
 ('glp1_cost_per_utilizer_usd','GLP-1 cost per utilizer per month','usd_pmpm','rate','Monthly GLP-1 paid per active utilizer (unit cost).','glp-1 unit cost|cost per utilizer','region_lob'),
 ('raf_score','Average risk score (RAF)','score','level','Average Medicare Advantage risk adjustment factor.','raf|risk score|risk adjustment','region_lob'),
 ('hcc_gap_closure_pct','HCC coding gap closure','pct','level','Year-to-date percent of suspected HCC coding gaps closed (MA).','coding gaps|hcc gaps|suspect closure|hcc gap closure|hcc closure|hcc coding|coding gap closure','region_lob'),
 ('stars_projected_rating','Projected Stars rating','score','level','Weighted projected Medicare Star rating from measure-level stars (rounds to half stars).','stars|star rating|stars rating','region_lob'),
 ('bcs_screening_pct','Breast cancer screening closure','pct','level','Rolling Stars measure rate, breast cancer screening (4-star cut 74).','breast cancer screening|mammography|bcs','region_lob'),
 ('a1c_control_pct','Diabetes A1c control closure','pct','level','Rolling Stars measure rate, diabetes A1c control (cut 70).','a1c|hba1c|diabetes control','region_lob'),
 ('bp_control_pct','Blood pressure control closure','pct','level','Rolling Stars measure rate, controlling blood pressure (cut 72).','blood pressure|hypertension control','region_lob'),
 ('med_adherence_diabetes_pct','Medication adherence - diabetes','pct','level','Part D adherence for diabetes medications (cut 86).','diabetes adherence|med adherence|pdc','region_lob'),
 ('med_adherence_statins_pct','Medication adherence - statins','pct','level','Part D adherence for statins (cut 88).','statin adherence','region_lob'),
 ('cahps_plan_rating_pct','CAHPS plan rating satisfaction','pct','level','CAHPS rating of health plan, percent 9-10 (cut 86).','cahps|member satisfaction|member experience','region_lob'),
 ('calls','Call volume','count','additive','Member and provider calls received.','call volume|calls','region_lob'),
 ('call_asa_sec','Call speed of answer','seconds','rate','Average speed of answer in seconds (shared queue).','asa|speed of answer|answer time|hold time|wait time','region_lob'),
 ('call_abandon_pct','Call abandonment','pct','rate','Percent of calls abandoned before answer.','abandonment|abandon rate|dropped calls','region_lob'),
 ('redeterminations_due','Medicaid renewals due','count','additive','Medicaid members with a renewal due that day.','redeterminations|renewals due|unwinding','region_lob'),
 ('procedural_terminations','Medicaid procedural terminations','count','additive','Members terminated for paperwork (no response), not ineligibility.','procedural disenrollment|paperwork terminations','region_lob'),
 ('renewal_retention_pct','Medicaid renewal completion','pct','rate','Trailing 7-day percent of due renewals that were renewed.','retention|renewal rate|redetermination retention','region_lob');
-- Direction: TRUE when a rise is good news (the app colours deltas and says "wrong way" from this). GLP-1 utilizers is FALSE: the story is cost. Safe to rerun alone.
ALTER TABLE METRIC_CATALOG ADD COLUMN IF NOT EXISTS HIGHER_IS_BETTER BOOLEAN COMMENT 'TRUE when an increase is favourable; FALSE when an increase is unfavourable.';
UPDATE METRIC_CATALOG SET HIGHER_IS_BETTER = METRIC IN ('members','care_gap_closure_pct','raf_score','hcc_gap_closure_pct','stars_projected_rating','bcs_screening_pct','a1c_control_pct','bp_control_pct','med_adherence_diabetes_pct','med_adherence_statins_pct','cahps_plan_rating_pct','renewal_retention_pct');
SELECT 'catalog gaps' AS CHECK_NAME, COUNT(*) AS N FROM (SELECT DISTINCT METRIC FROM METRIC_DAILY) m LEFT JOIN METRIC_CATALOG c USING (METRIC) WHERE c.METRIC IS NULL;

-- i. Day brief (one row, spoken-friendly) --------------------------------------
CREATE OR REPLACE VIEW DAY_BRIEF AS
WITH m AS (
  SELECT *, CASE WHEN METRIC_DATE >= '2026-11-28' THEN 'C' WHEN METRIC_DATE >= '2026-11-21' THEN 'P' END AS WK,
         CASE WHEN METRIC_DATE >= '2026-10-01' THEN 'Q4' WHEN METRIC_DATE >= '2026-07-01' THEN 'Q3' END AS QT
  FROM METRIC_DAILY),
s AS (
  SELECT
    AVG(IFF(WK='C'  AND UNIT_NAME='Medicare Advantage' AND METRIC='mlr_pct', VALUE, NULL)) AS MLR_C,
    AVG(IFF(WK='P'  AND UNIT_NAME='Medicare Advantage' AND METRIC='mlr_pct', VALUE, NULL)) AS MLR_P,
    AVG(IFF(QT='Q4' AND UNIT_NAME='Medicare Advantage' AND METRIC='mlr_pct', VALUE, NULL)) AS MLR_Q4,
    AVG(IFF(QT='Q3' AND UNIT_NAME='Medicare Advantage' AND METRIC='mlr_pct', VALUE, NULL)) AS MLR_Q3,
    AVG(IFF(WK='C'  AND UNIT_NAME='Medicare Advantage' AND FACILITY_NAME='South' AND METRIC='mlr_pct', VALUE, NULL)) AS MLR_SC,
    SUM(IFF(WK='C'  AND UNIT_NAME='Medicare Advantage' AND METRIC='specialty_rx_cost_usd', VALUE, 0)) AS SPX_C,
    SUM(IFF(QT='Q3' AND UNIT_NAME='Medicare Advantage' AND METRIC='specialty_rx_cost_usd', VALUE, 0)) * 7 / 92 AS SPX_Q3W,
    SUM(IFF(METRIC_DATE='2026-12-04' AND UNIT_NAME='Medicaid' AND METRIC='members', VALUE, 0)) AS MCD_NOW,
    SUM(IFF(METRIC_DATE='2026-09-05' AND UNIT_NAME='Medicaid' AND METRIC='members', VALUE, 0)) AS MCD_90,
    SUM(IFF(METRIC_DATE='2026-12-04' AND UNIT_NAME='Medicaid' AND FACILITY_NAME='Central' AND METRIC='members', VALUE, 0)) AS MCDC_NOW,
    SUM(IFF(METRIC_DATE='2026-09-05' AND UNIT_NAME='Medicaid' AND FACILITY_NAME='Central' AND METRIC='members', VALUE, 0)) AS MCDC_90,
    AVG(IFF(WK='C'  AND UNIT_NAME='Medicare Advantage' AND METRIC='complaints_per_1000', VALUE, NULL)) AS CMP_C,
    AVG(IFF(WK='P'  AND UNIT_NAME='Medicare Advantage' AND METRIC='complaints_per_1000', VALUE, NULL)) AS CMP_P,
    AVG(IFF(QT='Q3' AND UNIT_NAME='Medicare Advantage' AND METRIC='complaints_per_1000', VALUE, NULL)) AS CMP_Q3
  FROM m),
ip AS (
  SELECT SUM(IFF(SERVICE_DATE >= '2026-11-28', 1, 0)) AS IP_C,
         SUM(IFF(SERVICE_DATE BETWEEN '2026-07-01' AND '2026-09-30', 1, 0)) * 7 / 92 AS IP_Q3W
  FROM CLAIMS WHERE LOB = 'Medicare Advantage' AND SERVICE_CATEGORY = 'Inpatient'),
pa AS (
  SELECT AVG(IFF(DECIDED_TS::DATE >= '2026-11-28', TURNAROUND_HOURS, NULL)) AS PA_C,
         AVG(IFF(DECIDED_TS::DATE BETWEEN '2026-11-21' AND '2026-11-27', TURNAROUND_HOURS, NULL)) AS PA_P,
         AVG(IFF(DECIDED_TS::DATE BETWEEN '2026-07-01' AND '2026-09-30', TURNAROUND_HOURS, NULL)) AS PA_Q3,
         100 * AVG(IFF(DECIDED_TS::DATE >= '2026-11-28', IFF(STATUS = 'denied', 1, 0), NULL)) AS PAD_C,
         100 * AVG(IFF(DECIDED_TS::DATE BETWEEN '2026-07-01' AND '2026-09-30', IFF(STATUS = 'denied', 1, 0), NULL)) AS PAD_Q3
  FROM PRIOR_AUTHS WHERE LOB = 'Commercial' AND PA_CATEGORY = 'Imaging' AND DECIDED_TS IS NOT NULL),
gp AS (
  SELECT 100 * AVG(IFF(GAP_DATE >= '2026-11-28', IFF(STATUS = 'closed', 1, 0), NULL)) AS BCS_C,
         100 * AVG(IFF(GAP_DATE BETWEEN '2026-11-21' AND '2026-11-27', IFF(STATUS = 'closed', 1, 0), NULL)) AS BCS_P,
         100 * AVG(IFF(GAP_DATE >= '2026-10-01', IFF(STATUS = 'closed', 1, 0), NULL)) AS BCS_Q4,
         100 * AVG(IFF(GAP_DATE BETWEEN '2026-07-01' AND '2026-09-30', IFF(STATUS = 'closed', 1, 0), NULL)) AS BCS_Q3
  FROM CARE_GAPS WHERE LOB = 'Medicare Advantage' AND MEASURE = 'Breast Cancer Screening'),
dr AS (
  SELECT SUM(IFF(METRIC_DATE = '2026-12-04' AND METRIC = 'glp1_utilizers', VALUE, 0)) AS G1_NOW,
         SUM(IFF(METRIC_DATE = '2026-09-30' AND METRIC = 'glp1_utilizers', VALUE, 0)) AS G1_Q3,
         AVG(IFF(METRIC_DATE >= '2026-11-28' AND METRIC = 'glp1_cost_per_utilizer_usd', VALUE, NULL)) AS G1C_C,
         AVG(IFF(METRIC_DATE BETWEEN '2026-07-01' AND '2026-09-30' AND METRIC = 'glp1_cost_per_utilizer_usd', VALUE, NULL)) AS G1C_Q3,
         AVG(IFF(METRIC_DATE >= '2026-11-28' AND FACILITY_NAME = 'South' AND METRIC = 'stars_projected_rating', VALUE, NULL)) AS STS_C
  FROM METRIC_DAILY WHERE UNIT_NAME = 'Medicare Advantage'),
rd AS (
  SELECT 100 * COUNT_IF(OUTCOME LIKE '%procedural%') / NULLIF(COUNT_IF(OUTCOME LIKE 'Terminated%'), 0) AS PROC_PCT
  FROM MEDICAID_REDETERMINATIONS WHERE REGION = 'Central' AND RENEWAL_DUE_DATE >= '2026-10-01'),
ap AS (
  SELECT 100 * AVG(IFF(OUTCOME = 'overturned', 1, 0)) AS OVR_PCT FROM APPEALS
  WHERE REVIEW_VENDOR = 'ClearView RBM' AND DECIDED_DATE IS NOT NULL),
cc AS (
  SELECT AVG(IFF(CALL_DATE >= '2026-11-28', AVG_SPEED_ANSWER_SEC, NULL)) AS ASA_C,
         AVG(IFF(CALL_DATE BETWEEN '2026-07-01' AND '2026-09-30', AVG_SPEED_ANSWER_SEC, NULL)) AS ASA_Q3
  FROM CALL_CENTER_DAILY)
SELECT
  'QBR brief for Cascadia Health Plan, Friday December 4, 2026. We compare this week, November 28 through December 4, with last week, '
  || 'and quarter to date with the third quarter. '
  || 'One. Medicare Advantage medical loss ratio is climbing. It averaged ' || TO_VARCHAR(ROUND(MLR_C)) || ' percent this week versus '
  || TO_VARCHAR(ROUND(MLR_P)) || ' percent last week, and ' || TO_VARCHAR(ROUND(MLR_Q4)) || ' percent quarter to date versus '
  || TO_VARCHAR(ROUND(MLR_Q3)) || ' percent last quarter. South is worst at about ' || TO_VARCHAR(ROUND(MLR_SC)) || ' percent. '
  || 'The driver is specialty pharmacy, mainly GLP-1 drugs, running about ' || TO_VARCHAR(ROUND(100 * (SPX_C / SPX_Q3W - 1)))
  || ' percent above the third quarter weekly run rate, plus inpatient admits up about ' || TO_VARCHAR(ROUND(100 * (IP_C / IP_Q3W - 1))) || ' percent. '
  || 'It is utilization, not price: MA GLP-1 utilizers rose from about ' || TO_VARCHAR(ROUND(G1_Q3 / 1000, 1)) || ' thousand at the end of September to '
  || TO_VARCHAR(ROUND(G1_NOW / 1000, 1)) || ' thousand, while cost per utilizer stayed near ' || TO_VARCHAR(ROUND(G1C_C, -2)) || ' dollars a month. '
  || 'Two. Medicaid membership is down about ' || TO_VARCHAR(ROUND(100 * (1 - MCD_NOW / MCD_90), 1)) || ' percent over 90 days after redeterminations, to about '
  || TO_VARCHAR(ROUND(MCD_NOW / 1000)) || ' thousand members. Central accounts for most of it, down about '
  || TO_VARCHAR(ROUND(100 * (1 - MCDC_NOW / MCDC_90))) || ' percent, and ' || TO_VARCHAR(ROUND(PROC_PCT)) || ' percent of Central terminations this quarter were procedural, not ineligibility. '
  || 'Three. Commercial imaging prior authorization turnaround averaged ' || TO_VARCHAR(ROUND(PA_C)) || ' hours this week versus '
  || TO_VARCHAR(ROUND(PA_P)) || ' last week and ' || TO_VARCHAR(ROUND(PA_Q3)) || ' last quarter, and the imaging denial rate rose to about '
  || TO_VARCHAR(ROUND(PAD_C)) || ' percent from ' || TO_VARCHAR(ROUND(PAD_Q3)) || ' after review moved to the ClearView vendor, whose denials are overturned on appeal ' || TO_VARCHAR(ROUND(OVR_PCT)) || ' percent of the time. '
  || 'Four. Medicare Advantage breast cancer screening gap closure fell to ' || TO_VARCHAR(ROUND(BCS_C)) || ' percent this week from '
  || TO_VARCHAR(ROUND(BCS_P)) || ' last week, ' || TO_VARCHAR(ROUND(BCS_Q4)) || ' quarter to date versus ' || TO_VARCHAR(ROUND(BCS_Q3))
  || ' last quarter, below the 74 percent Stars target. Medicare Advantage complaints rose to about ' || TO_VARCHAR(ROUND(CMP_C))
  || ' per thousand members annualized, from ' || TO_VARCHAR(ROUND(CMP_P)) || ' last week and ' || TO_VARCHAR(ROUND(CMP_Q3)) || ' last quarter, and call speed of answer slipped from ' || TO_VARCHAR(ROUND(ASA_Q3)) || ' to ' || TO_VARCHAR(ROUND(ASA_C)) || ' seconds. '
  || 'South projected Stars is about ' || TO_VARCHAR(ROUND(STS_C, 1)) || ', at risk of falling below 4 stars. '
  || 'Commercial and Medicaid loss ratios, claim denials and ER use are stable. Suggested focus: GLP-1 step therapy in South, Central Medicaid re-enrollment outreach, '
  || 'a ClearView imaging review, and mammography outreach to protect Stars. All figures are synthetic demo data.' AS BRIEF
FROM s, ip, pa, gp, dr, rd, ap, cc;

-- j. Semantic view -----------------------------------------------------------
CREATE OR REPLACE SEMANTIC VIEW PAYER_OPS_SV
  TABLES (
    metrics AS METRIC_DAILY
      WITH SYNONYMS ('daily metrics', 'kpis', 'scorecard')
      COMMENT = 'One value per region, line of business, metric and day. Use for trends, week-over-week and quarter-over-quarter comparisons.',
    catalog AS METRIC_CATALOG PRIMARY KEY (METRIC)
      WITH SYNONYMS ('metric definitions', 'kpi dictionary') COMMENT = 'Definition, unit and aggregation kind (additive, rate, level) of every metric key.',
    members AS MEMBERS PRIMARY KEY (MEMBER_ID)
      WITH SYNONYMS ('enrollees', 'member roster') COMMENT = 'Sample member roster (1 row per 100 members) with attributed provider group.',
    membership AS MEMBERSHIP_DAILY PRIMARY KEY (REGION, LOB, MEMBER_DATE)
      WITH SYNONYMS ('enrollment', 'membership', 'lives') COMMENT = 'Daily member count per region and line of business.',
    premiums AS PREMIUMS PRIMARY KEY (REGION, LOB, PREMIUM_DATE)
      WITH SYNONYMS ('revenue', 'premium') COMMENT = 'Daily earned premium per region and line of business.',
    provider_groups AS PROVIDER_GROUPS PRIMARY KEY (PROVIDER_GROUP_ID)
      WITH SYNONYMS ('network', 'provider groups', 'medical groups', 'physician groups') COMMENT = 'Fictional network provider groups: contract type (Value-based or Fee-for-service), quality score, GLP-1 prescribing protocol.',
    claims AS CLAIMS PRIMARY KEY (CLAIM_ID)
      WITH SYNONYMS ('medical claims', 'pharmacy claims', 'spend') COMMENT = 'Representative claims with paid amounts by service category and rendering provider group.',
    admissions AS INPATIENT_ADMISSIONS PRIMARY KEY (ADMIT_ID)
      WITH SYNONYMS ('inpatient admits', 'hospital admissions', 'IP') COMMENT = 'One row per inpatient admission: DRG family, short stay flag, admit source, length of stay, readmission, paid.',
    glp1 AS GLP1_UTILIZATION_DAILY PRIMARY KEY (REGION, LOB, UTIL_DATE)
      WITH SYNONYMS ('GLP-1 utilization', 'GLP-1 utilizers', 'new starts') COMMENT = 'Daily active GLP-1 utilizers, new starts (weight loss vs diabetes) and discontinuations.',
    rx_classes AS RX_DRUG_CLASS_DAILY PRIMARY KEY (REGION, LOB, FILL_DATE, DRUG_CLASS)
      WITH SYNONYMS ('drug classes', 'pharmacy spend by class', 'top drugs') COMMENT = 'Daily pharmacy paid dollars and scripts by drug class.',
    risk AS RISK_ADJUSTMENT_DAILY PRIMARY KEY (REGION, LOB, RISK_DATE)
      WITH SYNONYMS ('risk adjustment', 'RAF', 'HCC coding') COMMENT = 'Medicare Advantage daily average RAF, suspected HCC gaps, closure and chart reviews.',
    stars AS STARS_MEASURE_DAILY PRIMARY KEY (REGION, MEASURE_DATE, MEASURE)
      WITH SYNONYMS ('Star measures', 'Stars', 'quality measures') COMMENT = 'Medicare Advantage Star measure rates per region and day with weight, 4-star cut point and measure stars.',
    prior_auths AS PRIOR_AUTHS PRIMARY KEY (PA_ID)
      WITH SYNONYMS ('PA', 'prior authorization', 'utilization management', 'UM') COMMENT = 'Prior authorization requests with turnaround, status and review vendor.',
    appeals AS APPEALS PRIMARY KEY (APPEAL_ID)
      WITH SYNONYMS ('appeals', 'overturns') COMMENT = 'Appeals of denied prior auths and claims with outcome (overturned, upheld, pending).',
    care_gaps AS CARE_GAPS PRIMARY KEY (GAP_ID)
      WITH SYNONYMS ('HEDIS', 'quality gaps', 'care gaps') COMMENT = 'HEDIS / Stars care gaps with open or closed status.',
    complaints AS MEMBER_COMPLAINTS PRIMARY KEY (COMPLAINT_ID)
      WITH SYNONYMS ('grievances', 'complaints', 'CTM') COMMENT = 'Member complaints and grievances.',
    redeterminations AS MEDICAID_REDETERMINATIONS PRIMARY KEY (MEMBER_ID)
      WITH SYNONYMS ('Medicaid renewals', 'redeterminations', 'unwinding') COMMENT = 'Medicaid renewals due (1 row = 100 members) with outcome, outreach contact and re-enrollment.',
    calls AS CALL_CENTER_DAILY PRIMARY KEY (REGION, LOB, CALL_DATE, CALL_REASON)
      WITH SYNONYMS ('call center', 'member services', 'contact center') COMMENT = 'Daily calls by reason with speed of answer, abandoned calls and handle time.'
  )
  RELATIONSHIPS (
    metrics_to_catalog AS metrics (METRIC) REFERENCES catalog,
    claims_to_members AS claims (MEMBER_ID) REFERENCES members,
    claims_to_groups AS claims (PROVIDER_GROUP_ID) REFERENCES provider_groups,
    admissions_to_members AS admissions (MEMBER_ID) REFERENCES members,
    admissions_to_groups AS admissions (PROVIDER_GROUP_ID) REFERENCES provider_groups,
    pa_to_members AS prior_auths (MEMBER_ID) REFERENCES members,
    appeals_to_members AS appeals (MEMBER_ID) REFERENCES members,
    gaps_to_members AS care_gaps (MEMBER_ID) REFERENCES members,
    complaints_to_members AS complaints (MEMBER_ID) REFERENCES members,
    redet_to_members AS redeterminations (MEMBER_ID) REFERENCES members
  )
  FACTS (
    metrics.value AS VALUE COMMENT = 'Metric value. Only meaningful filtered by metric.',
    membership.member_count AS MEMBERS COMMENT = 'Members enrolled on the day.',
    premiums.premium_usd AS PREMIUM_USD COMMENT = 'Earned premium in US dollars for the day.',
    provider_groups.quality_score AS QUALITY_SCORE COMMENT = 'Network quality score, 1-5.',
    claims.paid_usd AS PAID_USD COMMENT = 'Paid amount in US dollars (0 for denied claims).',
    claims.billed_usd AS BILLED_USD COMMENT = 'Billed amount in US dollars.',
    admissions.los_days AS LOS_DAYS COMMENT = 'Inpatient length of stay in days.',
    admissions.admit_paid_usd AS PAID_USD COMMENT = 'Paid amount for the admission.',
    glp1.active_utilizers AS ACTIVE_UTILIZERS COMMENT = 'Members with an active GLP-1 on the day (take one day, never sum days).',
    glp1.new_starts AS NEW_STARTS COMMENT = 'GLP-1 new starts that day.',
    glp1.new_starts_weight_loss AS NEW_STARTS_WEIGHT_LOSS COMMENT = 'New starts for weight loss / cardiovascular indication.',
    glp1.new_starts_diabetes AS NEW_STARTS_DIABETES COMMENT = 'New starts for type 2 diabetes.',
    glp1.discontinued AS DISCONTINUED COMMENT = 'GLP-1 discontinuations that day.',
    rx_classes.rx_paid_usd AS PAID_USD COMMENT = 'Pharmacy paid dollars for the drug class.',
    rx_classes.scripts AS SCRIPTS COMMENT = 'Prescriptions filled.',
    risk.avg_raf_score AS AVG_RAF_SCORE COMMENT = 'Average risk adjustment factor on the day.',
    risk.suspected_hcc_gaps AS SUSPECTED_HCC_GAPS COMMENT = 'Suspected HCC coding gaps (year to date).',
    risk.hcc_gaps_closed AS HCC_GAPS_CLOSED COMMENT = 'Suspected HCC gaps closed (year to date).',
    risk.hcc_gap_closure_pct AS HCC_GAP_CLOSURE_PCT COMMENT = 'Year-to-date HCC gap closure percent.',
    risk.chart_reviews_completed AS CHART_REVIEWS_COMPLETED COMMENT = 'Chart reviews completed that day.',
    stars.rate_pct AS RATE_PCT COMMENT = 'Star measure rate percent.',
    stars.four_star_cut_pct AS FOUR_STAR_CUT_PCT COMMENT = '4-star cut point percent.',
    stars.weight AS WEIGHT COMMENT = 'Measure weight in the overall rating.',
    stars.measure_stars AS MEASURE_STARS COMMENT = 'Stars earned on the measure (2-5).',
    prior_auths.turnaround_hours AS TURNAROUND_HOURS COMMENT = 'Hours from submission to decision; null while pending.',
    calls.call_count AS CALLS COMMENT = 'Calls received.',
    calls.abandoned AS ABANDONED COMMENT = 'Calls abandoned.',
    calls.avg_speed_answer_sec AS AVG_SPEED_ANSWER_SEC COMMENT = 'Average speed of answer in seconds.',
    calls.avg_handle_sec AS AVG_HANDLE_SEC COMMENT = 'Average handle time in seconds.',
    redeterminations.members_represented AS MEMBERS_REPRESENTED COMMENT = 'Members represented by the roster row (100).'
  )
  DIMENSIONS (
    metrics.facility_name AS FACILITY_NAME WITH SYNONYMS ('region', 'market')
      COMMENT = 'Region: North, Central or South.',
    metrics.unit_name AS UNIT_NAME WITH SYNONYMS ('line of business', 'LOB', 'product', 'segment')
      COMMENT = 'Line of business: Commercial, Medicare Advantage (MA) or Medicaid.',
    metrics.metric AS METRIC WITH SYNONYMS ('kpi', 'measure')
      COMMENT = 'Metric key. Summed (additive): specialty_rx_cost_usd, pa_requests, glp1_new_starts, calls, redeterminations_due, procedural_terminations. Averaged (rate): mlr_pct, pmpm_cost_usd, claim_denial_rate_pct, er_visits_per_1000, pa_turnaround_hours, pa_denial_rate_pct, appeals_per_1000, appeal_overturn_pct, care_gap_closure_pct, complaints_per_1000, admits_per_1000, inpatient_alos_days, cost_per_admit_usd, short_stay_admit_pct, glp1_cost_per_utilizer_usd, call_asa_sec, call_abandon_pct, renewal_retention_pct. Level (take the last day, sum across regions only for counts): members, glp1_utilizers, raf_score, hcc_gap_closure_pct, stars_projected_rating, bcs_screening_pct, a1c_control_pct, bp_control_pct, med_adherence_diabetes_pct, med_adherence_statins_pct, cahps_plan_rating_pct. See METRIC_CATALOG.',
    metrics.metric_date AS METRIC_DATE WITH SYNONYMS ('date', 'day')
      COMMENT = 'Day of the metric. Today is 2026-12-04.',
    metrics.metric_quarter AS IFF(metrics.METRIC_DATE >= '2026-10-01'::DATE, 'Q4 2026', IFF(metrics.METRIC_DATE >= '2026-07-01'::DATE, 'Q3 2026', 'Q2 2026'))
      WITH SYNONYMS ('quarter') COMMENT = 'Calendar quarter of the metric date. Q4 2026 is quarter to date through 2026-12-04.',
    catalog.metric AS METRIC COMMENT = 'Metric key.',
    catalog.label AS LABEL COMMENT = 'Human label of the metric.',
    catalog.unit AS UNIT COMMENT = 'Unit of the metric.',
    catalog.kind AS KIND COMMENT = 'additive, rate or level.',
    members.region AS REGION COMMENT = 'Member region.',
    members.lob AS LOB WITH SYNONYMS ('line of business') COMMENT = 'Member line of business.',
    members.age AS AGE COMMENT = 'Member age.',
    members.gender AS GENDER COMMENT = 'F or M.',
    members.disenroll_date AS DISENROLL_DATE COMMENT = 'Disenrollment date, null if active.',
    members.provider_group_id AS PROVIDER_GROUP_ID COMMENT = 'Attributed primary care provider group id.',
    membership.region AS REGION COMMENT = 'Region.',
    membership.lob AS LOB WITH SYNONYMS ('line of business') COMMENT = 'Line of business.',
    membership.member_date AS MEMBER_DATE COMMENT = 'Membership date.',
    premiums.region AS REGION COMMENT = 'Region.',
    premiums.lob AS LOB COMMENT = 'Line of business.',
    premiums.premium_date AS PREMIUM_DATE COMMENT = 'Premium date.',
    provider_groups.provider_group_name AS PROVIDER_GROUP_NAME WITH SYNONYMS ('group', 'provider group', 'medical group')
      COMMENT = 'Summit Medical Partners, Northgate Physicians (North); Riverbend Health, Cedar Valley Physicians (Central); Harborview Clinic Network, Pinecrest Health System (South).',
    provider_groups.region AS REGION COMMENT = 'Region of the provider group.',
    provider_groups.contract_type AS CONTRACT_TYPE WITH SYNONYMS ('value based', 'VBC', 'fee for service') COMMENT = 'Value-based or Fee-for-service.',
    provider_groups.glp1_prescribing_protocol AS GLP1_PRESCRIBING_PROTOCOL COMMENT = 'True if the group follows the plan GLP-1 step-therapy protocol.',
    claims.region AS REGION COMMENT = 'Region.',
    claims.lob AS LOB WITH SYNONYMS ('line of business') COMMENT = 'Line of business.',
    claims.service_date AS SERVICE_DATE COMMENT = 'Date of service.',
    claims.service_category AS SERVICE_CATEGORY WITH SYNONYMS ('category', 'GLP-1', 'specialty pharmacy', 'inpatient')
      COMMENT = 'Inpatient, Outpatient, Professional, Pharmacy-Specialty(GLP-1), Pharmacy-Retail or ER.',
    claims.claim_status AS CLAIM_STATUS COMMENT = 'paid or denied.',
    claims.drg_family AS DRG_FAMILY COMMENT = 'Inpatient DRG family (null for other categories).',
    admissions.region AS REGION COMMENT = 'Region.',
    admissions.lob AS LOB WITH SYNONYMS ('line of business') COMMENT = 'Line of business.',
    admissions.admit_date AS ADMIT_DATE COMMENT = 'Admission date.',
    admissions.drg_family AS DRG_FAMILY WITH SYNONYMS ('diagnosis', 'DRG', 'condition') COMMENT = 'Sepsis, Heart failure, Joint replacement, Pneumonia, Stroke, Cardiac procedure, Other medical; short-stay families: Chest pain / syncope, Cellulitis, Dehydration / UTI, COPD exacerbation.',
    admissions.short_stay AS SHORT_STAY COMMENT = 'True for 1-2 day low-acuity admissions (observation candidates).',
    admissions.admit_source AS ADMIT_SOURCE COMMENT = 'Emergency, Elective or Transfer.',
    admissions.readmit_30d AS READMIT_30D COMMENT = 'True if readmitted within 30 days.',
    glp1.region AS REGION COMMENT = 'Region.',
    glp1.lob AS LOB WITH SYNONYMS ('line of business') COMMENT = 'Line of business.',
    glp1.util_date AS UTIL_DATE COMMENT = 'Date.',
    rx_classes.region AS REGION COMMENT = 'Region.',
    rx_classes.lob AS LOB COMMENT = 'Line of business.',
    rx_classes.fill_date AS FILL_DATE COMMENT = 'Fill date.',
    rx_classes.drug_class AS DRUG_CLASS WITH SYNONYMS ('therapeutic class', 'drug category')
      COMMENT = 'GLP-1 agonists, Immunology biologics, Oral oncology, Insulins, Antihypertensives or Statins.',
    risk.region AS REGION COMMENT = 'Region.',
    risk.lob AS LOB COMMENT = 'Line of business (Medicare Advantage).',
    risk.risk_date AS RISK_DATE COMMENT = 'Date.',
    stars.region AS REGION COMMENT = 'Region (each region is its own MA contract).',
    stars.lob AS LOB COMMENT = 'Medicare Advantage.',
    stars.measure_date AS MEASURE_DATE COMMENT = 'Date.',
    stars.measure AS MEASURE WITH SYNONYMS ('Star measure')
      COMMENT = 'Breast Cancer Screening, Diabetes A1c Control, Controlling Blood Pressure, Medication Adherence - Diabetes, Medication Adherence - Statins, Medication Adherence - RAS, CAHPS Rating of Health Plan.',
    stars.measure_source AS MEASURE_SOURCE COMMENT = 'HEDIS, Part D or CAHPS.',
    prior_auths.region AS REGION COMMENT = 'Region.',
    prior_auths.lob AS LOB WITH SYNONYMS ('line of business') COMMENT = 'Line of business.',
    prior_auths.pa_category AS PA_CATEGORY WITH SYNONYMS ('auth type') COMMENT = 'Imaging, Surgery, Specialty Drug or DME.',
    prior_auths.submitted_date AS prior_auths.SUBMITTED_TS::DATE COMMENT = 'Date the PA was submitted.',
    prior_auths.decided_date AS prior_auths.DECIDED_TS::DATE COMMENT = 'Date the PA was decided; null if pending.',
    prior_auths.status AS STATUS COMMENT = 'approved, denied or pending.',
    prior_auths.review_vendor AS REVIEW_VENDOR WITH SYNONYMS ('vendor', 'RBM', 'radiology benefit manager')
      COMMENT = 'ClearView RBM (Commercial imaging from 2026-10-01) or In-house UM.',
    appeals.region AS REGION COMMENT = 'Region.',
    appeals.lob AS LOB COMMENT = 'Line of business.',
    appeals.source AS SOURCE COMMENT = 'Prior auth or Claim.',
    appeals.category AS CATEGORY COMMENT = 'PA category or claim service category.',
    appeals.review_vendor AS REVIEW_VENDOR COMMENT = 'Vendor that made the original denial.',
    appeals.filed_date AS FILED_DATE COMMENT = 'Appeal filed date.',
    appeals.decided_date AS DECIDED_DATE COMMENT = 'Appeal decided date; null if pending.',
    appeals.outcome AS OUTCOME COMMENT = 'overturned, upheld or pending.',
    care_gaps.region AS REGION COMMENT = 'Region.',
    care_gaps.lob AS LOB WITH SYNONYMS ('line of business') COMMENT = 'Line of business.',
    care_gaps.measure AS MEASURE WITH SYNONYMS ('HEDIS measure', 'Stars measure')
      COMMENT = 'Breast Cancer Screening, Diabetes A1c Control, Controlling Blood Pressure or Colorectal Screening.',
    care_gaps.gap_date AS GAP_DATE COMMENT = 'Date the gap was due for outreach.',
    care_gaps.status AS STATUS COMMENT = 'open or closed.',
    complaints.region AS REGION COMMENT = 'Region.',
    complaints.lob AS LOB COMMENT = 'Line of business.',
    complaints.complaint_date AS COMPLAINT_DATE COMMENT = 'Complaint date.',
    complaints.category AS CATEGORY COMMENT = 'Complaint category.',
    complaints.severity AS SEVERITY COMMENT = 'high or standard.',
    redeterminations.region AS REGION COMMENT = 'Region.',
    redeterminations.renewal_due_date AS RENEWAL_DUE_DATE COMMENT = 'Renewal due date (termination date for disenrolled members).',
    redeterminations.outcome AS OUTCOME WITH SYNONYMS ('renewal outcome')
      COMMENT = 'Renewed - ex parte, Renewed - form returned, Terminated - procedural (no response), Terminated - ineligible.',
    redeterminations.outreach_contacted AS OUTREACH_CONTACTED COMMENT = 'True if outreach reached the member before the due date.',
    redeterminations.reenrolled_within_90d AS REENROLLED_WITHIN_90D COMMENT = 'True if a procedurally terminated member re-enrolled within 90 days.',
    calls.region AS REGION COMMENT = 'Region.',
    calls.lob AS LOB COMMENT = 'Line of business.',
    calls.call_date AS CALL_DATE COMMENT = 'Call date.',
    calls.call_reason AS CALL_REASON WITH SYNONYMS ('reason', 'call driver')
      COMMENT = 'Benefits, Claims and billing, Pharmacy coverage, Prior auth status, ID card and enrollment.'
  )
  METRICS (
    metrics.total_value AS SUM(metrics.value) COMMENT = 'Sum of value. Use for additive metrics (see METRIC comment). Always filter by metric.',
    metrics.average_value AS AVG(metrics.value) COMMENT = 'Average daily value. Use for rate metrics. Always filter by metric.',
    membership.total_members AS SUM(membership.member_count) COMMENT = 'Members; filter to a single date then sum across regions and lines of business.',
    premiums.total_premium AS SUM(premiums.premium_usd) COMMENT = 'Total earned premium.',
    claims.total_paid AS SUM(claims.paid_usd) COMMENT = 'Total paid claims dollars.',
    claims.claim_count AS COUNT(claims.claim_id) COMMENT = 'Number of claims (utilization). Paid per claim is unit cost.',
    claims.paid_per_claim AS SUM(claims.paid_usd) / NULLIF(COUNT(claims.claim_id), 0) WITH SYNONYMS ('unit cost') COMMENT = 'Average paid per claim (unit cost).',
    claims.denial_rate_pct AS 100 * AVG(IFF(claims.claim_status = 'denied', 1, 0)) COMMENT = 'Claim denial rate percent.',
    admissions.admit_count AS COUNT(admissions.admit_id) COMMENT = 'Number of inpatient admissions.',
    admissions.avg_los_days AS AVG(admissions.los_days) COMMENT = 'Average inpatient length of stay.',
    admissions.short_stay_pct AS 100 * AVG(IFF(admissions.short_stay, 1, 0)) COMMENT = 'Percent of admissions that were 1-2 day short stays.',
    glp1.total_new_starts AS SUM(glp1.new_starts) COMMENT = 'GLP-1 new starts.',
    rx_classes.total_rx_paid AS SUM(rx_classes.rx_paid_usd) COMMENT = 'Pharmacy paid dollars.',
    risk.avg_raf AS AVG(risk.avg_raf_score) COMMENT = 'Average RAF score.',
    stars.avg_rate_pct AS AVG(stars.rate_pct) COMMENT = 'Average Star measure rate.',
    stars.weighted_stars AS SUM(stars.weight * stars.measure_stars) / NULLIF(SUM(stars.weight), 0) WITH SYNONYMS ('projected stars', 'star rating') COMMENT = 'Weighted projected Star rating; filter to a single date.',
    prior_auths.avg_turnaround_hours AS AVG(prior_auths.turnaround_hours) COMMENT = 'Average PA turnaround hours (decided only).',
    prior_auths.pa_count AS COUNT(prior_auths.pa_id) COMMENT = 'Number of PA requests.',
    prior_auths.pa_denial_rate_pct AS 100 * AVG(IFF(prior_auths.status = 'denied', 1, IFF(prior_auths.status = 'approved', 0, NULL))) COMMENT = 'PA denial rate percent of decided requests.',
    appeals.appeal_count AS COUNT(appeals.appeal_id) COMMENT = 'Number of appeals.',
    appeals.overturn_pct AS 100 * AVG(IFF(appeals.outcome = 'overturned', 1, IFF(appeals.outcome = 'upheld', 0, NULL))) COMMENT = 'Percent of decided appeals overturned.',
    care_gaps.closure_pct AS 100 * AVG(IFF(care_gaps.status = 'closed', 1, 0)) COMMENT = 'Care gap closure percent (HEDIS / Stars). Stars target for breast cancer screening is 74 percent.',
    care_gaps.gap_count AS COUNT(care_gaps.gap_id) COMMENT = 'Number of care gaps.',
    complaints.complaint_count AS COUNT(complaints.complaint_id) COMMENT = 'Number of complaints.',
    redeterminations.renewals_due_members AS SUM(redeterminations.members_represented) COMMENT = 'Members with a renewal due.',
    calls.total_calls AS SUM(calls.call_count) COMMENT = 'Calls received.',
    calls.abandon_rate_pct AS 100 * SUM(calls.abandoned) / NULLIF(SUM(calls.call_count), 0) COMMENT = 'Call abandonment percent.',
    calls.weighted_asa_sec AS SUM(calls.avg_speed_answer_sec * calls.call_count) / NULLIF(SUM(calls.call_count), 0) COMMENT = 'Average speed of answer in seconds, call weighted.'
  )
  COMMENT = 'Synthetic Cascadia Health Plan operations: MLR, PMPM, utilization vs unit cost, GLP-1, inpatient admits, provider groups, risk adjustment, Stars measures, prior auth and appeals, call center, Medicaid redeterminations, membership and complaints.'
  AI_SQL_GENERATION 'Demo today is fixed at 2026-12-04; never use CURRENT_DATE or DATE_TRUNC weeks. This week means 2026-11-28 through 2026-12-04 inclusive; last week means 2026-11-21 through 2026-11-27 inclusive. This quarter (quarter to date, Q4 2026) means 2026-10-01 through 2026-12-04; last quarter (Q3 2026) means 2026-07-01 through 2026-09-30. Prefer METRIC_DAILY and always filter by METRIC. In METRIC_DAILY, FACILITY_NAME is the region and UNIT_NAME is the line of business (Commercial, Medicare Advantage, Medicaid); MA means Medicare Advantage. Average daily values for ratio metrics (mlr_pct, pmpm_cost_usd, pa_turnaround_hours, rates, per_1000, pct). For members and other level metrics (glp1_utilizers, raf_score, stars, measure rates), never sum across days: take the last date in the period and sum (counts) or average (scores) across regions. Sum specialty_rx_cost_usd and other additive metrics. For why questions use the detail tables (claims by provider group, admissions, prior_auths by review_vendor, appeals, redeterminations, stars, calls).'
  AI_VERIFIED_QUERIES (
    ma_mlr_periods AS (
      QUESTION 'What is the Medicare Advantage MLR this week vs last week and quarter to date vs last quarter?'
      ONBOARDING_QUESTION TRUE
      SQL 'SELECT AVG(IFF(m.metric_date >= ''2026-11-28'', m.value, NULL)) AS this_week, AVG(IFF(m.metric_date BETWEEN ''2026-11-21'' AND ''2026-11-27'', m.value, NULL)) AS last_week, AVG(IFF(m.metric_date >= ''2026-10-01'', m.value, NULL)) AS qtd, AVG(IFF(m.metric_date BETWEEN ''2026-07-01'' AND ''2026-09-30'', m.value, NULL)) AS last_quarter FROM metrics AS m WHERE m.metric = ''mlr_pct'' AND m.unit_name = ''Medicare Advantage'''
    ),
    ma_mlr_by_region AS (
      QUESTION 'Medicare Advantage MLR by region quarter to date versus last quarter'
      SQL 'SELECT m.facility_name AS region, AVG(IFF(m.metric_date >= ''2026-10-01'', m.value, NULL)) AS qtd, AVG(IFF(m.metric_date BETWEEN ''2026-07-01'' AND ''2026-09-30'', m.value, NULL)) AS last_quarter FROM metrics AS m WHERE m.metric = ''mlr_pct'' AND m.unit_name = ''Medicare Advantage'' GROUP BY m.facility_name ORDER BY qtd DESC'
    ),
    ma_glp1_spend_run_rate AS (
      QUESTION 'How much is MA specialty pharmacy GLP-1 spend this week compared with the Q3 weekly run rate?'
      SQL 'SELECT SUM(IFF(m.metric_date >= ''2026-11-28'', m.value, 0)) AS this_week_usd, SUM(IFF(m.metric_date BETWEEN ''2026-07-01'' AND ''2026-09-30'', m.value, 0)) * 7 / 92 AS q3_weekly_usd FROM metrics AS m WHERE m.metric = ''specialty_rx_cost_usd'' AND m.unit_name = ''Medicare Advantage'''
    ),
    glp1_util_vs_price AS (
      QUESTION 'Is the GLP-1 increase utilization or price? MA utilizers and cost per utilizer by region'
      SQL 'SELECT m.facility_name AS region, SUM(IFF(m.metric = ''glp1_utilizers'' AND m.metric_date = ''2026-12-04'', m.value, 0)) AS utilizers_now, SUM(IFF(m.metric = ''glp1_utilizers'' AND m.metric_date = ''2026-09-30'', m.value, 0)) AS utilizers_end_q3, AVG(IFF(m.metric = ''glp1_cost_per_utilizer_usd'' AND m.metric_date >= ''2026-10-01'', m.value, NULL)) AS cost_per_utilizer_qtd, AVG(IFF(m.metric = ''glp1_cost_per_utilizer_usd'' AND m.metric_date BETWEEN ''2026-07-01'' AND ''2026-09-30'', m.value, NULL)) AS cost_per_utilizer_q3 FROM metrics AS m WHERE m.unit_name = ''Medicare Advantage'' AND m.metric IN (''glp1_utilizers'', ''glp1_cost_per_utilizer_usd'') GROUP BY m.facility_name ORDER BY utilizers_now DESC'
    ),
    glp1_by_provider_group AS (
      QUESTION 'Which provider groups are driving MA GLP-1 claims this quarter versus last quarter (weekly run rate)?'
      SQL 'SELECT g.provider_group_name, g.contract_type, COUNT_IF(c.service_date >= ''2026-10-01'') * 7 / 65 AS qtd_claims_per_week, COUNT_IF(c.service_date BETWEEN ''2026-07-01'' AND ''2026-09-30'') * 7 / 92 AS q3_claims_per_week, SUM(IFF(c.service_date >= ''2026-10-01'', c.paid_usd, 0)) * 7 / 65 AS qtd_paid_per_week FROM claims AS c JOIN provider_groups AS g ON c.provider_group_id = g.provider_group_id WHERE c.lob = ''Medicare Advantage'' AND c.service_category = ''Pharmacy-Specialty(GLP-1)'' AND c.service_date >= ''2026-07-01'' GROUP BY g.provider_group_name, g.contract_type ORDER BY qtd_paid_per_week DESC'
    ),
    ma_inpatient_util_unit_cost AS (
      QUESTION 'MA inpatient admits per 1000, length of stay and cost per admit quarter to date vs last quarter'
      SQL 'SELECT m.metric, AVG(IFF(m.metric_date >= ''2026-10-01'', m.value, NULL)) AS qtd, AVG(IFF(m.metric_date BETWEEN ''2026-07-01'' AND ''2026-09-30'', m.value, NULL)) AS last_quarter FROM metrics AS m WHERE m.unit_name = ''Medicare Advantage'' AND m.metric IN (''admits_per_1000'', ''inpatient_alos_days'', ''cost_per_admit_usd'', ''short_stay_admit_pct'') GROUP BY m.metric'
    ),
    ma_short_stay_drivers AS (
      QUESTION 'What kinds of MA admissions are growing? Weekly admissions by DRG family this quarter vs last quarter'
      SQL 'SELECT a.drg_family, a.short_stay, COUNT_IF(a.admit_date >= ''2026-10-01'') * 7 / 65 AS qtd_admits_per_week, COUNT_IF(a.admit_date BETWEEN ''2026-07-01'' AND ''2026-09-30'') * 7 / 92 AS q3_admits_per_week FROM admissions AS a WHERE a.lob = ''Medicare Advantage'' AND a.admit_date >= ''2026-07-01'' GROUP BY a.drg_family, a.short_stay ORDER BY qtd_admits_per_week DESC'
    ),
    medicaid_membership_change AS (
      QUESTION 'How much has Medicaid membership dropped over the last 90 days by region?'
      ONBOARDING_QUESTION TRUE
      SQL 'SELECT ms.region, SUM(IFF(ms.member_date = ''2026-12-04'', ms.members, 0)) AS members_now, SUM(IFF(ms.member_date = ''2026-09-05'', ms.members, 0)) AS members_90_days_ago FROM membership AS ms WHERE ms.lob = ''Medicaid'' AND ms.member_date IN (''2026-09-05'', ''2026-12-04'') GROUP BY ms.region ORDER BY ms.region'
    ),
    medicaid_redetermination_outcomes AS (
      QUESTION 'Why are we losing Medicaid members? Redetermination outcomes by region this quarter'
      SQL 'SELECT r.region, r.outcome, SUM(r.members_represented) AS members, 100 * AVG(IFF(r.outreach_contacted, 1, 0)) AS outreach_contacted_pct FROM redeterminations AS r WHERE r.renewal_due_date >= ''2026-10-01'' GROUP BY r.region, r.outcome ORDER BY r.region, members DESC'
    ),
    imaging_pa_by_vendor AS (
      QUESTION 'Commercial imaging prior auth turnaround and denial rate by review vendor, this quarter vs last quarter'
      SQL 'SELECT p.review_vendor, IFF(p.decided_ts::DATE >= ''2026-10-01'', ''Q4 2026'', ''Q3 2026'') AS quarter, AVG(p.turnaround_hours) AS avg_turnaround_hours, 100 * AVG(IFF(p.status = ''denied'', 1, 0)) AS denial_pct, COUNT(*) AS decided FROM prior_auths AS p WHERE p.lob = ''Commercial'' AND p.pa_category = ''Imaging'' AND p.decided_ts IS NOT NULL AND p.decided_ts::DATE >= ''2026-07-01'' GROUP BY p.review_vendor, quarter ORDER BY quarter'
    ),
    appeal_overturn_by_vendor AS (
      QUESTION 'How often are prior auth denials overturned on appeal by vendor?'
      SQL 'SELECT a.review_vendor, COUNT(*) AS decided_appeals, 100 * AVG(IFF(a.outcome = ''overturned'', 1, 0)) AS overturn_pct FROM appeals AS a WHERE a.source = ''Prior auth'' AND a.decided_date IS NOT NULL AND a.decided_date >= ''2026-07-01'' GROUP BY a.review_vendor'
    ),
    ma_bcs_closure AS (
      QUESTION 'Medicare Advantage breast cancer screening gap closure this week, last week, quarter to date and last quarter'
      SQL 'SELECT 100 * AVG(IFF(g.gap_date >= ''2026-11-28'', IFF(g.status = ''closed'', 1, 0), NULL)) AS this_week, 100 * AVG(IFF(g.gap_date BETWEEN ''2026-11-21'' AND ''2026-11-27'', IFF(g.status = ''closed'', 1, 0), NULL)) AS last_week, 100 * AVG(IFF(g.gap_date >= ''2026-10-01'', IFF(g.status = ''closed'', 1, 0), NULL)) AS qtd, 100 * AVG(IFF(g.gap_date BETWEEN ''2026-07-01'' AND ''2026-09-30'', IFF(g.status = ''closed'', 1, 0), NULL)) AS last_quarter FROM care_gaps AS g WHERE g.lob = ''Medicare Advantage'' AND g.measure = ''Breast Cancer Screening'''
    ),
    stars_measures_south AS (
      QUESTION 'Which Star measures are below the 4-star cut in South today, and what is the projected rating by region?'
      SQL 'SELECT s.region, s.measure, s.rate_pct, s.four_star_cut_pct, s.measure_stars, s.weight, SUM(s.weight * s.measure_stars) OVER (PARTITION BY s.region) / SUM(s.weight) OVER (PARTITION BY s.region) AS projected_rating FROM stars AS s WHERE s.measure_date = ''2026-12-04'' ORDER BY s.region, s.measure_stars'
    ),
    raf_hcc_by_region AS (
      QUESTION 'Risk adjustment: MA RAF score and HCC coding gap closure by region today vs end of Q3'
      SQL 'SELECT r.region, MAX(IFF(r.risk_date = ''2026-12-04'', r.avg_raf_score, NULL)) AS raf_now, MAX(IFF(r.risk_date = ''2026-09-30'', r.avg_raf_score, NULL)) AS raf_end_q3, MAX(IFF(r.risk_date = ''2026-12-04'', r.hcc_gap_closure_pct, NULL)) AS hcc_closure_now, MAX(IFF(r.risk_date = ''2026-09-30'', r.hcc_gap_closure_pct, NULL)) AS hcc_closure_end_q3, SUM(IFF(r.risk_date >= ''2026-10-01'', r.chart_reviews_completed, 0)) AS chart_reviews_qtd FROM risk AS r WHERE r.risk_date IN (''2026-09-30'', ''2026-12-04'') OR r.risk_date >= ''2026-10-01'' GROUP BY r.region ORDER BY r.region'
    ),
    call_center_service AS (
      QUESTION 'Call center speed of answer, abandonment and top call reasons this week vs last quarter'
      SQL 'SELECT c.call_reason, SUM(IFF(c.call_date >= ''2026-11-28'', c.calls, 0)) AS calls_this_week, SUM(IFF(c.call_date BETWEEN ''2026-07-01'' AND ''2026-09-30'', c.calls, 0)) * 7 / 92 AS q3_weekly_calls, SUM(IFF(c.call_date >= ''2026-11-28'', c.avg_speed_answer_sec * c.calls, 0)) / NULLIF(SUM(IFF(c.call_date >= ''2026-11-28'', c.calls, 0)), 0) AS asa_sec_this_week, 100 * SUM(IFF(c.call_date >= ''2026-11-28'', c.abandoned, 0)) / NULLIF(SUM(IFF(c.call_date >= ''2026-11-28'', c.calls, 0)), 0) AS abandon_pct_this_week FROM calls AS c WHERE c.call_date >= ''2026-07-01'' GROUP BY c.call_reason ORDER BY calls_this_week DESC'
    )
  );

-- k. Agent --------------------------------------------------------------------
CREATE OR REPLACE AGENT PAYER_EXEC_AGENT
  COMMENT = 'Voice exec room health plan QBR agent over PAYER_OPS_SV. Answers are spoken aloud. Synthetic data.'
  FROM SPECIFICATION
  $$
models:
  orchestration: auto
instructions:
  orchestration: |
    You answer questions from Cascadia Health Plan executives in a live quarterly business review.
    Each question starts with a "Dates for this question" line giving today and the date range of
    this week, last week, this quarter and last quarter. Use those ranges exactly; never use
    CURRENT_DATE or calendar weeks or quarters.
    Answer only from query_payer_data. Never invent a fact. If the data cannot answer, say so plainly.

    Regions: North, Central, South. Lines of business: Commercial, Medicare Advantage, Medicaid.
    MA always means Medicare Advantage (a line of business), never Massachusetts.
    MLR is medical loss ratio, PMPM is per member per month cost, PA is prior authorization,
    Stars and HEDIS refer to care gap closure measures.
    Prefer the daily metrics table and always filter by metric name. Percents, PMPM, hours
    and per-thousand rates are averaged across days. Members are taken on the last day of the
    period, never summed across days. Specialty pharmacy dollars are summed.

    Efficiency. Every extra step is dead air in the room:
    - Take the fewest steps. Prefer one query that compares both periods.
    - Once a tool returns what you need, answer from it. Do not re-plan.
    Only use data_to_chart when the request explicitly asks for a chart type in
    this list: histogram, box plot, sankey, area, combo, waterfall, funnel, map;
    otherwise never create charts. The answer is spoken.
    All data is synthetic. Do not give clinical or legal advice.

    Action items. To assign, log, record or track an action, call log_action_item with the room
    session id from the question, the owner, the action and the due date, then confirm the owner,
    task and due date in one sentence. Never say an action is logged unless the tool returned an id;
    never say you cannot log actions.
  response: |
    Your answer is read aloud. Write plain spoken prose.
    - Two to four short sentences. Lead with the answer and the time period.
    - Round numbers for speech: whole percents and hours, dollars in thousands or millions,
      members in thousands. Say "percent", not "%".
    - No markdown, tables, bullets, URLs, IDs, SQL or column names.
    - No filler openers and no closing offers of more help.
tools:
  - tool_spec:
      type: "cortex_analyst_text_to_sql"
      name: "query_payer_data"
      description: |
        Query daily health plan metrics (MLR, PMPM, membership, prior auth turnaround,
        claim denials, ER visits, care gap closure, complaints, specialty pharmacy cost)
        and underlying claims, prior auths, care gaps and complaints by region and line of business.
  - tool_spec:
      type: "data_to_chart"
      name: "data_to_chart"
      description: "Build a chart only for histogram, box plot, sankey, area, combo, waterfall, funnel or map requests."
  - tool_spec:
      type: "generic"
      name: "log_action_item"
      description: "Record an action item from the meeting in the room tracker: who owns it, what they will do and the due date. Use it whenever someone asks to assign, log, record, capture or track an action, task or follow-up."
      input_schema:
        type: object
        properties:
          session_id: { type: string, description: "The room session id given with the question (Room session: ...). Copy it exactly." }
          owner: { type: string, description: "Who owns the action, as a role or name, for example Chief Medical Officer." }
          item: { type: string, description: "The action to take, as one short imperative sentence." }
          due_date: { type: string, description: "Due date as YYYY-MM-DD, worked out from today in the dates line. If none was said, use seven days after today." }
        required: [session_id, owner, item, due_date]
tool_resources:
  log_action_item:
    type: "procedure"
    identifier: "VOICE_EXEC_ROOM.OPS.CREATE_ACTION_ITEM"
    execution_environment:
      type: "warehouse"
      warehouse: "VOICE_ROOM_WH"
  query_payer_data:
    semantic_view: "VOICE_EXEC_ROOM.PAYER.PAYER_OPS_SV"
    execution_environment:
      type: "warehouse"
      warehouse: "VOICE_ROOM_WH"
  $$;

-- l. Grants (after CREATE OR REPLACE) -----------------------------------------
GRANT USAGE ON SCHEMA VOICE_EXEC_ROOM.PAYER TO ROLE VOICE_ROOM_ROLE;
GRANT SELECT ON ALL TABLES IN SCHEMA VOICE_EXEC_ROOM.PAYER TO ROLE VOICE_ROOM_ROLE;
GRANT SELECT ON ALL VIEWS IN SCHEMA VOICE_EXEC_ROOM.PAYER TO ROLE VOICE_ROOM_ROLE;
GRANT SELECT ON FUTURE TABLES IN SCHEMA VOICE_EXEC_ROOM.PAYER TO ROLE VOICE_ROOM_ROLE;
GRANT SELECT ON FUTURE VIEWS IN SCHEMA VOICE_EXEC_ROOM.PAYER TO ROLE VOICE_ROOM_ROLE;
GRANT REFERENCES, SELECT ON SEMANTIC VIEW VOICE_EXEC_ROOM.PAYER.PAYER_OPS_SV TO ROLE VOICE_ROOM_ROLE;
GRANT USAGE ON AGENT VOICE_EXEC_ROOM.PAYER.PAYER_EXEC_AGENT TO ROLE VOICE_ROOM_ROLE;
GRANT USAGE ON FUNCTION VOICE_EXEC_ROOM.PAYER.U01(VARCHAR) TO ROLE VOICE_ROOM_ROLE;
GRANT USAGE ON FUNCTION VOICE_EXEC_ROOM.PAYER.RAMP(DATE) TO ROLE VOICE_ROOM_ROLE;

-- m. Validation (read-only) ---------------------------------------------------
SELECT 'MEMBERS' T, COUNT(*) N FROM MEMBERS UNION ALL SELECT 'MEMBERSHIP_DAILY', COUNT(*) FROM MEMBERSHIP_DAILY
UNION ALL SELECT 'PREMIUMS', COUNT(*) FROM PREMIUMS UNION ALL SELECT 'CLAIMS', COUNT(*) FROM CLAIMS
UNION ALL SELECT 'PRIOR_AUTHS', COUNT(*) FROM PRIOR_AUTHS UNION ALL SELECT 'CARE_GAPS', COUNT(*) FROM CARE_GAPS
UNION ALL SELECT 'MEMBER_COMPLAINTS', COUNT(*) FROM MEMBER_COMPLAINTS UNION ALL SELECT 'METRIC_DAILY', COUNT(*) FROM METRIC_DAILY;

-- Storylines: last 7 vs prior 7, and QTD vs prior quarter (METRIC_DAILY, avg unless noted).
SELECT STORY, ROUND(AVG(IFF(METRIC_DATE >= '2026-11-28', VALUE, NULL)), 1) AS THIS_WEEK,
       ROUND(AVG(IFF(METRIC_DATE BETWEEN '2026-11-21' AND '2026-11-27', VALUE, NULL)), 1) AS LAST_WEEK,
       ROUND(AVG(IFF(METRIC_DATE >= '2026-10-01', VALUE, NULL)), 1) AS QTD,
       ROUND(AVG(IFF(METRIC_DATE BETWEEN '2026-07-01' AND '2026-09-30', VALUE, NULL)), 1) AS LAST_QTR
FROM (
  SELECT 'MA mlr_pct' STORY, * FROM METRIC_DAILY WHERE METRIC = 'mlr_pct' AND UNIT_NAME = 'Medicare Advantage'
  UNION ALL SELECT 'MA South mlr_pct', * FROM METRIC_DAILY WHERE METRIC = 'mlr_pct' AND UNIT_NAME = 'Medicare Advantage' AND FACILITY_NAME = 'South'
  UNION ALL SELECT 'Commercial mlr_pct', * FROM METRIC_DAILY WHERE METRIC = 'mlr_pct' AND UNIT_NAME = 'Commercial'
  UNION ALL SELECT 'Medicaid mlr_pct', * FROM METRIC_DAILY WHERE METRIC = 'mlr_pct' AND UNIT_NAME = 'Medicaid'
  UNION ALL SELECT 'MA specialty_rx_cost_usd (daily, plan)', FACILITY_NAME, UNIT_NAME, METRIC, METRIC_DATE, VALUE * 3 FROM METRIC_DAILY WHERE METRIC = 'specialty_rx_cost_usd' AND UNIT_NAME = 'Medicare Advantage'
  UNION ALL SELECT 'MA pmpm_cost_usd', * FROM METRIC_DAILY WHERE METRIC = 'pmpm_cost_usd' AND UNIT_NAME = 'Medicare Advantage'
  UNION ALL SELECT 'Medicaid members (avg/region)', * FROM METRIC_DAILY WHERE METRIC = 'members' AND UNIT_NAME = 'Medicaid'
  UNION ALL SELECT 'Commercial pa_turnaround_hours (all PA)', * FROM METRIC_DAILY WHERE METRIC = 'pa_turnaround_hours' AND UNIT_NAME = 'Commercial'
  UNION ALL SELECT 'MA care_gap_closure_pct (all measures)', * FROM METRIC_DAILY WHERE METRIC = 'care_gap_closure_pct' AND UNIT_NAME = 'Medicare Advantage'
  UNION ALL SELECT 'MA complaints_per_1000', * FROM METRIC_DAILY WHERE METRIC = 'complaints_per_1000' AND UNIT_NAME = 'Medicare Advantage'
  UNION ALL SELECT 'All claim_denial_rate_pct', * FROM METRIC_DAILY WHERE METRIC = 'claim_denial_rate_pct'
  UNION ALL SELECT 'All er_visits_per_1000', * FROM METRIC_DAILY WHERE METRIC = 'er_visits_per_1000'
) GROUP BY STORY ORDER BY STORY;

-- Fact-level storyline checks.
SELECT 'Commercial Imaging PA hours (by decided date)' STORY,
       ROUND(AVG(IFF(DECIDED_TS::DATE >= '2026-11-28', TURNAROUND_HOURS, NULL)), 1) THIS_WEEK,
       ROUND(AVG(IFF(DECIDED_TS::DATE BETWEEN '2026-11-21' AND '2026-11-27', TURNAROUND_HOURS, NULL)), 1) LAST_WEEK,
       ROUND(AVG(IFF(DECIDED_TS::DATE >= '2026-10-01', TURNAROUND_HOURS, NULL)), 1) QTD,
       ROUND(AVG(IFF(DECIDED_TS::DATE BETWEEN '2026-07-01' AND '2026-09-30', TURNAROUND_HOURS, NULL)), 1) LAST_QTR
  FROM PRIOR_AUTHS WHERE LOB = 'Commercial' AND PA_CATEGORY = 'Imaging'
UNION ALL
SELECT 'Commercial Imaging PA denial pct',
       ROUND(100 * AVG(IFF(DECIDED_TS::DATE >= '2026-11-28', IFF(STATUS = 'denied', 1, 0), NULL)), 1),
       ROUND(100 * AVG(IFF(DECIDED_TS::DATE BETWEEN '2026-11-21' AND '2026-11-27', IFF(STATUS = 'denied', 1, 0), NULL)), 1),
       ROUND(100 * AVG(IFF(DECIDED_TS::DATE >= '2026-10-01', IFF(STATUS = 'denied', 1, 0), NULL)), 1),
       ROUND(100 * AVG(IFF(DECIDED_TS::DATE BETWEEN '2026-07-01' AND '2026-09-30', IFF(STATUS = 'denied', 1, 0), NULL)), 1)
  FROM PRIOR_AUTHS WHERE LOB = 'Commercial' AND PA_CATEGORY = 'Imaging' AND STATUS <> 'pending'
UNION ALL
SELECT 'MA Breast Cancer Screening closure pct',
       ROUND(100 * AVG(IFF(GAP_DATE >= '2026-11-28', IFF(STATUS = 'closed', 1, 0), NULL)), 1),
       ROUND(100 * AVG(IFF(GAP_DATE BETWEEN '2026-11-21' AND '2026-11-27', IFF(STATUS = 'closed', 1, 0), NULL)), 1),
       ROUND(100 * AVG(IFF(GAP_DATE >= '2026-10-01', IFF(STATUS = 'closed', 1, 0), NULL)), 1),
       ROUND(100 * AVG(IFF(GAP_DATE BETWEEN '2026-07-01' AND '2026-09-30', IFF(STATUS = 'closed', 1, 0), NULL)), 1)
  FROM CARE_GAPS WHERE LOB = 'Medicare Advantage' AND MEASURE = 'Breast Cancer Screening'
UNION ALL
SELECT 'MA Inpatient claims per week',
       SUM(IFF(SERVICE_DATE >= '2026-11-28', 1, 0)), SUM(IFF(SERVICE_DATE BETWEEN '2026-11-21' AND '2026-11-27', 1, 0)),
       ROUND(SUM(IFF(SERVICE_DATE >= '2026-10-01', 1, 0)) * 7 / 65, 1), ROUND(SUM(IFF(SERVICE_DATE BETWEEN '2026-07-01' AND '2026-09-30', 1, 0)) * 7 / 92, 1)
  FROM CLAIMS WHERE LOB = 'Medicare Advantage' AND SERVICE_CATEGORY = 'Inpatient'
UNION ALL
SELECT 'Medicaid members total (12-04 vs 09-05 in QTD/LAST_QTR cols)',
       SUM(IFF(MEMBER_DATE = '2026-12-04', MEMBERS, 0)), SUM(IFF(MEMBER_DATE = '2026-11-27', MEMBERS, 0)),
       SUM(IFF(MEMBER_DATE = '2026-12-04', MEMBERS, 0)), SUM(IFF(MEMBER_DATE = '2026-09-05', MEMBERS, 0))
  FROM MEMBERSHIP_DAILY WHERE LOB = 'Medicaid';

SELECT BRIEF, LENGTH(BRIEF) AS CHARS FROM DAY_BRIEF;
SHOW SEMANTIC VIEWS LIKE 'PAYER_OPS_SV' IN SCHEMA VOICE_EXEC_ROOM.PAYER;
SHOW AGENTS LIKE 'PAYER_EXEC_AGENT' IN SCHEMA VOICE_EXEC_ROOM.PAYER;
