-- ===========================================================================
-- Voice Exec Room: Snowflake setup (idempotent). Run as ACCOUNTADMIN.
--   snow sql -c hcls_demo -f snowflake/setup.sql
-- All data is synthetic and deterministic (HASH-based, no RANDOM).
-- Fixed demo "today" = 2026-12-04. 90 days: 2026-09-06 .. 2026-12-04.
-- This week = 2026-11-28 .. 2026-12-04, prior week = 2026-11-21 .. 2026-11-27.
-- ===========================================================================

USE ROLE ACCOUNTADMIN;

-- a. Role, warehouse, database, schema ---------------------------------------
CREATE ROLE IF NOT EXISTS VOICE_ROOM_ROLE;
GRANT ROLE VOICE_ROOM_ROLE TO ROLE SYSADMIN;
-- The deploying user gets the app role (deploy.sh runs this as that user).
SET GRANT_TO_ME = 'GRANT ROLE VOICE_ROOM_ROLE TO USER "' || CURRENT_USER() || '"';
EXECUTE IMMEDIATE $GRANT_TO_ME;

CREATE WAREHOUSE IF NOT EXISTS VOICE_ROOM_WH
  WAREHOUSE_SIZE = XSMALL AUTO_SUSPEND = 300 AUTO_RESUME = TRUE INITIALLY_SUSPENDED = TRUE;
ALTER WAREHOUSE VOICE_ROOM_WH SET WAREHOUSE_SIZE = XSMALL AUTO_SUSPEND = 300;

CREATE DATABASE IF NOT EXISTS VOICE_EXEC_ROOM;
CREATE SCHEMA IF NOT EXISTS VOICE_EXEC_ROOM.OPS;
USE WAREHOUSE VOICE_ROOM_WH;
USE SCHEMA VOICE_EXEC_ROOM.OPS;

-- Deterministic uniform [0,1) from a seed string.
CREATE OR REPLACE FUNCTION U01(SEED VARCHAR) RETURNS FLOAT
  AS 'MOD(ABS(HASH(SEED)), 10000)::FLOAT / 10000.0';

-- b. Dimensions ---------------------------------------------------------------
CREATE OR REPLACE TABLE FACILITIES (FACILITY_ID NUMBER PRIMARY KEY, FACILITY_NAME VARCHAR)
  COMMENT = 'Synthetic hospital campuses.';
INSERT INTO FACILITIES VALUES (1, 'Central'), (2, 'West'), (3, 'North');

-- UNIT_ID = FACILITY_ID*100 + k, k: 1 ED, 2 4 West, 3 Tele, 4 ICU, 5 Med-Surg, 6 OR
CREATE OR REPLACE TABLE UNITS (UNIT_ID NUMBER PRIMARY KEY, FACILITY_ID NUMBER, UNIT_NAME VARCHAR,
                               UNIT_TYPE VARCHAR, STAFFED_BEDS NUMBER, LICENSED_BEDS NUMBER)
  COMMENT = 'Synthetic care units, six per campus. Licensed beds above staffed beds are closed for staffing.';
INSERT INTO UNITS
SELECT f.FACILITY_ID*100 + u.K, f.FACILITY_ID, u.NAME, u.TYPE, u.BEDS, u.LIC
FROM FACILITIES f CROSS JOIN (VALUES
  (1,'ED','Emergency',30,34),(2,'4 West','Inpatient',32,36),(3,'Tele','Inpatient',28,30),
  (4,'ICU','Inpatient',16,18),(5,'Med-Surg','Inpatient',36,40),(6,'OR','Perioperative',10,10)) u(K,NAME,TYPE,BEDS,LIC);

-- c. Fact tables --------------------------------------------------------------
-- Hourly census, 15 bedded units (no OR) x 90 days x 24 h = 32,400 rows.
CREATE OR REPLACE TABLE BED_CENSUS_HOURLY AS
WITH g AS (SELECT ROW_NUMBER() OVER (ORDER BY SEQ4()) - 1 AS N FROM TABLE(GENERATOR(ROWCOUNT => 38880))),
x AS (
  SELECT N, DATEADD(day, FLOOR(N/432) - 89, '2026-12-04'::DATE) AS D, FLOOR(MOD(N,432)/18) AS HR,
         FLOOR(MOD(N,18)/6) + 1 AS FAC, MOD(N,18) % 6 + 1 AS K FROM g)
SELECT TIMESTAMP_NTZ_FROM_PARTS(x.D, TIME_FROM_PARTS(x.HR,0,0)) AS CENSUS_TS, x.D AS CENSUS_DATE,
       un.UNIT_ID, un.STAFFED_BEDS AS BEDS_STAFFED,
       LEAST(un.STAFFED_BEDS, ROUND(un.STAFFED_BEDS * (
         IFF(x.FAC = 2 AND x.D >= '2026-11-28' AND x.K <> 1, 0.93, 0.80) + 0.08*U01(x.N||'occ')))) AS BEDS_OCCUPIED,
       IFF(x.K = 1, ROUND(IFF(x.FAC = 2 AND x.D >= '2026-11-28', 9, 4) * (0.6 + 0.8*U01(x.N||'brd'))), 0) AS BOARDING_PATIENTS
FROM x JOIN UNITS un ON un.UNIT_ID = x.FAC*100 + x.K
WHERE x.K <> 6;

-- ED encounters: 3 campuses x 80/day x 90 days = 21,600 rows.
CREATE OR REPLACE TABLE ED_ENCOUNTERS AS
WITH g AS (SELECT ROW_NUMBER() OVER (ORDER BY SEQ4()) - 1 AS N FROM TABLE(GENERATOR(ROWCOUNT => 21600))),
x AS (
  SELECT N, DATEADD(day, FLOOR(N/240) - 89, '2026-12-04'::DATE) AS D, FLOOR(MOD(N,240)/80) + 1 AS FAC,
         U01(N||'arr') AS UA, U01(N||'adm') < 0.25 AS ADMITTED, U01(N||'dec') AS UD, U01(N||'bh') AS UB FROM g),
y AS (
  SELECT *, DATEADD(minute, FLOOR(UA*1440), D::TIMESTAMP_NTZ) AS ARRIVAL_TS,
         IFF(ADMITTED, 3 + 2*UD, 2 + 3*UD) AS TREAT_H,
         IFF(ADMITTED, IFF(FAC = 2 AND D >= '2026-11-28', 4.5 + 2*UB, 2.0 + 1.0*UB), 0) AS BOARD_H FROM x)
SELECT 'ED-' || LPAD(N, 6, '0') AS ENCOUNTER_ID, FAC AS FACILITY_ID, FAC*100 + 1 AS UNIT_ID,
       D AS ARRIVAL_DATE, ARRIVAL_TS,
       IFF(ADMITTED, 'ADMITTED', 'DISCHARGED') AS DISPOSITION,
       IFF(ADMITTED, DATEADD(minute, ROUND(TREAT_H*60), ARRIVAL_TS), NULL) AS ADMIT_DECISION_TS,
       DATEADD(minute, ROUND((TREAT_H + BOARD_H)*60), ARRIVAL_TS) AS DEPARTURE_TS,
       ROUND(BOARD_H, 2) AS BOARDING_HOURS, ROUND(TREAT_H + BOARD_H, 2) AS LOS_HOURS
FROM y;

-- Inpatient discharges: 12 inpatient units x 6/day x 90 days = 6,480 rows.
CREATE OR REPLACE TABLE DISCHARGES AS
WITH g AS (SELECT ROW_NUMBER() OVER (ORDER BY SEQ4()) - 1 AS N FROM TABLE(GENERATOR(ROWCOUNT => 6480))),
x AS (
  SELECT N, DATEADD(day, FLOOR(N/72) - 89, '2026-12-04'::DATE) AS D,
         FLOOR(FLOOR(MOD(N,72)/6)/4) + 1 AS FAC, MOD(FLOOR(MOD(N,72)/6), 4) + 2 AS K FROM g),
y AS (
  SELECT *, U01(N||'noon') < IFF(FAC = 2 AND D >= '2026-11-28', 0.12, 0.33) AS BEFORE_NOON, U01(N||'hr') AS UH FROM x)
SELECT 'DC-' || LPAD(N, 6, '0') AS DISCHARGE_ID, FAC*100 + K AS UNIT_ID, D AS DISCHARGE_DATE,
       DATEADD(minute, ROUND(IFF(BEFORE_NOON, 8.5 + 3.4*UH, 12 + 7*UH)*60), D::TIMESTAMP_NTZ) AS DISCHARGE_TS,
       DATEADD(minute, -90 - ROUND(60*U01(N||'ord')), DISCHARGE_TS) AS DISCHARGE_ORDER_TS,
       BEFORE_NOON AS DISCHARGED_BEFORE_NOON
FROM y;

-- Nurse staffing: 18 units x 90 days x 2 shifts x 2 staff types = 6,480 rows.
CREATE OR REPLACE TABLE STAFFING_SHIFTS AS
WITH g AS (SELECT ROW_NUMBER() OVER (ORDER BY SEQ4()) - 1 AS N FROM TABLE(GENERATOR(ROWCOUNT => 6480))),
x AS (
  SELECT N, DATEADD(day, FLOOR(N/72) - 89, '2026-12-04'::DATE) AS D,
         FLOOR(FLOOR(MOD(N,72)/4)/6) + 1 AS FAC, MOD(FLOOR(MOD(N,72)/4), 6) + 1 AS K,
         IFF(FLOOR(MOD(N,4)/2) = 0, 'DAY', 'NIGHT') AS SHIFT_NAME, IFF(MOD(N,2) = 0, 'EMPLOYEE', 'AGENCY') AS STAFF_TYPE,
         U01(FLOOR(N/2)||'vac') AS UV, U01(N||'ag') AS UG FROM g),
y AS (
  SELECT *, DECODE(K, 1,10, 2,8, 3,7, 4,8, 5,9, 6,6) AS REQ,
         FLOOR(DECODE(K, 1,10, 2,8, 3,7, 4,8, 5,9, 6,6) * (0.04 + 0.10*UV)) AS VAC FROM x)
SELECT 'SH-' || LPAD(N, 6, '0') AS SHIFT_ID, FAC*100 + K AS UNIT_ID, D AS SHIFT_DATE, SHIFT_NAME, STAFF_TYPE,
       REQ AS REQUIRED_NURSES,
       IFF(STAFF_TYPE = 'EMPLOYEE', REQ - VAC,
           IFF(K = 3, IFF(D >= '2026-11-28', 3 + IFF(UG < 0.5, 1, 0), 1), IFF(UG < 0.4, 1, 0))) AS NURSE_COUNT,
       12 AS SHIFT_HOURS,
       IFF(STAFF_TYPE = 'EMPLOYEE', 55, 135) AS HOURLY_RATE_USD,
       NURSE_COUNT * 12 * HOURLY_RATE_USD AS COST_USD,
       IFF(STAFF_TYPE = 'AGENCY', IFF(K = 3, 1, 0.4) * 12 * 135, NULL) AS AGENCY_BUDGET_USD
FROM y;

-- Quality events (falls, pressure injuries, medication errors), bedded units only.
CREATE OR REPLACE TABLE QUALITY_EVENTS AS
WITH g AS (SELECT ROW_NUMBER() OVER (ORDER BY SEQ4()) - 1 AS N FROM TABLE(GENERATOR(ROWCOUNT => 1620))),
x AS (
  SELECT N, DATEADD(day, FLOOR(N/18) - 89, '2026-12-04'::DATE) AS D, FLOOR(MOD(N,18)/6) + 1 AS FAC, MOD(N,18) % 6 + 1 AS K FROM g),
e AS (
  SELECT N, D, FAC, K, 'FALL' AS EVENT_TYPE,
         CASE WHEN FAC = 1 AND K = 2 AND D >= '2026-11-28' THEN DAYOFWEEKISO(D) <= 6
              WHEN FAC = 1 AND K = 2 THEN DAYOFWEEKISO(D) IN (2, 5)
              WHEN K = 2 THEN U01(N||'fall') < 0.03
              ELSE U01(N||'fall') < 0.06 END AS HIT FROM x WHERE K <> 6
  UNION ALL SELECT N, D, FAC, K, 'PRESSURE_INJURY', U01(N||'pi') < 0.03 FROM x WHERE K <> 6
  UNION ALL SELECT N, D, FAC, K, 'MEDICATION_ERROR', U01(N||'me') < 0.04 FROM x WHERE K <> 6)
SELECT 'QE-' || LPAD(N, 5, '0') || '-' || LEFT(EVENT_TYPE, 2) AS EVENT_ID, FAC*100 + K AS UNIT_ID, D AS EVENT_DATE, EVENT_TYPE,
       IFF(U01(N||EVENT_TYPE||'sev') < 0.8, 'NO_HARM', 'MINOR_HARM') AS SEVERITY
FROM e WHERE HIT;

-- OR cases: 3 campuses x 8 rooms x 3 cases/day, weekdays only.
CREATE OR REPLACE TABLE OR_CASES AS
WITH g AS (SELECT ROW_NUMBER() OVER (ORDER BY SEQ4()) - 1 AS N FROM TABLE(GENERATOR(ROWCOUNT => 6480))),
x AS (
  SELECT N, DATEADD(day, FLOOR(N/72) - 89, '2026-12-04'::DATE) AS D, FLOOR(MOD(N,72)/24) + 1 AS FAC,
         FLOOR(MOD(N,24)/3) + 1 AS ROOM, MOD(N,3) + 1 AS CASE_SEQ, U01(N||'late') AS UL, U01(N||'dly') AS UD FROM g),
y AS (
  SELECT *, DATEADD(minute, 450 + 180*(CASE_SEQ - 1), D::TIMESTAMP_NTZ) AS SCHED,
         IFF(CASE_SEQ = 1,
             IFF(UL < IFF(D >= '2026-11-28', IFF(FAC = 3, 0.55, 0.40), 0.14), 10 + ROUND(40*UD), ROUND(-5 + 9*UD)),
             ROUND(25*UD)) AS DELAY_MIN FROM x WHERE DAYOFWEEKISO(D) <= 5)
SELECT 'OR-' || LPAD(N, 6, '0') AS CASE_ID, FAC AS FACILITY_ID, FAC*100 + 6 AS UNIT_ID, D AS CASE_DATE,
       'OR ' || ROOM AS OR_ROOM, CASE_SEQ, CASE_SEQ = 1 AS IS_FIRST_CASE,
       SCHED AS SCHEDULED_START_TS, DATEADD(minute, DELAY_MIN, SCHED) AS ACTUAL_START_TS,
       DELAY_MIN AS START_DELAY_MIN, DELAY_MIN <= 5 AS ON_TIME
FROM y;

-- c2. Driver tables (the "why" behind each storyline) -------------------------
-- ED front end: triage acuity and door-to-provider per visit. West slows this week (boarded patients hold ED beds).
CREATE OR REPLACE TABLE ED_TRIAGE AS
WITH x AS (
  SELECT ENCOUNTER_ID, FACILITY_ID, ARRIVAL_DATE, U01(ENCOUNTER_ID||'esi') AS UE,
         FACILITY_ID = 2 AND ARRIVAL_DATE >= '2026-11-28' AS HOT FROM ED_ENCOUNTERS)
SELECT ENCOUNTER_ID, FACILITY_ID, ARRIVAL_DATE,
       CASE WHEN UE < 0.01 THEN 1 WHEN UE < 0.15 THEN 2 WHEN UE < 0.60 THEN 3 WHEN UE < 0.90 THEN 4 ELSE 5 END AS ESI_LEVEL,
       IFF(U01(ENCOUNTER_ID||'amb') < 0.22, 'Ambulance', 'Walk-in') AS ARRIVAL_MODE,
       ROUND(IFF(HOT, 38 + 30*U01(ENCOUNTER_ID||'d2p'), 16 + 20*U01(ENCOUNTER_ID||'d2p')) * IFF(UE < 0.15, 0.4, 1)) AS DOOR_TO_PROVIDER_MIN
FROM x;

-- ED arrivals incl. patients who left without being seen (LWBS are not in ED_ENCOUNTERS).
CREATE OR REPLACE TABLE ED_DAILY_FLOW AS
WITH x AS (SELECT FACILITY_ID, ARRIVAL_DATE AS FLOW_DATE, COUNT(*) AS TREATED FROM ED_ENCOUNTERS GROUP BY 1, 2)
SELECT FACILITY_ID, FLOW_DATE, TREATED,
       ROUND(TREATED * IFF(FACILITY_ID = 2 AND FLOW_DATE >= '2026-11-28', 0.066, 0.019) * (0.6 + 0.8*U01(FACILITY_ID||FLOW_DATE||'lwbs'))) AS LWBS_PATIENTS,
       TREATED + LWBS_PATIENTS AS ARRIVALS,
       IFF(FACILITY_ID = 2 AND FLOW_DATE >= '2026-11-28', ROUND(2 + 4*U01(FACILITY_ID||FLOW_DATE||'div'), 1), IFF(U01(FACILITY_ID||FLOW_DATE||'div') < 0.1, 1, 0)) AS DIVERSION_HOURS
FROM x;

-- Discharge detail: delay reason, LOS vs GMLOS, payer, destination, 30-day readmission.
-- West this week: late discharges shift to SNF placement (MA auth waits) and late physician orders.
CREATE OR REPLACE TABLE DISCHARGE_DETAILS AS
WITH x AS (
  SELECT d.DISCHARGE_ID, d.UNIT_ID, d.DISCHARGE_DATE, d.DISCHARGE_TS, d.DISCHARGE_ORDER_TS, d.DISCHARGED_BEFORE_NOON,
         FLOOR(d.UNIT_ID/100) AS FAC, MOD(d.UNIT_ID, 100) AS K,
         FLOOR(d.UNIT_ID/100) = 2 AND d.DISCHARGE_DATE >= '2026-11-28' AS HOT, U01(d.DISCHARGE_ID||'rsn') AS UR
  FROM DISCHARGES d),
r AS (
  SELECT *, IFF(DISCHARGED_BEFORE_NOON, NULL, CASE
           WHEN HOT THEN CASE WHEN UR < .30 THEN 'Awaiting SNF / post-acute placement' WHEN UR < .55 THEN 'Late physician discharge order'
                              WHEN UR < .70 THEN 'Pending specialty consult' WHEN UR < .82 THEN 'Transport not available'
                              WHEN UR < .92 THEN 'Meds-to-beds not ready' ELSE 'Patient or family request' END
           ELSE CASE WHEN UR < .10 THEN 'Awaiting SNF / post-acute placement' WHEN UR < .40 THEN 'Late physician discharge order'
                     WHEN UR < .55 THEN 'Pending specialty consult' WHEN UR < .70 THEN 'Transport not available'
                     WHEN UR < .85 THEN 'Meds-to-beds not ready' ELSE 'Patient or family request' END END) AS DELAY_REASON,
         DECODE(K, 2, 4.2, 3, 3.6, 4, 5.8, 5, 4.0) AS GMLOS_DAYS, U01(DISCHARGE_ID||'pay') AS UP, U01(DISCHARGE_ID||'dst') AS UDS
  FROM x),
s AS (
  SELECT *, ROUND(GMLOS_DAYS*(0.88 + 0.30*U01(DISCHARGE_ID||'los'))
               + CASE DELAY_REASON WHEN 'Awaiting SNF / post-acute placement' THEN 1.5 + 1.5*U01(DISCHARGE_ID||'snf')
                                   WHEN 'Pending specialty consult' THEN 0.6 ELSE 0 END, 1) AS LOS_DAYS,
         IFF(DELAY_REASON = 'Awaiting SNF / post-acute placement',
             CASE WHEN UP < .55 THEN 'Medicare Advantage' WHEN UP < .80 THEN 'Medicare' WHEN UP < .95 THEN 'Medicaid' ELSE 'Commercial' END,
             CASE WHEN UP < .25 THEN 'Medicare Advantage' WHEN UP < .45 THEN 'Medicare' WHEN UP < .65 THEN 'Medicaid' WHEN UP < .95 THEN 'Commercial' ELSE 'Self-pay' END) AS PAYER,
         IFF(DELAY_REASON = 'Awaiting SNF / post-acute placement', 'SNF',
             CASE WHEN UDS < .62 THEN 'Home' WHEN UDS < .82 THEN 'Home health' WHEN UDS < .92 THEN 'SNF' WHEN UDS < .97 THEN 'Rehab' ELSE 'Other' END) AS DISCHARGE_DESTINATION
  FROM r)
SELECT DISCHARGE_ID, UNIT_ID, DISCHARGE_DATE, DISCHARGED_BEFORE_NOON, DELAY_REASON,
       IFF(DISCHARGED_BEFORE_NOON, 0, ROUND(DATEDIFF(minute, DATEADD(hour, 12, DISCHARGE_DATE::TIMESTAMP_NTZ), DISCHARGE_TS) / 60, 1)) AS HOURS_AFTER_NOON,
       HOUR(DISCHARGE_ORDER_TS) AS ORDER_HOUR, LOS_DAYS, GMLOS_DAYS, ROUND(LOS_DAYS - GMLOS_DAYS, 1) AS LOS_VARIANCE_DAYS,
       GREATEST(0, ROUND(LOS_DAYS - GMLOS_DAYS, 1)) AS EXCESS_DAYS, PAYER, DISCHARGE_DESTINATION,
       U01(DISCHARGE_ID||'rdm') < DECODE(K, 3, 0.15, 4, 0.12, 0.13) + IFF(DISCHARGE_DESTINATION = 'SNF', 0.04, 0) AS READMIT_30D
FROM s;

-- Patient experience (HCAHPS-style), ~40 percent of discharges respond.
CREATE OR REPLACE TABLE PATIENT_SURVEYS AS
SELECT 'PS-' || SUBSTR(d.DISCHARGE_ID, 4) AS SURVEY_ID, d.DISCHARGE_ID, d.UNIT_ID, d.DISCHARGE_DATE AS SURVEY_DATE,
       U01(d.DISCHARGE_ID||'ov') < 0.74 - IFF(d.DELAY_REASON IS NULL, 0, 0.06) - IFF(FLOOR(d.UNIT_ID/100) = 2 AND d.DISCHARGE_DATE >= '2026-11-28', 0.10, 0) AS OVERALL_TOP_BOX,
       U01(d.DISCHARGE_ID||'di') < 0.86 - IFF(d.DELAY_REASON IS NULL, 0, 0.10) - IFF(FLOOR(d.UNIT_ID/100) = 2 AND d.DISCHARGE_DATE >= '2026-11-28', 0.08, 0) AS DISCHARGE_INFO_TOP_BOX,
       U01(d.DISCHARGE_ID||'rs') < 0.66 - IFF(d.UNIT_ID = 102 AND d.DISCHARGE_DATE >= '2026-11-28', 0.20, 0) AS RESPONSIVENESS_TOP_BOX,
       U01(d.DISCHARGE_ID||'nc') < 0.80 AS NURSE_COMM_TOP_BOX,
       U01(d.DISCHARGE_ID||'qt') < 0.62 AS QUIET_TOP_BOX
FROM DISCHARGE_DETAILS d WHERE U01(d.DISCHARGE_ID||'svy') < 0.40;

-- Nursing hours by type. Regular and agency reconcile to STAFFING_SHIFTS. This week the float pool is
-- redeployed to West inpatient units: Tele loses its float nurse (backfilled by agency and overtime) and
-- Central 4 West loses its night sitter.
CREATE OR REPLACE TABLE NURSE_LABOR_HOURS AS
WITH b AS (
  SELECT UNIT_ID, SHIFT_DATE, SHIFT_NAME, FLOOR(UNIT_ID/100) AS FAC, MOD(UNIT_ID,100) AS K, SHIFT_DATE >= '2026-11-28' AS CW,
         U01(UNIT_ID||SHIFT_DATE||SHIFT_NAME||'ot') AS UO, U01(UNIT_ID||SHIFT_DATE||SHIFT_NAME||'fl') AS UF,
         SUM(IFF(STAFF_TYPE = 'EMPLOYEE', NURSE_COUNT, 0)) * 12 AS REG_H, SUM(IFF(STAFF_TYPE = 'AGENCY', NURSE_COUNT, 0)) * 12 AS AG_H
  FROM STAFFING_SHIFTS GROUP BY 1, 2, 3)
SELECT UNIT_ID, SHIFT_DATE AS WORK_DATE, SHIFT_NAME, HOUR_TYPE, HOURS, RATE AS HOURLY_RATE_USD, HOURS * RATE AS COST_USD FROM (
  SELECT UNIT_ID, SHIFT_DATE, SHIFT_NAME, 'STAFF_REGULAR' AS HOUR_TYPE, REG_H AS HOURS, 55 AS RATE FROM b
  UNION ALL SELECT UNIT_ID, SHIFT_DATE, SHIFT_NAME, 'AGENCY', AG_H, 135 FROM b
  UNION ALL SELECT UNIT_ID, SHIFT_DATE, SHIFT_NAME, 'OVERTIME', ROUND(12 * IFF(K = 3 AND CW, 1.4 + 0.8*UO, 0.15 + 0.5*UO)), 82.5 FROM b
  UNION ALL SELECT UNIT_ID, SHIFT_DATE, SHIFT_NAME, 'FLOAT_POOL',
         CASE WHEN K = 3 THEN IFF(CW, 0, 12) WHEN FAC = 2 AND K IN (2, 4, 5) AND CW THEN 24 WHEN K = 6 THEN 0 ELSE IFF(UF < 0.25, 12, 0) END, 62 FROM b
  UNION ALL SELECT UNIT_ID, SHIFT_DATE, SHIFT_NAME, 'SITTER', IFF(UNIT_ID = 102 AND CW AND SHIFT_NAME = 'NIGHT', 0, 12), 22 FROM b WHERE K = 2);

-- Fall post-event detail. Central 4 West this week: night, toileting, bed alarm off, sitter ordered but absent.
CREATE OR REPLACE TABLE FALL_DETAILS AS
WITH x AS (SELECT EVENT_ID, UNIT_ID, EVENT_DATE, SEVERITY, UNIT_ID = 102 AND EVENT_DATE >= '2026-11-28' AS HOT
           FROM QUALITY_EVENTS WHERE EVENT_TYPE = 'FALL')
SELECT EVENT_ID, UNIT_ID, EVENT_DATE, SEVERITY,
       IFF(U01(EVENT_ID||'fs') < IFF(HOT, 0.78, 0.50), 'NIGHT', 'DAY') AS SHIFT_NAME,
       U01(EVENT_ID||'tl') < IFF(HOT, 0.65, 0.40) AS TOILETING_RELATED,
       U01(EVENT_ID||'ba') >= IFF(HOT, 0.70, 0.25) AS BED_ALARM_ON,
       U01(EVENT_ID||'hr') < 0.70 AS HIGH_FALL_RISK,
       U01(EVENT_ID||'so') < IFF(HOT, 0.55, 0.25) AS SITTER_ORDERED,
       SITTER_ORDERED AND U01(EVENT_ID||'sp') >= IFF(HOT, 0.85, 0.20) AS SITTER_PRESENT
FROM x;

-- OR case detail: service line, case minutes, turnover, same-day cancellations, first-case delay reason.
-- This week sterile processing (instrument trays) and pre-op readiness drive late starts, worst at North.
CREATE OR REPLACE TABLE OR_CASE_DETAILS AS
WITH x AS (
  SELECT o.*, o.CASE_DATE >= '2026-11-28' AS HOT, o.CASE_DATE >= '2026-11-28' AND o.FACILITY_ID = 3 AS NH,
         U01(o.CASE_ID||'rsn') AS UR, U01(o.CASE_ID||'cx') AS UC FROM OR_CASES o),
y AS (
  SELECT *, CASE_SEQ > 1 AND UC < IFF(NH, 0.10, IFF(HOT, 0.06, 0.03)) AS CANCELLED FROM x)
SELECT CASE_ID, FACILITY_ID, CASE_DATE, OR_ROOM, CASE_SEQ, IS_FIRST_CASE, START_DELAY_MIN, ON_TIME,
       DECODE(FLOOR(6*U01(CASE_ID||'svc')), 0,'Orthopedics', 1,'General Surgery', 2,'GI / Endoscopy', 3,'Urology', 4,'Cardiac', 'Neurosurgery') AS SERVICE_LINE,
       CANCELLED AS SAME_DAY_CANCELLED,
       IFF(CANCELLED, IFF(UC < 0.02, 'Patient not ready (H and P or consent)', IFF(HOT, 'Instruments / sterile processing', 'Patient no-show')), NULL) AS CANCEL_REASON,
       IFF(CANCELLED, 0, ROUND(115 + 50*U01(CASE_ID||'min'))) AS CASE_MIN,
       IFF(CASE_SEQ = 3, NULL, ROUND(IFF(NH, 40 + 20*U01(CASE_ID||'to'), IFF(HOT, 32 + 16*U01(CASE_ID||'to'), 28 + 14*U01(CASE_ID||'to'))))) AS TURNOVER_MIN,
       IFF(IS_FIRST_CASE AND NOT ON_TIME, CASE
         WHEN NH THEN CASE WHEN UR < .45 THEN 'Instruments / sterile processing' WHEN UR < .75 THEN 'Patient not ready (H and P or consent)' WHEN UR < .87 THEN 'Surgeon late' WHEN UR < .95 THEN 'Anesthesia not ready' ELSE 'Room not ready' END
         WHEN HOT THEN CASE WHEN UR < .35 THEN 'Instruments / sterile processing' WHEN UR < .65 THEN 'Patient not ready (H and P or consent)' WHEN UR < .80 THEN 'Surgeon late' WHEN UR < .90 THEN 'Anesthesia not ready' ELSE 'Room not ready' END
         ELSE CASE WHEN UR < .10 THEN 'Instruments / sterile processing' WHEN UR < .35 THEN 'Patient not ready (H and P or consent)' WHEN UR < .70 THEN 'Surgeon late' WHEN UR < .85 THEN 'Anesthesia not ready' ELSE 'Room not ready' END END, NULL) AS DELAY_REASON
FROM y;

-- d. Precomputed daily metrics ------------------------------------------------
CREATE OR REPLACE TABLE METRIC_DAILY (
  FACILITY_NAME VARCHAR, UNIT_NAME VARCHAR, METRIC VARCHAR, METRIC_DATE DATE, VALUE FLOAT)
  COMMENT = 'One value per campus, unit (null = whole campus), metric and day. Synthetic.';
INSERT INTO METRIC_DAILY
SELECT f.FACILITY_NAME, 'ED', 'ed_boarding_hours', e.ARRIVAL_DATE, ROUND(SUM(e.BOARDING_HOURS), 1)
  FROM ED_ENCOUNTERS e JOIN FACILITIES f USING (FACILITY_ID) GROUP BY 1, 2, 3, 4
UNION ALL
SELECT f.FACILITY_NAME, 'ED', 'ed_los_hours', e.ARRIVAL_DATE, ROUND(AVG(e.LOS_HOURS), 2)
  FROM ED_ENCOUNTERS e JOIN FACILITIES f USING (FACILITY_ID) GROUP BY 1, 2, 3, 4
UNION ALL
SELECT f.FACILITY_NAME, NULL, 'discharges_before_noon_pct', d.DISCHARGE_DATE, ROUND(100*AVG(IFF(d.DISCHARGED_BEFORE_NOON, 1, 0)), 1)
  FROM DISCHARGES d JOIN UNITS u USING (UNIT_ID) JOIN FACILITIES f ON f.FACILITY_ID = u.FACILITY_ID GROUP BY 1, 2, 3, 4
UNION ALL
SELECT f.FACILITY_NAME, u.UNIT_NAME, 'discharges_before_noon_pct', d.DISCHARGE_DATE, ROUND(100*AVG(IFF(d.DISCHARGED_BEFORE_NOON, 1, 0)), 1)
  FROM DISCHARGES d JOIN UNITS u USING (UNIT_ID) JOIN FACILITIES f ON f.FACILITY_ID = u.FACILITY_ID GROUP BY 1, 2, 3, 4
UNION ALL
SELECT f.FACILITY_NAME, u.UNIT_NAME, 'occupancy_pct', c.CENSUS_DATE, ROUND(100*SUM(c.BEDS_OCCUPIED)/SUM(c.BEDS_STAFFED), 1)
  FROM BED_CENSUS_HOURLY c JOIN UNITS u USING (UNIT_ID) JOIN FACILITIES f ON f.FACILITY_ID = u.FACILITY_ID GROUP BY 1, 2, 3, 4
UNION ALL
SELECT f.FACILITY_NAME, u.UNIT_NAME, 'agency_spend_usd', s.SHIFT_DATE, SUM(s.COST_USD)
  FROM STAFFING_SHIFTS s JOIN UNITS u USING (UNIT_ID) JOIN FACILITIES f ON f.FACILITY_ID = u.FACILITY_ID
  WHERE s.STAFF_TYPE = 'AGENCY' GROUP BY 1, 2, 3, 4
UNION ALL
SELECT f.FACILITY_NAME, u.UNIT_NAME, 'rn_vacancy_pct', s.SHIFT_DATE, ROUND(100*(SUM(s.REQUIRED_NURSES) - SUM(s.NURSE_COUNT))/SUM(s.REQUIRED_NURSES), 1)
  FROM STAFFING_SHIFTS s JOIN UNITS u USING (UNIT_ID) JOIN FACILITIES f ON f.FACILITY_ID = u.FACILITY_ID
  WHERE s.STAFF_TYPE = 'EMPLOYEE' GROUP BY 1, 2, 3, 4
UNION ALL
-- falls: one row per bedded unit per day, zero-filled
SELECT f.FACILITY_NAME, u.UNIT_NAME, 'falls', dd.D, COUNT(q.EVENT_ID)
  FROM UNITS u JOIN FACILITIES f ON f.FACILITY_ID = u.FACILITY_ID
  CROSS JOIN (SELECT DISTINCT CENSUS_DATE AS D FROM BED_CENSUS_HOURLY) dd
  LEFT JOIN QUALITY_EVENTS q ON q.UNIT_ID = u.UNIT_ID AND q.EVENT_DATE = dd.D AND q.EVENT_TYPE = 'FALL'
  WHERE u.UNIT_NAME <> 'OR' GROUP BY 1, 2, 3, 4
UNION ALL
SELECT f.FACILITY_NAME, 'OR', 'or_first_case_on_time_pct', o.CASE_DATE, ROUND(100*AVG(IFF(o.ON_TIME, 1, 0)), 1)
  FROM OR_CASES o JOIN FACILITIES f USING (FACILITY_ID) WHERE o.IS_FIRST_CASE GROUP BY 1, 2, 3, 4;

-- Driver metrics (unit-level only, so additive keys can be summed to a campus).
INSERT INTO METRIC_DAILY
SELECT f.FACILITY_NAME, 'ED', 'ed_arrivals', l.FLOW_DATE, l.ARRIVALS FROM ED_DAILY_FLOW l JOIN FACILITIES f USING (FACILITY_ID)
UNION ALL SELECT f.FACILITY_NAME, 'ED', 'lwbs_pct', l.FLOW_DATE, ROUND(100*l.LWBS_PATIENTS/l.ARRIVALS, 1) FROM ED_DAILY_FLOW l JOIN FACILITIES f USING (FACILITY_ID)
UNION ALL SELECT f.FACILITY_NAME, 'ED', 'door_to_provider_min', t.ARRIVAL_DATE, ROUND(AVG(t.DOOR_TO_PROVIDER_MIN), 1)
  FROM ED_TRIAGE t JOIN FACILITIES f USING (FACILITY_ID) GROUP BY 1, 2, 3, 4
UNION ALL
SELECT f.FACILITY_NAME, u.UNIT_NAME, m.METRIC, d.DISCHARGE_DATE,
       CASE m.METRIC WHEN 'discharges' THEN COUNT(*) WHEN 'late_discharges' THEN SUM(IFF(d.DISCHARGED_BEFORE_NOON, 0, 1))
                     WHEN 'alos_days' THEN ROUND(AVG(d.LOS_DAYS), 2) WHEN 'gmlos_variance_days' THEN ROUND(AVG(d.LOS_VARIANCE_DAYS), 2)
                     WHEN 'excess_days' THEN ROUND(SUM(d.EXCESS_DAYS), 1) ELSE ROUND(100*AVG(IFF(d.READMIT_30D, 1, 0)), 1) END
  FROM DISCHARGE_DETAILS d JOIN UNITS u USING (UNIT_ID) JOIN FACILITIES f ON f.FACILITY_ID = u.FACILITY_ID
  CROSS JOIN (SELECT COLUMN1 AS METRIC FROM VALUES ('discharges'), ('late_discharges'), ('alos_days'), ('gmlos_variance_days'), ('excess_days'), ('readmit_30d_pct')) m
  GROUP BY 1, 2, 3, 4
UNION ALL
SELECT f.FACILITY_NAME, u.UNIT_NAME, m.METRIC, p.SURVEY_DATE,
       ROUND(100*AVG(IFF(CASE m.METRIC WHEN 'hcahps_top_box_pct' THEN p.OVERALL_TOP_BOX WHEN 'hcahps_discharge_info_pct' THEN p.DISCHARGE_INFO_TOP_BOX
                              ELSE p.RESPONSIVENESS_TOP_BOX END, 1, 0)), 1)
  FROM PATIENT_SURVEYS p JOIN UNITS u USING (UNIT_ID) JOIN FACILITIES f ON f.FACILITY_ID = u.FACILITY_ID
  CROSS JOIN (SELECT COLUMN1 AS METRIC FROM VALUES ('hcahps_top_box_pct'), ('hcahps_discharge_info_pct'), ('hcahps_responsiveness_pct')) m
  GROUP BY 1, 2, 3, 4
UNION ALL
SELECT f.FACILITY_NAME, u.UNIT_NAME, LOWER(h.HOUR_TYPE) || '_hours', h.WORK_DATE, SUM(h.HOURS)
  FROM NURSE_LABOR_HOURS h JOIN UNITS u USING (UNIT_ID) JOIN FACILITIES f ON f.FACILITY_ID = u.FACILITY_ID
  WHERE h.HOUR_TYPE IN ('AGENCY', 'OVERTIME', 'FLOAT_POOL', 'SITTER') AND (h.HOUR_TYPE <> 'FLOAT_POOL' OR u.UNIT_NAME <> 'OR') GROUP BY 1, 2, 3, 4
UNION ALL
SELECT f.FACILITY_NAME, u.UNIT_NAME, 'nursing_hours_per_patient_day', h.WORK_DATE, ROUND(SUM(h.HOURS) / MAX(c.ADC), 2)
  FROM NURSE_LABOR_HOURS h JOIN UNITS u USING (UNIT_ID) JOIN FACILITIES f ON f.FACILITY_ID = u.FACILITY_ID
  JOIN (SELECT UNIT_ID, CENSUS_DATE, AVG(BEDS_OCCUPIED) AS ADC FROM BED_CENSUS_HOURLY GROUP BY 1, 2) c ON c.UNIT_ID = h.UNIT_ID AND c.CENSUS_DATE = h.WORK_DATE
  WHERE h.HOUR_TYPE <> 'SITTER' AND u.UNIT_TYPE = 'Inpatient' GROUP BY 1, 2, 3, 4
UNION ALL
SELECT f.FACILITY_NAME, 'OR', 'or_utilization_pct', o.CASE_DATE, ROUND(100*SUM(o.CASE_MIN)/(COUNT(DISTINCT o.OR_ROOM)*540), 1)
  FROM OR_CASE_DETAILS o JOIN FACILITIES f USING (FACILITY_ID) GROUP BY 1, 2, 3, 4
UNION ALL
SELECT f.FACILITY_NAME, 'OR', 'turnover_min', o.CASE_DATE, ROUND(AVG(o.TURNOVER_MIN), 1)
  FROM OR_CASE_DETAILS o JOIN FACILITIES f USING (FACILITY_ID) GROUP BY 1, 2, 3, 4
UNION ALL
SELECT f.FACILITY_NAME, 'OR', 'or_same_day_cancellations', o.CASE_DATE, SUM(IFF(o.SAME_DAY_CANCELLED, 1, 0))
  FROM OR_CASE_DETAILS o JOIN FACILITIES f USING (FACILITY_ID) GROUP BY 1, 2, 3, 4
UNION ALL
SELECT f.FACILITY_NAME, u.UNIT_NAME, IFF(e.T = 'PRESSURE_INJURY', 'pressure_injuries', 'medication_errors'), dd.D, COUNT(q.EVENT_ID)
  FROM UNITS u JOIN FACILITIES f ON f.FACILITY_ID = u.FACILITY_ID
  CROSS JOIN (SELECT DISTINCT CENSUS_DATE AS D FROM BED_CENSUS_HOURLY) dd
  CROSS JOIN (SELECT COLUMN1 AS T FROM VALUES ('PRESSURE_INJURY'), ('MEDICATION_ERROR')) e
  LEFT JOIN QUALITY_EVENTS q ON q.UNIT_ID = u.UNIT_ID AND q.EVENT_DATE = dd.D AND q.EVENT_TYPE = e.T
  WHERE u.UNIT_NAME <> 'OR' GROUP BY 1, 2, 3, 4;

-- d2. Metric catalog (one row per METRIC_DAILY key; the app reads label, unit, kind, synonyms) ---------
CREATE OR REPLACE TABLE METRIC_CATALOG (
  METRIC VARCHAR, LABEL VARCHAR, UNIT VARCHAR, KIND VARCHAR, DESCRIPTION VARCHAR, SYNONYMS ARRAY, DEFAULT_GRAIN VARCHAR)
  COMMENT = 'Definitions for every METRIC_DAILY key. KIND additive = sum over days; rate = average over days; level = take last day.';
INSERT INTO METRIC_CATALOG
SELECT COLUMN1, COLUMN2, COLUMN3, COLUMN4, COLUMN5, SPLIT(COLUMN6, '|'), COLUMN7 FROM VALUES
 ('ed_boarding_hours','ED boarding hours','hours','additive','Total hours admitted patients waited in the ED after the admit decision (campus ED, daily).','boarding|boarders|admit holds','campus'),
 ('ed_los_hours','ED length of stay','hours','rate','Average ED visit length of stay in hours.','ed los|ed length of stay|ed throughput','campus'),
 ('ed_arrivals','ED arrivals','count','additive','ED arrivals including patients who left without being seen.','ed volume|ed visits|arrivals','campus'),
 ('lwbs_pct','ED left without being seen','pct','rate','Percent of ED arrivals who left before seeing a provider.','lwbs|left without being seen|walkouts','campus'),
 ('door_to_provider_min','ED door to provider','minutes','rate','Average minutes from ED arrival to first provider contact.','door to doc|door to provider|time to provider','campus'),
 ('discharges_before_noon_pct','Discharges before noon','pct','rate','Percent of inpatient discharges before 12:00. Empty unit is the campus-wide value.','dbn|discharge before noon|early discharges','campus'),
 ('discharges','Inpatient discharges','count','additive','Inpatient discharges per unit and day.','discharge volume','unit'),
 ('late_discharges','Late discharges (after noon)','count','additive','Discharges after 12:00; delay reasons are in DISCHARGE_DETAILS.','afternoon discharges|delayed discharges','unit'),
 ('alos_days','Average length of stay','days','rate','Average inpatient length of stay in days.','alos|length of stay|los','unit'),
 ('gmlos_variance_days','LOS vs expected (GMLOS)','days','rate','Average actual minus geometric mean expected length of stay, in days.','gmlos|los variance|excess los|expected los','unit'),
 ('excess_days','Excess days above GMLOS','days','additive','Patient days above expected stay (about 2,750 dollars of variable cost each).','avoidable days|excess days|extra days','unit'),
 ('readmit_30d_pct','30-day readmission rate','pct','rate','Percent of discharges readmitted within 30 days.','readmissions|readmits|30 day readmission','unit'),
 ('occupancy_pct','Bed occupancy','pct','rate','Occupied over staffed beds from hourly census.','occupancy|census|bed utilization','unit'),
 ('agency_spend_usd','Agency nursing spend','usd','additive','Daily dollars paid for agency (contract) nurses.','agency spend|contract labor|travelers','unit'),
 ('agency_hours','Agency nursing hours','hours','additive','Agency nurse hours worked.','agency hours|contract hours','unit'),
 ('overtime_hours','Nursing overtime hours','hours','additive','Employee nurse overtime hours.','overtime|ot hours|incremental hours','unit'),
 ('float_pool_hours','Float pool hours','hours','additive','Float pool nurse hours deployed to the unit.','float pool|float nurses|resource pool','unit'),
 ('sitter_hours','Sitter hours','hours','additive','Patient safety sitter hours (4 West units).','sitters|patient safety attendant|1 to 1 observation','unit'),
 ('nursing_hours_per_patient_day','Nursing hours per patient day','hours','rate','Nursing hours (regular, overtime, agency, float) divided by average daily census.','nhppd|hours per patient day|hppd','unit'),
 ('rn_vacancy_pct','RN vacancy','pct','rate','Percent of required employee nurse positions unfilled.','vacancy|nurse vacancy|open positions','unit'),
 ('falls','Patient falls','count','additive','Patient falls per bedded unit and day; detail in FALL_DETAILS.','falls|fall events','unit'),
 ('pressure_injuries','Hospital-acquired pressure injuries','count','additive','Pressure injury events per bedded unit and day.','hapi|pressure ulcers|bed sores','unit'),
 ('medication_errors','Medication errors','count','additive','Medication error events per bedded unit and day.','med errors|medication events','unit'),
 ('hcahps_top_box_pct','HCAHPS overall satisfaction top box','pct','rate','Percent of surveyed patients rating the hospital 9 or 10.','hcahps|patient experience|patient satisfaction|top box','unit'),
 ('hcahps_discharge_info_pct','HCAHPS discharge information satisfaction','pct','rate','Percent top box on discharge information.','discharge information|discharge education','unit'),
 ('hcahps_responsiveness_pct','HCAHPS staff responsiveness satisfaction','pct','rate','Percent top box on responsiveness of hospital staff (call bell help).','responsiveness|call light','unit'),
 ('or_first_case_on_time_pct','OR first-case on-time starts','pct','rate','Percent of first cases of the day starting within 5 minutes of schedule.','fcots|first case on time|on time starts','campus'),
 ('or_utilization_pct','OR block utilization','pct','rate','Case minutes over available room minutes (8 rooms x 540).','or utilization|block utilization|prime time utilization','campus'),
 ('turnover_min','OR room turnover','minutes','rate','Average minutes between cases in a room.','turnover|room turnover|turnaround time','campus'),
 ('or_same_day_cancellations','OR same-day cancellations','count','additive','Cases cancelled on the day of surgery.','cancellations|same day cancels','campus');
-- Direction: TRUE when a rise is good news (the app colours deltas and says "wrong way" from this). Safe to rerun alone.
ALTER TABLE METRIC_CATALOG ADD COLUMN IF NOT EXISTS HIGHER_IS_BETTER BOOLEAN COMMENT 'TRUE when an increase is favourable; FALSE when an increase is unfavourable.';
UPDATE METRIC_CATALOG SET HIGHER_IS_BETTER = METRIC IN ('discharges','nursing_hours_per_patient_day','discharges_before_noon_pct','hcahps_top_box_pct','hcahps_discharge_info_pct','hcahps_responsiveness_pct','or_first_case_on_time_pct','or_utilization_pct');
SELECT 'catalog gaps' AS CHECK_NAME, COUNT(*) AS N FROM (SELECT DISTINCT METRIC FROM METRIC_DAILY) m LEFT JOIN METRIC_CATALOG c USING (METRIC) WHERE c.METRIC IS NULL;

-- e. Day brief (one row, spoken-friendly) -------------------------------------
CREATE OR REPLACE VIEW DAY_BRIEF AS
WITH m AS (
  SELECT *, IFF(METRIC_DATE >= '2026-11-28', 'C', 'P') AS WK FROM METRIC_DAILY
  WHERE METRIC_DATE BETWEEN '2026-11-21' AND '2026-12-04'),
s AS (
  SELECT
    SUM(IFF(WK='C' AND FACILITY_NAME='West' AND METRIC='ed_boarding_hours', VALUE, 0)) AS WB_C,
    SUM(IFF(WK='P' AND FACILITY_NAME='West' AND METRIC='ed_boarding_hours', VALUE, 0)) AS WB_P,
    SUM(IFF(WK='C' AND FACILITY_NAME<>'West' AND METRIC='ed_boarding_hours', VALUE, 0)) AS OB_C,
    SUM(IFF(WK='P' AND FACILITY_NAME<>'West' AND METRIC='ed_boarding_hours', VALUE, 0)) AS OB_P,
    AVG(IFF(WK='C' AND FACILITY_NAME='West' AND METRIC='ed_los_hours', VALUE, NULL)) AS WL_C,
    AVG(IFF(WK='P' AND FACILITY_NAME='West' AND METRIC='ed_los_hours', VALUE, NULL)) AS WL_P,
    AVG(IFF(WK='C' AND FACILITY_NAME='West' AND UNIT_NAME IS NULL AND METRIC='discharges_before_noon_pct', VALUE, NULL)) AS WD_C,
    AVG(IFF(WK='P' AND FACILITY_NAME='West' AND UNIT_NAME IS NULL AND METRIC='discharges_before_noon_pct', VALUE, NULL)) AS WD_P,
    AVG(IFF(WK='C' AND FACILITY_NAME='West' AND UNIT_NAME='ED' AND METRIC='rn_vacancy_pct', VALUE, NULL)) AS WV_C,
    AVG(IFF(WK='P' AND FACILITY_NAME='West' AND UNIT_NAME='ED' AND METRIC='rn_vacancy_pct', VALUE, NULL)) AS WV_P,
    AVG(IFF(WK='C' AND FACILITY_NAME='West' AND UNIT_NAME NOT IN ('ED','OR') AND METRIC='occupancy_pct', VALUE, NULL)) AS WO_C,
    SUM(IFF(WK='C' AND UNIT_NAME='Tele' AND METRIC='agency_spend_usd', VALUE, 0)) AS TA_C,
    SUM(IFF(WK='P' AND UNIT_NAME='Tele' AND METRIC='agency_spend_usd', VALUE, 0)) AS TA_P,
    SUM(IFF(WK='C' AND FACILITY_NAME='Central' AND UNIT_NAME='4 West' AND METRIC='falls', VALUE, 0)) AS F_C,
    SUM(IFF(WK='P' AND FACILITY_NAME='Central' AND UNIT_NAME='4 West' AND METRIC='falls', VALUE, 0)) AS F_P,
    SUM(IFF(WK='C' AND METRIC='falls', VALUE, 0)) AS FS_C,
    SUM(IFF(WK='P' AND METRIC='falls', VALUE, 0)) AS FS_P,
    AVG(IFF(WK='C' AND METRIC='or_first_case_on_time_pct', VALUE, NULL)) AS OR_C,
    AVG(IFF(WK='P' AND METRIC='or_first_case_on_time_pct', VALUE, NULL)) AS OR_P,
    AVG(IFF(WK='C' AND FACILITY_NAME='North' AND METRIC='or_first_case_on_time_pct', VALUE, NULL)) AS ORN_C,
    AVG(IFF(WK='C' AND FACILITY_NAME='West' AND METRIC='lwbs_pct', VALUE, NULL)) AS LW_C,
    AVG(IFF(WK='P' AND FACILITY_NAME='West' AND METRIC='lwbs_pct', VALUE, NULL)) AS LW_P,
    SUM(IFF(WK='C' AND FACILITY_NAME='West' AND METRIC='excess_days', VALUE, 0)) AS XD_C,
    SUM(IFF(WK='P' AND FACILITY_NAME='West' AND METRIC='excess_days', VALUE, 0)) AS XD_P,
    SUM(IFF(WK='C' AND UNIT_NAME='Tele' AND METRIC='float_pool_hours', VALUE, 0)) AS TF_C,
    SUM(IFF(WK='P' AND UNIT_NAME='Tele' AND METRIC='float_pool_hours', VALUE, 0)) AS TF_P
  FROM m),
d AS (
  SELECT COUNT_IF(DELAY_REASON LIKE 'Awaiting SNF%' AND DISCHARGE_DATE >= '2026-11-28') AS SNF_C,
         COUNT_IF(DELAY_REASON LIKE 'Awaiting SNF%' AND DISCHARGE_DATE < '2026-11-28') AS SNF_P
  FROM DISCHARGE_DETAILS WHERE FLOOR(UNIT_ID/100) = 2 AND DISCHARGE_DATE >= '2026-11-21'),
fd AS (
  SELECT COUNT_IF(SHIFT_NAME = 'NIGHT') AS FN_C FROM FALL_DETAILS WHERE UNIT_ID = 102 AND EVENT_DATE >= '2026-11-28'),
od AS (
  SELECT COUNT_IF(DELAY_REASON = 'Instruments / sterile processing') AS SPD_C, COUNT(*) AS LATE_C
  FROM OR_CASE_DETAILS WHERE CASE_DATE >= '2026-11-28' AND DELAY_REASON IS NOT NULL)
SELECT
  'Operations brief for Friday, December 4, 2026, comparing this week, November 28 through December 4, with the week before. '
  || 'One. West campus emergency department boarding has roughly doubled. West logged about ' || TO_VARCHAR(ROUND(WB_C)) || ' boarding hours this week, up from about '
  || TO_VARCHAR(ROUND(WB_P)) || ', while Central and North together were flat at about ' || TO_VARCHAR(ROUND(OB_C)) || ' versus ' || TO_VARCHAR(ROUND(OB_P)) || '. '
  || 'Average West ED length of stay rose from ' || TO_VARCHAR(ROUND(WL_P, 1)) || ' to ' || TO_VARCHAR(ROUND(WL_C, 1)) || ' hours. '
  || 'The driver is inpatient flow, not staffing. West discharges before noon fell from about ' || TO_VARCHAR(ROUND(WD_P)) || ' percent to about ' || TO_VARCHAR(ROUND(WD_C))
  || ' percent, and West inpatient occupancy averaged ' || TO_VARCHAR(ROUND(WO_C)) || ' percent, while West ED nurse vacancy was essentially unchanged at about '
  || TO_VARCHAR(ROUND(WV_C)) || ' percent versus ' || TO_VARCHAR(ROUND(WV_P)) || ' percent. '
  || 'Discharges waiting on a skilled nursing bed rose from ' || TO_VARCHAR(SNF_P) || ' to ' || TO_VARCHAR(SNF_C) || ', mostly Medicare Advantage, and West excess days above expected stay rose from about '
  || TO_VARCHAR(ROUND(XD_P)) || ' to ' || TO_VARCHAR(ROUND(XD_C)) || '. ED left-without-being-seen rose from ' || TO_VARCHAR(ROUND(LW_P, 1)) || ' to ' || TO_VARCHAR(ROUND(LW_C, 1)) || ' percent. '
  || 'Two. Telemetry agency nursing spend is over plan. Tele units across the three campuses spent about ' || TO_VARCHAR(ROUND(TA_C/1000)) || ' thousand dollars on agency nurses this week, versus about '
  || TO_VARCHAR(ROUND(TA_P/1000)) || ' thousand the week before, roughly ' || TO_VARCHAR(ROUND(TA_C/NULLIF(TA_P,0), 1)) || ' times the prior run rate, '
  || 'because the float pool moved to West: Tele float hours went from ' || TO_VARCHAR(ROUND(TF_P)) || ' to ' || TO_VARCHAR(ROUND(TF_C)) || '. '
  || 'Three. Falls are up on 4 West at Central campus, with ' || TO_VARCHAR(ROUND(F_C)) || ' falls this week compared with ' || TO_VARCHAR(ROUND(F_P))
  || ' the week before, ' || TO_VARCHAR(FN_C) || ' of them at night after the night sitter was pulled. System-wide falls were ' || TO_VARCHAR(ROUND(FS_C)) || ' versus ' || TO_VARCHAR(ROUND(FS_P)) || '. '
  || 'Four. Operating room first-case on-time starts dropped from about ' || TO_VARCHAR(ROUND(OR_P)) || ' percent to about ' || TO_VARCHAR(ROUND(OR_C))
  || ' percent, with North the weakest at about ' || TO_VARCHAR(ROUND(ORN_C)) || ' percent; instrument trays caused ' || TO_VARCHAR(SPD_C) || ' of ' || TO_VARCHAR(LATE_C) || ' late first cases. '
  || 'Suggested focus: West discharge and placement huddle, Tele agency review, restore the 4 West night sitter, and a sterile processing check. All figures are synthetic demo data.'
  AS BRIEF
FROM s, d, fd, od;

-- f. Room tables (preserve data across reruns) --------------------------------
CREATE TABLE IF NOT EXISTS ROOM_SESSIONS (SESSION_ID VARCHAR, STARTED_AT TIMESTAMP_NTZ, TITLE VARCHAR);
CREATE TABLE IF NOT EXISTS ROOM_TRANSCRIPT (SESSION_ID VARCHAR, TS TIMESTAMP_NTZ, SPEAKER VARCHAR, TEXT VARCHAR);
CREATE TABLE IF NOT EXISTS ACTION_ITEMS (
  ACTION_ID VARCHAR DEFAULT UUID_STRING(), SESSION_ID VARCHAR, OWNER VARCHAR, ITEM VARCHAR,
  DUE_DATE DATE, CREATED_AT TIMESTAMP_NTZ DEFAULT CURRENT_TIMESTAMP()::TIMESTAMP_NTZ, STATUS VARCHAR DEFAULT 'OPEN');
CREATE TABLE IF NOT EXISTS ROOM_DECISIONS (SESSION_ID VARCHAR, TS TIMESTAMP_NTZ, DECISION VARCHAR);

-- g. Semantic view -------------------------------------------------------------
CREATE OR REPLACE SEMANTIC VIEW HOSPITAL_OPS_SV
  TABLES (
    metrics AS METRIC_DAILY
      WITH SYNONYMS ('daily metrics', 'kpis', 'scorecard')
      COMMENT = 'One value per campus, unit, metric and day. Use for trends and this-week vs last-week comparisons.',
    catalog AS METRIC_CATALOG PRIMARY KEY (METRIC)
      WITH SYNONYMS ('metric definitions', 'kpi dictionary') COMMENT = 'Definition, unit and aggregation kind (additive, rate, level) of every metric key.',
    facilities AS FACILITIES PRIMARY KEY (FACILITY_ID)
      WITH SYNONYMS ('campus', 'hospital', 'site') COMMENT = 'Campuses: Central, West, North.',
    units AS UNITS PRIMARY KEY (UNIT_ID)
      WITH SYNONYMS ('unit', 'department', 'floor') COMMENT = 'Care units: ED, 4 West, Tele, ICU, Med-Surg, OR, with staffed and licensed beds.',
    ed AS ED_ENCOUNTERS PRIMARY KEY (ENCOUNTER_ID)
      WITH SYNONYMS ('ED visits', 'emergency encounters') COMMENT = 'One row per emergency department visit.',
    ed_triage AS ED_TRIAGE PRIMARY KEY (ENCOUNTER_ID)
      WITH SYNONYMS ('triage', 'acuity', 'door to provider') COMMENT = 'Per ED visit: ESI acuity, arrival mode, minutes from door to provider.',
    ed_flow AS ED_DAILY_FLOW PRIMARY KEY (FACILITY_ID, FLOW_DATE)
      WITH SYNONYMS ('ED arrivals', 'LWBS', 'left without being seen', 'diversion') COMMENT = 'Daily ED arrivals, patients treated, left without being seen, and ambulance diversion hours per campus.',
    staffing AS STAFFING_SHIFTS PRIMARY KEY (SHIFT_ID)
      WITH SYNONYMS ('nurse staffing', 'shifts') COMMENT = 'Nurse staffing per unit, day, shift and staff type (EMPLOYEE or AGENCY).',
    labor AS NURSE_LABOR_HOURS PRIMARY KEY (UNIT_ID, WORK_DATE, SHIFT_NAME, HOUR_TYPE)
      WITH SYNONYMS ('labor hours', 'staffing mix', 'float pool', 'overtime', 'sitters') COMMENT = 'Nursing hours and cost by type: STAFF_REGULAR, OVERTIME, AGENCY, FLOAT_POOL, SITTER.',
    quality AS QUALITY_EVENTS PRIMARY KEY (EVENT_ID)
      WITH SYNONYMS ('safety events', 'incidents') COMMENT = 'Patient safety events: FALL, PRESSURE_INJURY, MEDICATION_ERROR.',
    fall_details AS FALL_DETAILS PRIMARY KEY (EVENT_ID)
      WITH SYNONYMS ('fall root cause', 'post fall huddle') COMMENT = 'Per fall: shift, toileting related, bed alarm on, high fall risk, sitter ordered and present.',
    orcases AS OR_CASES PRIMARY KEY (CASE_ID)
      WITH SYNONYMS ('surgeries', 'operating room cases') COMMENT = 'Operating room cases with scheduled and actual start.',
    or_details AS OR_CASE_DETAILS PRIMARY KEY (CASE_ID)
      WITH SYNONYMS ('OR delays', 'first case delay reasons', 'turnover', 'cancellations') COMMENT = 'Per OR case: service line, case minutes, turnover minutes, same-day cancellation and first-case delay reason.',
    discharges AS DISCHARGES PRIMARY KEY (DISCHARGE_ID)
      WITH SYNONYMS ('inpatient discharges') COMMENT = 'One row per inpatient discharge with time of day.',
    discharge_details AS DISCHARGE_DETAILS PRIMARY KEY (DISCHARGE_ID)
      WITH SYNONYMS ('discharge delays', 'delay reasons', 'length of stay', 'readmissions', 'payer mix') COMMENT = 'Per discharge: delay reason, hours after noon, LOS vs GMLOS, payer, destination, 30-day readmission.',
    surveys AS PATIENT_SURVEYS PRIMARY KEY (SURVEY_ID)
      WITH SYNONYMS ('HCAHPS', 'patient experience', 'patient satisfaction') COMMENT = 'HCAHPS-style survey responses (top box true or false) per surveyed discharge.',
    census AS BED_CENSUS_HOURLY PRIMARY KEY (CENSUS_TS, UNIT_ID)
      WITH SYNONYMS ('bed census', 'hourly census', 'beds') COMMENT = 'Hourly occupied and staffed beds per unit.'
  )
  RELATIONSHIPS (
    metrics_to_catalog AS metrics (METRIC) REFERENCES catalog,
    units_to_facilities AS units (FACILITY_ID) REFERENCES facilities,
    ed_to_facilities AS ed (FACILITY_ID) REFERENCES facilities,
    triage_to_ed AS ed_triage (ENCOUNTER_ID) REFERENCES ed,
    flow_to_facilities AS ed_flow (FACILITY_ID) REFERENCES facilities,
    staffing_to_units AS staffing (UNIT_ID) REFERENCES units,
    labor_to_units AS labor (UNIT_ID) REFERENCES units,
    quality_to_units AS quality (UNIT_ID) REFERENCES units,
    falls_to_units AS fall_details (UNIT_ID) REFERENCES units,
    or_to_facilities AS orcases (FACILITY_ID) REFERENCES facilities,
    ordetail_to_facilities AS or_details (FACILITY_ID) REFERENCES facilities,
    discharges_to_units AS discharges (UNIT_ID) REFERENCES units,
    dcdetail_to_units AS discharge_details (UNIT_ID) REFERENCES units,
    surveys_to_units AS surveys (UNIT_ID) REFERENCES units,
    census_to_units AS census (UNIT_ID) REFERENCES units
  )
  FACTS (
    metrics.value AS VALUE COMMENT = 'Metric value. Only meaningful filtered or grouped by metric.',
    units.staffed_beds AS STAFFED_BEDS COMMENT = 'Staffed beds.',
    units.licensed_beds AS LICENSED_BEDS COMMENT = 'Licensed beds; licensed minus staffed are beds closed for staffing.',
    ed.boarding_hours AS BOARDING_HOURS COMMENT = 'Hours an admitted patient waited in the ED after the admit decision.',
    ed.los_hours AS LOS_HOURS COMMENT = 'ED length of stay in hours.',
    ed_triage.door_to_provider_min AS DOOR_TO_PROVIDER_MIN COMMENT = 'Minutes from arrival to first provider.',
    ed_flow.arrivals AS ARRIVALS COMMENT = 'ED arrivals including LWBS.',
    ed_flow.lwbs_patients AS LWBS_PATIENTS COMMENT = 'Patients who left without being seen.',
    ed_flow.diversion_hours AS DIVERSION_HOURS COMMENT = 'Ambulance diversion hours.',
    staffing.cost_usd AS COST_USD COMMENT = 'Shift labor cost in US dollars.',
    staffing.nurse_count AS NURSE_COUNT COMMENT = 'Nurses working the shift.',
    labor.hours AS HOURS COMMENT = 'Nursing hours of the hour type.',
    labor.labor_cost_usd AS COST_USD COMMENT = 'Nursing cost of the hour type in US dollars.',
    orcases.start_delay_min AS START_DELAY_MIN COMMENT = 'Minutes the case started after schedule (negative is early).',
    or_details.case_min AS CASE_MIN COMMENT = 'Case minutes (0 if cancelled).',
    or_details.turnover_min AS TURNOVER_MIN COMMENT = 'Minutes to turn the room over to the next case.',
    discharge_details.los_days AS LOS_DAYS COMMENT = 'Inpatient length of stay in days.',
    discharge_details.gmlos_days AS GMLOS_DAYS COMMENT = 'Expected (geometric mean) length of stay in days.',
    discharge_details.los_variance_days AS LOS_VARIANCE_DAYS COMMENT = 'LOS minus GMLOS in days.',
    discharge_details.excess_days AS EXCESS_DAYS COMMENT = 'Days above GMLOS (0 if at or below).',
    discharge_details.hours_after_noon AS HOURS_AFTER_NOON COMMENT = 'Hours after 12:00 the patient left (0 if before noon).',
    census.beds_occupied AS BEDS_OCCUPIED COMMENT = 'Occupied beds at the hour.',
    census.beds_staffed AS BEDS_STAFFED COMMENT = 'Staffed beds at the hour.',
    census.boarding_patients AS BOARDING_PATIENTS COMMENT = 'ED boarding patients at the hour.'
  )
  DIMENSIONS (
    metrics.facility_name AS FACILITY_NAME WITH SYNONYMS ('campus', 'hospital') COMMENT = 'Central, West or North.',
    metrics.unit_name AS UNIT_NAME WITH SYNONYMS ('unit') COMMENT = 'ED, 4 West, Tele, ICU, Med-Surg or OR. Null means the whole campus (used only for discharges_before_noon_pct campus rows).',
    metrics.metric AS METRIC WITH SYNONYMS ('kpi', 'measure')
      COMMENT = 'Metric key. Summed (additive): ed_boarding_hours, ed_arrivals, discharges, late_discharges, excess_days, agency_spend_usd, agency_hours, overtime_hours, float_pool_hours, sitter_hours, falls, pressure_injuries, medication_errors, or_same_day_cancellations. Averaged (rate): ed_los_hours, lwbs_pct, door_to_provider_min, discharges_before_noon_pct, alos_days, gmlos_variance_days, readmit_30d_pct, occupancy_pct, rn_vacancy_pct, nursing_hours_per_patient_day, hcahps_top_box_pct, hcahps_discharge_info_pct, hcahps_responsiveness_pct, or_first_case_on_time_pct, or_utilization_pct, turnover_min. See METRIC_CATALOG.',
    metrics.metric_date AS METRIC_DATE WITH SYNONYMS ('date', 'day')
      COMMENT = 'Day of the metric. Today is 2026-12-04. This week is 2026-11-28 to 2026-12-04; last week is 2026-11-21 to 2026-11-27.',
    metrics.week_label AS IFF(metrics.METRIC_DATE >= '2026-11-28'::DATE, 'This week', IFF(metrics.METRIC_DATE >= '2026-11-21'::DATE, 'Last week', 'Earlier'))
      WITH SYNONYMS ('period') COMMENT = 'This week (2026-11-28..2026-12-04), Last week (2026-11-21..2026-11-27) or Earlier.',
    catalog.metric AS METRIC COMMENT = 'Metric key.',
    catalog.label AS LABEL COMMENT = 'Human label of the metric.',
    catalog.unit AS UNIT COMMENT = 'Unit of the metric.',
    catalog.kind AS KIND COMMENT = 'additive (sum over days), rate (average over days) or level.',
    facilities.facility_name AS FACILITY_NAME COMMENT = 'Campus name.',
    units.unit_name AS UNIT_NAME COMMENT = 'Unit name.',
    units.unit_type AS UNIT_TYPE COMMENT = 'Emergency, Inpatient or Perioperative.',
    ed.arrival_date AS ARRIVAL_DATE COMMENT = 'ED arrival date.',
    ed.arrival_hour AS HOUR(ed.ARRIVAL_TS) WITH SYNONYMS ('hour of day', 'arrival hour') COMMENT = 'Hour of day of ED arrival, 0-23.',
    ed.arrival_week AS DATEADD(day, -7 * FLOOR(DATEDIFF(day, ed.ARRIVAL_DATE, '2026-12-04'::DATE) / 7), '2026-12-04'::DATE) COMMENT = 'Week ending date (weeks end Friday) of ED arrival.',
    ed.disposition AS DISPOSITION COMMENT = 'ADMITTED or DISCHARGED.',
    ed_triage.arrival_date AS ARRIVAL_DATE COMMENT = 'ED arrival date.',
    ed_triage.esi_level AS ESI_LEVEL WITH SYNONYMS ('acuity', 'ESI') COMMENT = 'Emergency Severity Index 1 (most acute) to 5.',
    ed_triage.arrival_mode AS ARRIVAL_MODE COMMENT = 'Ambulance or Walk-in.',
    ed_flow.flow_date AS FLOW_DATE COMMENT = 'ED date.',
    staffing.shift_date AS SHIFT_DATE COMMENT = 'Shift date.',
    staffing.staff_type AS STAFF_TYPE WITH SYNONYMS ('agency', 'contract') COMMENT = 'EMPLOYEE or AGENCY.',
    staffing.shift_name AS SHIFT_NAME COMMENT = 'DAY or NIGHT.',
    labor.work_date AS WORK_DATE COMMENT = 'Work date.',
    labor.shift_name AS SHIFT_NAME COMMENT = 'DAY or NIGHT.',
    labor.hour_type AS HOUR_TYPE WITH SYNONYMS ('labor type', 'hour type') COMMENT = 'STAFF_REGULAR, OVERTIME, AGENCY, FLOAT_POOL or SITTER.',
    quality.event_date AS EVENT_DATE COMMENT = 'Safety event date.',
    quality.event_week AS DATEADD(day, -7 * FLOOR(DATEDIFF(day, quality.EVENT_DATE, '2026-12-04'::DATE) / 7), '2026-12-04'::DATE) WITH SYNONYMS ('week') COMMENT = 'Week ending date (weeks end Friday) of the safety event.',
    quality.event_type AS EVENT_TYPE COMMENT = 'FALL, PRESSURE_INJURY or MEDICATION_ERROR.',
    fall_details.event_date AS EVENT_DATE COMMENT = 'Fall date.',
    fall_details.shift_name AS SHIFT_NAME COMMENT = 'DAY or NIGHT shift of the fall.',
    fall_details.toileting_related AS TOILETING_RELATED COMMENT = 'True if the fall happened while toileting.',
    fall_details.bed_alarm_on AS BED_ALARM_ON COMMENT = 'True if the bed alarm was on.',
    fall_details.high_fall_risk AS HIGH_FALL_RISK COMMENT = 'True if the patient was assessed high fall risk.',
    fall_details.sitter_ordered AS SITTER_ORDERED COMMENT = 'True if a sitter was ordered.',
    fall_details.sitter_present AS SITTER_PRESENT COMMENT = 'True if the sitter was present.',
    orcases.case_date AS CASE_DATE COMMENT = 'Surgery date (weekdays only).',
    orcases.is_first_case AS IS_FIRST_CASE COMMENT = 'True for the first case of the day in a room.',
    orcases.on_time AS ON_TIME COMMENT = 'True when the case started within 5 minutes of schedule.',
    or_details.case_date AS CASE_DATE COMMENT = 'Surgery date.',
    or_details.service_line AS SERVICE_LINE COMMENT = 'Orthopedics, General Surgery, GI / Endoscopy, Urology, Cardiac or Neurosurgery.',
    or_details.delay_reason AS DELAY_REASON WITH SYNONYMS ('first case delay reason', 'late start reason')
      COMMENT = 'Reason a first case started late: Instruments / sterile processing, Patient not ready (H and P or consent), Surgeon late, Anesthesia not ready, Room not ready. Null if on time.',
    or_details.same_day_cancelled AS SAME_DAY_CANCELLED COMMENT = 'True if cancelled on the day of surgery.',
    or_details.cancel_reason AS CANCEL_REASON COMMENT = 'Cancellation reason.',
    or_details.is_first_case AS IS_FIRST_CASE COMMENT = 'True for the first case of the day.',
    discharges.discharge_date AS DISCHARGE_DATE COMMENT = 'Discharge date.',
    discharges.discharge_hour AS HOUR(discharges.DISCHARGE_TS) COMMENT = 'Hour of day of discharge, 0-23.',
    discharges.discharged_before_noon AS DISCHARGED_BEFORE_NOON COMMENT = 'True when discharged before 12:00.',
    discharge_details.discharge_date AS DISCHARGE_DATE COMMENT = 'Discharge date.',
    discharge_details.delay_reason AS DELAY_REASON WITH SYNONYMS ('discharge delay reason', 'barrier', 'why late')
      COMMENT = 'Why the patient left after noon: Awaiting SNF / post-acute placement, Late physician discharge order, Pending specialty consult, Transport not available, Meds-to-beds not ready, Patient or family request. Null if before noon.',
    discharge_details.payer AS PAYER WITH SYNONYMS ('payer mix', 'insurance', 'financial class') COMMENT = 'Medicare Advantage, Medicare, Medicaid, Commercial or Self-pay.',
    discharge_details.discharge_destination AS DISCHARGE_DESTINATION WITH SYNONYMS ('disposition', 'discharged to') COMMENT = 'Home, Home health, SNF, Rehab or Other.',
    discharge_details.readmit_30d AS READMIT_30D COMMENT = 'True if readmitted within 30 days.',
    discharge_details.discharged_before_noon AS DISCHARGED_BEFORE_NOON COMMENT = 'True when discharged before 12:00.',
    discharge_details.order_hour AS ORDER_HOUR COMMENT = 'Hour of day the discharge order was written.',
    surveys.survey_date AS SURVEY_DATE COMMENT = 'Discharge date of the surveyed stay.',
    surveys.overall_top_box AS OVERALL_TOP_BOX COMMENT = 'True if overall rating 9 or 10.',
    surveys.discharge_info_top_box AS DISCHARGE_INFO_TOP_BOX COMMENT = 'True if top box on discharge information.',
    surveys.responsiveness_top_box AS RESPONSIVENESS_TOP_BOX COMMENT = 'True if top box on staff responsiveness.',
    census.census_date AS CENSUS_DATE COMMENT = 'Census date.',
    census.census_hour AS HOUR(census.CENSUS_TS) COMMENT = 'Hour of day of the census snapshot, 0-23.'
  )
  METRICS (
    metrics.total_value AS SUM(metrics.value) COMMENT = 'Sum of value. Use for additive metrics (see METRIC comment). Always filter by metric.',
    metrics.average_value AS AVG(metrics.value) COMMENT = 'Average daily value. Use for rate metrics: percents, minutes, days, ed_los_hours. Always filter by metric.',
    ed.total_boarding_hours AS SUM(ed.boarding_hours) COMMENT = 'Total ED boarding hours.',
    ed.visit_count AS COUNT(ed.encounter_id) COMMENT = 'Number of ED visits.',
    ed_triage.avg_door_to_provider_min AS AVG(ed_triage.door_to_provider_min) WITH SYNONYMS ('door to doc') COMMENT = 'Average door to provider minutes.',
    ed_flow.lwbs_rate_pct AS 100 * SUM(ed_flow.lwbs_patients) / NULLIF(SUM(ed_flow.arrivals), 0) WITH SYNONYMS ('LWBS rate') COMMENT = 'Percent of arrivals who left without being seen.',
    staffing.total_labor_cost AS SUM(staffing.cost_usd) COMMENT = 'Total nurse labor cost; filter staff_type AGENCY for agency spend.',
    labor.total_hours AS SUM(labor.hours) COMMENT = 'Nursing hours; group or filter by hour_type.',
    labor.total_cost AS SUM(labor.labor_cost_usd) COMMENT = 'Nursing cost by hour type.',
    quality.event_count AS COUNT(quality.event_id) COMMENT = 'Number of safety events; filter event_type FALL for falls.',
    fall_details.fall_count AS COUNT(fall_details.event_id) COMMENT = 'Number of falls.',
    orcases.on_time_start_pct AS 100 * AVG(IFF(orcases.on_time, 1, 0)) COMMENT = 'Percent of cases starting on time; filter is_first_case for first-case on-time starts.',
    or_details.case_count AS COUNT(or_details.case_id) COMMENT = 'Number of OR cases.',
    or_details.avg_turnover_min AS AVG(or_details.turnover_min) COMMENT = 'Average room turnover minutes.',
    or_details.cancellation_count AS SUM(IFF(or_details.same_day_cancelled, 1, 0)) COMMENT = 'Same-day cancellations.',
    discharges.discharge_count AS COUNT(discharges.discharge_id) COMMENT = 'Number of discharges.',
    discharges.before_noon_pct AS 100 * AVG(IFF(discharges.discharged_before_noon, 1, 0)) COMMENT = 'Percent of discharges before noon.',
    discharge_details.detail_discharge_count AS COUNT(discharge_details.discharge_id) COMMENT = 'Number of discharges (detail table); group by delay_reason for barriers.',
    discharge_details.avg_los_days AS AVG(discharge_details.los_days) COMMENT = 'Average length of stay in days.',
    discharge_details.avg_los_variance_days AS AVG(discharge_details.los_variance_days) COMMENT = 'Average LOS minus GMLOS.',
    discharge_details.total_excess_days AS SUM(discharge_details.excess_days) COMMENT = 'Total days above GMLOS.',
    discharge_details.readmit_rate_pct AS 100 * AVG(IFF(discharge_details.readmit_30d, 1, 0)) COMMENT = '30-day readmission percent.',
    surveys.overall_top_box_pct AS 100 * AVG(IFF(surveys.overall_top_box, 1, 0)) COMMENT = 'HCAHPS overall top box percent.',
    surveys.discharge_info_top_box_pct AS 100 * AVG(IFF(surveys.discharge_info_top_box, 1, 0)) COMMENT = 'HCAHPS discharge information top box percent.',
    census.occupancy_pct AS 100 * SUM(census.beds_occupied) / NULLIF(SUM(census.beds_staffed), 0) COMMENT = 'Bed occupancy percent from hourly census.'
  )
  COMMENT = 'Synthetic hospital operations: ED flow and LWBS, discharges with delay reasons, LOS and readmissions, occupancy, nurse staffing mix, safety, patient experience and OR performance across three campuses.'
  AI_SQL_GENERATION 'Demo today is fixed at 2026-12-04; never use CURRENT_DATE or DATE_TRUNC weeks. This week means 2026-11-28 through 2026-12-04 inclusive and last week means 2026-11-21 through 2026-11-27 inclusive. Prefer METRIC_DAILY and always filter by METRIC. Sum additive metrics and average rate metrics across days (see METRIC_CATALOG.KIND). For why questions use the detail tables: DISCHARGE_DETAILS.DELAY_REASON, NURSE_LABOR_HOURS.HOUR_TYPE, FALL_DETAILS, OR_CASE_DETAILS.DELAY_REASON.'
  AI_VERIFIED_QUERIES (
    west_boarding_wow AS (
      QUESTION 'How did ED boarding hours at West compare this week versus last week?'
      ONBOARDING_QUESTION TRUE
      SQL 'SELECT SUM(IFF(m.metric_date >= ''2026-11-28'', m.value, 0)) AS this_week, SUM(IFF(m.metric_date < ''2026-11-28'', m.value, 0)) AS last_week FROM metrics AS m WHERE m.metric = ''ed_boarding_hours'' AND m.facility_name = ''West'' AND m.metric_date BETWEEN ''2026-11-21'' AND ''2026-12-04'''
    ),
    boarding_by_campus AS (
      QUESTION 'ED boarding hours by campus this week vs last week'
      SQL 'SELECT m.facility_name, SUM(IFF(m.metric_date >= ''2026-11-28'', m.value, 0)) AS this_week, SUM(IFF(m.metric_date < ''2026-11-28'', m.value, 0)) AS last_week FROM metrics AS m WHERE m.metric = ''ed_boarding_hours'' AND m.metric_date BETWEEN ''2026-11-21'' AND ''2026-12-04'' GROUP BY m.facility_name ORDER BY this_week DESC'
    ),
    discharge_before_noon_west AS (
      QUESTION 'What happened to discharges before noon at West this week compared with last week?'
      SQL 'SELECT AVG(IFF(m.metric_date >= ''2026-11-28'', m.value, NULL)) AS this_week_pct, AVG(IFF(m.metric_date < ''2026-11-28'', m.value, NULL)) AS last_week_pct FROM metrics AS m WHERE m.metric = ''discharges_before_noon_pct'' AND m.facility_name = ''West'' AND m.unit_name IS NULL AND m.metric_date BETWEEN ''2026-11-21'' AND ''2026-12-04'''
    ),
    west_discharge_delay_reasons AS (
      QUESTION 'Why are West discharges late? Show delay reasons this week vs last week'
      SQL 'SELECT d.delay_reason, COUNT_IF(d.discharge_date >= ''2026-11-28'') AS this_week, COUNT_IF(d.discharge_date < ''2026-11-28'') AS last_week FROM discharge_details AS d JOIN units AS u ON d.unit_id = u.unit_id JOIN facilities AS f ON u.facility_id = f.facility_id WHERE f.facility_name = ''West'' AND d.delay_reason IS NOT NULL AND d.discharge_date BETWEEN ''2026-11-21'' AND ''2026-12-04'' GROUP BY d.delay_reason ORDER BY this_week DESC'
    ),
    snf_delays_by_payer AS (
      QUESTION 'Which payers are the West discharges waiting on skilled nursing placement this week?'
      SQL 'SELECT d.payer, COUNT(*) AS discharges FROM discharge_details AS d JOIN units AS u ON d.unit_id = u.unit_id JOIN facilities AS f ON u.facility_id = f.facility_id WHERE f.facility_name = ''West'' AND d.delay_reason = ''Awaiting SNF / post-acute placement'' AND d.discharge_date BETWEEN ''2026-11-28'' AND ''2026-12-04'' GROUP BY d.payer ORDER BY discharges DESC'
    ),
    los_vs_gmlos_by_campus AS (
      QUESTION 'Length of stay versus expected and excess days by campus this week vs last week'
      SQL 'SELECT m.facility_name, AVG(IFF(m.metric = ''gmlos_variance_days'' AND m.metric_date >= ''2026-11-28'', m.value, NULL)) AS variance_this_week, AVG(IFF(m.metric = ''gmlos_variance_days'' AND m.metric_date < ''2026-11-28'', m.value, NULL)) AS variance_last_week, SUM(IFF(m.metric = ''excess_days'' AND m.metric_date >= ''2026-11-28'', m.value, 0)) AS excess_days_this_week, SUM(IFF(m.metric = ''excess_days'' AND m.metric_date < ''2026-11-28'', m.value, 0)) AS excess_days_last_week FROM metrics AS m WHERE m.metric IN (''gmlos_variance_days'', ''excess_days'') AND m.metric_date BETWEEN ''2026-11-21'' AND ''2026-12-04'' GROUP BY m.facility_name ORDER BY excess_days_this_week DESC'
    ),
    ed_front_end_west AS (
      QUESTION 'Is the West ED front end affected? LWBS and door to provider this week vs last week'
      SQL 'SELECT m.metric, AVG(IFF(m.metric_date >= ''2026-11-28'', m.value, NULL)) AS this_week, AVG(IFF(m.metric_date < ''2026-11-28'', m.value, NULL)) AS last_week FROM metrics AS m WHERE m.metric IN (''lwbs_pct'', ''door_to_provider_min'') AND m.facility_name = ''West'' AND m.metric_date BETWEEN ''2026-11-21'' AND ''2026-12-04'' GROUP BY m.metric'
    ),
    tele_agency_spend AS (
      QUESTION 'How much did Tele spend on agency nurses this week versus last week by campus?'
      ONBOARDING_QUESTION TRUE
      SQL 'SELECT m.facility_name, SUM(IFF(m.metric_date >= ''2026-11-28'', m.value, 0)) AS this_week_usd, SUM(IFF(m.metric_date < ''2026-11-28'', m.value, 0)) AS last_week_usd FROM metrics AS m WHERE m.metric = ''agency_spend_usd'' AND m.unit_name = ''Tele'' AND m.metric_date BETWEEN ''2026-11-21'' AND ''2026-12-04'' GROUP BY m.facility_name ORDER BY m.facility_name'
    ),
    tele_labor_mix AS (
      QUESTION 'Why is Tele agency spend up? Show Tele nursing hours by type this week vs last week'
      SQL 'SELECT l.hour_type, SUM(IFF(l.work_date >= ''2026-11-28'', l.hours, 0)) AS this_week_hours, SUM(IFF(l.work_date < ''2026-11-28'', l.hours, 0)) AS last_week_hours FROM labor AS l JOIN units AS u ON l.unit_id = u.unit_id WHERE u.unit_name = ''Tele'' AND l.work_date BETWEEN ''2026-11-21'' AND ''2026-12-04'' GROUP BY l.hour_type ORDER BY this_week_hours DESC'
    ),
    float_pool_by_campus AS (
      QUESTION 'Where did float pool hours go this week versus last week?'
      SQL 'SELECT m.facility_name, m.unit_name, SUM(IFF(m.metric_date >= ''2026-11-28'', m.value, 0)) AS this_week_hours, SUM(IFF(m.metric_date < ''2026-11-28'', m.value, 0)) AS last_week_hours FROM metrics AS m WHERE m.metric = ''float_pool_hours'' AND m.metric_date BETWEEN ''2026-11-21'' AND ''2026-12-04'' GROUP BY m.facility_name, m.unit_name ORDER BY this_week_hours DESC'
    ),
    central_4west_falls AS (
      QUESTION 'How many falls did 4 West at Central have this week compared with last week?'
      SQL 'SELECT SUM(IFF(m.metric_date >= ''2026-11-28'', m.value, 0)) AS this_week, SUM(IFF(m.metric_date < ''2026-11-28'', m.value, 0)) AS last_week FROM metrics AS m WHERE m.metric = ''falls'' AND m.facility_name = ''Central'' AND m.unit_name = ''4 West'' AND m.metric_date BETWEEN ''2026-11-21'' AND ''2026-12-04'''
    ),
    falls_root_cause AS (
      QUESTION 'What is behind the 4 West falls at Central this week? Shift, toileting, bed alarm and sitter'
      SQL 'SELECT fd.shift_name, fd.toileting_related, fd.bed_alarm_on, fd.sitter_present, COUNT(*) AS falls FROM fall_details AS fd JOIN units AS u ON fd.unit_id = u.unit_id JOIN facilities AS f ON u.facility_id = f.facility_id WHERE f.facility_name = ''Central'' AND u.unit_name = ''4 West'' AND fd.event_date BETWEEN ''2026-11-28'' AND ''2026-12-04'' GROUP BY fd.shift_name, fd.toileting_related, fd.bed_alarm_on, fd.sitter_present ORDER BY falls DESC'
    ),
    or_on_time_by_campus AS (
      QUESTION 'OR first case on time starts by campus this week vs last week'
      ONBOARDING_QUESTION TRUE
      SQL 'SELECT m.facility_name, AVG(IFF(m.metric_date >= ''2026-11-28'', m.value, NULL)) AS this_week_pct, AVG(IFF(m.metric_date < ''2026-11-28'', m.value, NULL)) AS last_week_pct FROM metrics AS m WHERE m.metric = ''or_first_case_on_time_pct'' AND m.metric_date BETWEEN ''2026-11-21'' AND ''2026-12-04'' GROUP BY m.facility_name ORDER BY this_week_pct'
    ),
    or_delay_reasons AS (
      QUESTION 'Why are first cases starting late? Delay reasons this week vs last week'
      SQL 'SELECT o.delay_reason, COUNT_IF(o.case_date >= ''2026-11-28'') AS this_week, COUNT_IF(o.case_date < ''2026-11-28'') AS last_week FROM or_details AS o WHERE o.delay_reason IS NOT NULL AND o.case_date BETWEEN ''2026-11-21'' AND ''2026-12-04'' GROUP BY o.delay_reason ORDER BY this_week DESC'
    ),
    hcahps_by_campus AS (
      QUESTION 'Patient experience HCAHPS overall and discharge information by campus this week vs last week'
      SQL 'SELECT f.facility_name, 100 * AVG(IFF(s.survey_date >= ''2026-11-28'', IFF(s.overall_top_box, 1, 0), NULL)) AS overall_this_week, 100 * AVG(IFF(s.survey_date < ''2026-11-28'', IFF(s.overall_top_box, 1, 0), NULL)) AS overall_last_week, 100 * AVG(IFF(s.survey_date >= ''2026-11-28'', IFF(s.discharge_info_top_box, 1, 0), NULL)) AS discharge_info_this_week, 100 * AVG(IFF(s.survey_date < ''2026-11-28'', IFF(s.discharge_info_top_box, 1, 0), NULL)) AS discharge_info_last_week FROM surveys AS s JOIN units AS u ON s.unit_id = u.unit_id JOIN facilities AS f ON u.facility_id = f.facility_id WHERE s.survey_date BETWEEN ''2026-11-21'' AND ''2026-12-04'' GROUP BY f.facility_name'
    )
  );

-- h0. Action item procedure (before the agent, which calls it as a tool) -----
CREATE OR REPLACE PROCEDURE CREATE_ACTION_ITEM(SESSION_ID VARCHAR, OWNER VARCHAR, ITEM VARCHAR, DUE_DATE DATE)
  RETURNS VARCHAR
  LANGUAGE SQL
  EXECUTE AS OWNER
AS
$$
DECLARE
  new_id VARCHAR DEFAULT UUID_STRING();
BEGIN
  INSERT INTO VOICE_EXEC_ROOM.OPS.ACTION_ITEMS (ACTION_ID, SESSION_ID, OWNER, ITEM, DUE_DATE)
    VALUES (:new_id, :SESSION_ID, :OWNER, :ITEM, :DUE_DATE);
  RETURN new_id;
END;
$$;

-- h. Agent ---------------------------------------------------------------------
CREATE OR REPLACE AGENT HOSPITAL_OPS_AGENT
  COMMENT = 'Voice exec room hospital operations agent over HOSPITAL_OPS_SV. Answers are spoken aloud. Synthetic data.'
  FROM SPECIFICATION
  $$
models:
  orchestration: auto
instructions:
  orchestration: |
    You answer questions from hospital executives in a live operations meeting.
    Each question starts with a "Dates for this question" line giving today and the date range of
    this week and last week. Use those ranges exactly; never use CURRENT_DATE or calendar weeks.
    Answer only from query_ops_data. Never invent a fact. If the data cannot
    answer, say so plainly.

    Campuses: Central, West, North. Units: ED, 4 West, Tele, ICU, Med-Surg, OR.
    Prefer the daily metrics table and always filter by metric name:
    ed_boarding_hours and agency_spend_usd and falls are summed; percents and
    ed_los_hours are averaged across days. discharges_before_noon_pct with an
    empty unit is the campus-wide value.

    Efficiency. Every extra step is dead air in the room:
    - Take the fewest steps. Prefer one query that compares this week with last week.
    - Once a tool returns what you need, answer from it. Do not re-plan.
    Only use data_to_chart when the request explicitly asks for a chart type in
    this list: histogram, box plot, sankey, area, combo, waterfall, funnel, map;
    otherwise never create charts. The answer is spoken.
    All data is synthetic. Do not give clinical advice.

    Action items. To assign, log, record or track an action, call log_action_item with the room
    session id from the question, the owner, the action and the due date, then confirm the owner,
    task and due date in one sentence. Never say an action is logged unless the tool returned an id;
    never say you cannot log actions.
  response: |
    Your answer is read aloud. Write plain spoken prose.
    - Two to four short sentences. Lead with the answer and the time period.
    - Round numbers for speech: whole numbers for hours, counts and percents,
      dollars in thousands ("about 79 thousand dollars"). Say "percent", not "%".
    - No markdown, tables, bullets, URLs, IDs, SQL or column names.
    - No filler openers and no closing offers of more help.
tools:
  - tool_spec:
      type: "cortex_analyst_text_to_sql"
      name: "query_ops_data"
      description: |
        Query daily hospital operations metrics and the underlying ED visits,
        nurse staffing, safety events and OR cases by campus, unit and day.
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
          owner: { type: string, description: "Who owns the action, as a role or name, for example Chief Operating Officer." }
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
  query_ops_data:
    semantic_view: "VOICE_EXEC_ROOM.OPS.HOSPITAL_OPS_SV"
    execution_environment:
      type: "warehouse"
      warehouse: "VOICE_ROOM_WH"
  $$;

-- j. Grants (after CREATE OR REPLACE) ----------------------------------------
GRANT USAGE ON WAREHOUSE VOICE_ROOM_WH TO ROLE VOICE_ROOM_ROLE;
GRANT USAGE ON DATABASE VOICE_EXEC_ROOM TO ROLE VOICE_ROOM_ROLE;
GRANT USAGE ON SCHEMA VOICE_EXEC_ROOM.OPS TO ROLE VOICE_ROOM_ROLE;
GRANT SELECT ON ALL TABLES IN SCHEMA VOICE_EXEC_ROOM.OPS TO ROLE VOICE_ROOM_ROLE;
GRANT SELECT ON VIEW VOICE_EXEC_ROOM.OPS.DAY_BRIEF TO ROLE VOICE_ROOM_ROLE;
GRANT INSERT ON TABLE VOICE_EXEC_ROOM.OPS.ROOM_SESSIONS TO ROLE VOICE_ROOM_ROLE;
GRANT INSERT ON TABLE VOICE_EXEC_ROOM.OPS.ROOM_TRANSCRIPT TO ROLE VOICE_ROOM_ROLE;
GRANT INSERT ON TABLE VOICE_EXEC_ROOM.OPS.ACTION_ITEMS TO ROLE VOICE_ROOM_ROLE;
GRANT INSERT ON TABLE VOICE_EXEC_ROOM.OPS.ROOM_DECISIONS TO ROLE VOICE_ROOM_ROLE;
-- Demo reset (POST /api/reset) deletes a session's rows, or all demo history.
GRANT DELETE ON TABLE VOICE_EXEC_ROOM.OPS.ROOM_SESSIONS TO ROLE VOICE_ROOM_ROLE;
GRANT DELETE ON TABLE VOICE_EXEC_ROOM.OPS.ROOM_TRANSCRIPT TO ROLE VOICE_ROOM_ROLE;
GRANT DELETE ON TABLE VOICE_EXEC_ROOM.OPS.ACTION_ITEMS TO ROLE VOICE_ROOM_ROLE;
GRANT DELETE ON TABLE VOICE_EXEC_ROOM.OPS.ROOM_DECISIONS TO ROLE VOICE_ROOM_ROLE;
GRANT REFERENCES, SELECT ON SEMANTIC VIEW VOICE_EXEC_ROOM.OPS.HOSPITAL_OPS_SV TO ROLE VOICE_ROOM_ROLE;
GRANT USAGE ON AGENT VOICE_EXEC_ROOM.OPS.HOSPITAL_OPS_AGENT TO ROLE VOICE_ROOM_ROLE;
GRANT USAGE ON PROCEDURE VOICE_EXEC_ROOM.OPS.CREATE_ACTION_ITEM(VARCHAR, VARCHAR, VARCHAR, DATE) TO ROLE VOICE_ROOM_ROLE;
GRANT USAGE ON FUNCTION VOICE_EXEC_ROOM.OPS.U01(VARCHAR) TO ROLE VOICE_ROOM_ROLE;
GRANT DATABASE ROLE SNOWFLAKE.CORTEX_AGENT_USER TO ROLE VOICE_ROOM_ROLE;
GRANT DATABASE ROLE SNOWFLAKE.CORTEX_ANALYST_USER TO ROLE VOICE_ROOM_ROLE;
GRANT DATABASE ROLE SNOWFLAKE.CORTEX_USER TO ROLE VOICE_ROOM_ROLE;
-- Voice model grants: snowflake/voice_grants.sql (optional; the app runs typed-only without them).
-- The SAR app is deployed and owned by VOICE_ROOM_ROLE (least privilege; owner is fixed at creation).
-- The app needs a public endpoint.
GRANT BIND SERVICE ENDPOINT ON ACCOUNT TO ROLE VOICE_ROOM_ROLE;
GRANT CREATE APPLICATION SERVICE ON SCHEMA VOICE_EXEC_ROOM.OPS TO ROLE VOICE_ROOM_ROLE;
GRANT CREATE ARTIFACT REPOSITORY ON SCHEMA VOICE_EXEC_ROOM.OPS TO ROLE VOICE_ROOM_ROLE;
GRANT CREATE STAGE ON SCHEMA VOICE_EXEC_ROOM.OPS TO ROLE VOICE_ROOM_ROLE;

-- k. Validation (read-only) ---------------------------------------------------
SELECT 'FACILITIES' T, COUNT(*) N FROM FACILITIES UNION ALL SELECT 'UNITS', COUNT(*) FROM UNITS
UNION ALL SELECT 'BED_CENSUS_HOURLY', COUNT(*) FROM BED_CENSUS_HOURLY UNION ALL SELECT 'ED_ENCOUNTERS', COUNT(*) FROM ED_ENCOUNTERS
UNION ALL SELECT 'DISCHARGES', COUNT(*) FROM DISCHARGES UNION ALL SELECT 'STAFFING_SHIFTS', COUNT(*) FROM STAFFING_SHIFTS
UNION ALL SELECT 'QUALITY_EVENTS', COUNT(*) FROM QUALITY_EVENTS UNION ALL SELECT 'OR_CASES', COUNT(*) FROM OR_CASES
UNION ALL SELECT 'METRIC_DAILY', COUNT(*) FROM METRIC_DAILY;

-- Storylines: this week vs prior week.
SELECT STORY, ROUND(CUR, 1) AS THIS_WEEK, ROUND(PRV, 1) AS PRIOR_WEEK FROM (
  SELECT 'West ED boarding hours (sum)' STORY,
         SUM(IFF(METRIC_DATE >= '2026-11-28', VALUE, 0)) CUR, SUM(IFF(METRIC_DATE < '2026-11-28', VALUE, 0)) PRV
    FROM METRIC_DAILY WHERE METRIC = 'ed_boarding_hours' AND FACILITY_NAME = 'West' AND METRIC_DATE >= '2026-11-21'
  UNION ALL SELECT 'West discharges before noon pct (avg)',
         AVG(IFF(METRIC_DATE >= '2026-11-28', VALUE, NULL)), AVG(IFF(METRIC_DATE < '2026-11-28', VALUE, NULL))
    FROM METRIC_DAILY WHERE METRIC = 'discharges_before_noon_pct' AND FACILITY_NAME = 'West' AND UNIT_NAME IS NULL AND METRIC_DATE >= '2026-11-21'
  UNION ALL SELECT 'West ED RN vacancy pct (avg)',
         AVG(IFF(METRIC_DATE >= '2026-11-28', VALUE, NULL)), AVG(IFF(METRIC_DATE < '2026-11-28', VALUE, NULL))
    FROM METRIC_DAILY WHERE METRIC = 'rn_vacancy_pct' AND FACILITY_NAME = 'West' AND UNIT_NAME = 'ED' AND METRIC_DATE >= '2026-11-21'
  UNION ALL SELECT 'Tele agency spend USD (sum)',
         SUM(IFF(METRIC_DATE >= '2026-11-28', VALUE, 0)), SUM(IFF(METRIC_DATE < '2026-11-28', VALUE, 0))
    FROM METRIC_DAILY WHERE METRIC = 'agency_spend_usd' AND UNIT_NAME = 'Tele' AND METRIC_DATE >= '2026-11-21'
  UNION ALL SELECT 'Central 4 West falls (sum)',
         SUM(IFF(METRIC_DATE >= '2026-11-28', VALUE, 0)), SUM(IFF(METRIC_DATE < '2026-11-28', VALUE, 0))
    FROM METRIC_DAILY WHERE METRIC = 'falls' AND UNIT_NAME = '4 West' AND FACILITY_NAME = 'Central' AND METRIC_DATE >= '2026-11-21'
  UNION ALL SELECT 'OR first-case on-time pct (avg)',
         AVG(IFF(METRIC_DATE >= '2026-11-28', VALUE, NULL)), AVG(IFF(METRIC_DATE < '2026-11-28', VALUE, NULL))
    FROM METRIC_DAILY WHERE METRIC = 'or_first_case_on_time_pct' AND METRIC_DATE >= '2026-11-21');

SELECT BRIEF, LENGTH(BRIEF) AS CHARS FROM DAY_BRIEF;
SHOW SEMANTIC VIEWS LIKE 'HOSPITAL_OPS_SV' IN SCHEMA VOICE_EXEC_ROOM.OPS;
SHOW AGENTS LIKE 'HOSPITAL_OPS_AGENT' IN SCHEMA VOICE_EXEC_ROOM.OPS;
