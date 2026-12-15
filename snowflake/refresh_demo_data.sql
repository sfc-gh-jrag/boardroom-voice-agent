-- Roll the synthetic demo data forward so "today" in the demo is the real today.
-- Every date and timestamp in OPS and PAYER moves by the same number of days, and every date in
-- the views, semantic views and agents moves with it, so all numbers and stories stay identical.
-- The room tables (transcript, action items, decisions, sessions) are cleared, like Reset demo.
--
--   CALL VOICE_EXEC_ROOM.OPS.REFRESH_DEMO_DATA('');            -- to today
--   CALL VOICE_EXEC_ROOM.OPS.REFRESH_DEMO_DATA('2026-12-18');  -- to a given date
--   CALL VOICE_EXEC_ROOM.OPS.REFRESH_DEMO_DATA('rebuild');     -- re-create views/agents in place, no shift
--
-- DEMO_CLOCK is the single source of "today" for the app (GET /api/config reads it).
-- DATA_THROUGH tracks the tables; OBJECTS_THROUGH tracks the views/semantic views/agents, so a rerun
-- after a partial failure finishes the job instead of shifting twice.

USE ROLE ACCOUNTADMIN;
USE DATABASE VOICE_EXEC_ROOM;

CREATE TABLE IF NOT EXISTS VOICE_EXEC_ROOM.OPS.DEMO_CLOCK (
  DATA_THROUGH DATE,
  OBJECTS_THROUGH DATE,
  REFRESHED_AT TIMESTAMP_NTZ,
  SHIFTED_DAYS NUMBER
);
INSERT INTO VOICE_EXEC_ROOM.OPS.DEMO_CLOCK
  SELECT '2026-12-04'::DATE, '2026-12-04'::DATE, NULL, 0
  WHERE NOT EXISTS (SELECT 1 FROM VOICE_EXEC_ROOM.OPS.DEMO_CLOCK);

CREATE OR REPLACE PROCEDURE VOICE_EXEC_ROOM.OPS.REFRESH_DEMO_DATA(TARGET VARCHAR)
  RETURNS VARCHAR
  LANGUAGE JAVASCRIPT
  EXECUTE AS OWNER
AS
$$
const run = (sql, binds) => snowflake.execute({ sqlText: sql, binds: binds || [] });
const scalar = (sql, binds) => { const r = run(sql, binds); r.next(); return r.getColumnValue(1); };
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const ISO = /\b(20\d{2})-(\d{2})-(\d{2})\b/g;
const addDays = (iso, n) => { const d = new Date(iso + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const weekday = (iso) => DAYS[new Date(iso + "T12:00:00Z").getUTCDay()];
const DD = "$" + "$";
const lit = (s) => "'" + String(s).replace(/'/g, "''") + "'";

const clock = run("SELECT TO_VARCHAR(DATA_THROUGH,'YYYY-MM-DD'), TO_VARCHAR(OBJECTS_THROUGH,'YYYY-MM-DD') FROM VOICE_EXEC_ROOM.OPS.DEMO_CLOCK");
clock.next();
const dataThrough = clock.getColumnValue(1);
const objectsThrough = clock.getColumnValue(2);
const rebuild = String(TARGET || "").toLowerCase() === "rebuild";
const target = rebuild ? objectsThrough : (TARGET && /^\d{4}-\d{2}-\d{2}$/.test(TARGET) ? TARGET : scalar("SELECT TO_VARCHAR(CURRENT_DATE(),'YYYY-MM-DD')"));
const nData = rebuild ? 0 : scalar("SELECT DATEDIFF(day, ?::DATE, ?::DATE)", [dataThrough, target]);
const nObj = rebuild ? 0 : scalar("SELECT DATEDIFF(day, ?::DATE, ?::DATE)", [objectsThrough, target]);
if (!rebuild && nData <= 0 && nObj <= 0) return JSON.stringify({ status: "current", dataThrough, message: "Data already runs through " + dataThrough });

const wd = weekday(target);
const MONTHS = ["January","February","March","April","May","June","July","August","September","October","November","December"];
const WORDS = /\b(?:(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)(,?) )?(January|February|March|April|May|June|July|August|September|October|November|December) (\d{1,2})(?:, (20\d{2}))?\b/g;
const baseYear = objectsThrough.slice(0, 4);
const shiftWords = (text, n) => String(text).replace(WORDS, (m, wdName, comma, mon, day, yr) => {
  const iso = (yr || baseYear) + "-" + String(MONTHS.indexOf(mon) + 1).padStart(2, "0") + "-" + String(day).padStart(2, "0");
  const next = addDays(iso, n);
  const d = new Date(next + "T12:00:00Z");
  return (wdName ? weekday(next) + comma + " " : "") + MONTHS[d.getUTCMonth()] + " " + d.getUTCDate() + (yr ? ", " + d.getUTCFullYear() : "");
});
const shiftText = (text, n) => shiftWords(String(text), n)
  .replace(ISO, (m) => addDays(m, n))
  .replace(/Today is (Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday)/g, "Today is " + wd)
  .replace(/weeks end (Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday)/g, "weeks end " + wd);

const out = { status: "refreshed", from: dataThrough, to: target, shiftedDays: nData, tables: 0, objects: [] };

// 1. Tables: shift every date/timestamp column; clear the room tables. One transaction.
if (nData > 0) {
  // One schema at a time, with equality filters: fast even when the database is shared by many schemas.
  const work = [];
  for (const s of ["OPS", "PAYER"]) {
    const cols = run(
      "SELECT c.TABLE_SCHEMA, c.TABLE_NAME, LISTAGG('\"' || c.COLUMN_NAME || '\"', ',') WITHIN GROUP (ORDER BY c.ORDINAL_POSITION) " +
      "FROM VOICE_EXEC_ROOM.INFORMATION_SCHEMA.COLUMNS c JOIN VOICE_EXEC_ROOM.INFORMATION_SCHEMA.TABLES t ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME " +
      "WHERE c.TABLE_SCHEMA = ? AND t.TABLE_SCHEMA = ? AND t.TABLE_TYPE = 'BASE TABLE' AND c.DATA_TYPE IN ('DATE','TIMESTAMP_NTZ') " +
      "AND c.TABLE_NAME NOT IN ('ROOM_SESSIONS','ROOM_TRANSCRIPT','ROOM_DECISIONS','ACTION_ITEMS','DEMO_CLOCK') GROUP BY 1,2 ORDER BY 1,2", [s, s]);
    while (cols.next()) work.push([cols.getColumnValue(1), cols.getColumnValue(2), cols.getColumnValue(3)]);
  }
  run("BEGIN");
  try {
    for (const [s, t, list] of work) {
      const set = list.split(",").map((c) => c + " = DATEADD(day, " + nData + ", " + c + ")").join(", ");
      run("UPDATE VOICE_EXEC_ROOM." + s + "." + t + " SET " + set);
    }
    for (const t of ["ROOM_TRANSCRIPT", "ROOM_DECISIONS", "ACTION_ITEMS", "ROOM_SESSIONS"]) run("DELETE FROM VOICE_EXEC_ROOM.OPS." + t);
    run("UPDATE VOICE_EXEC_ROOM.OPS.DEMO_CLOCK SET DATA_THROUGH = ?::DATE, REFRESHED_AT = CURRENT_TIMESTAMP()::TIMESTAMP_NTZ, SHIFTED_DAYS = SHIFTED_DAYS + ?", [target, nData]);
    run("COMMIT");
    out.tables = work.length;
  } catch (e) {
    run("ROLLBACK");
    return JSON.stringify({ status: "error", stage: "tables", message: String(e.message || e) });
  }
}

// 2. Views, semantic views and agents: same shift applied to their text, then re-created and re-granted.
try {
  const schemas = [["OPS", "HOSPITAL_OPS_SV", "HOSPITAL_OPS_AGENT"], ["PAYER", "PAYER_OPS_SV", "PAYER_EXEC_AGENT"]];
  for (const [s, sv, agent] of schemas) {
    const fq = "VOICE_EXEC_ROOM." + s;
    const tables = run("SELECT TABLE_NAME FROM VOICE_EXEC_ROOM.INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE'", [s]);
    const names = [];
    while (tables.next()) names.push(tables.getColumnValue(1));

    // View: qualify base tables, shift dates.
    let v = scalar("SELECT GET_DDL('VIEW', ?)", [fq + ".DAY_BRIEF"]);
    for (const t of names) v = v.replace(new RegExp("\\b(FROM|JOIN)(\\s+)" + t + "\\b", "gi"), "$1$2" + fq + "." + t);
    v = v.replace(/create or replace view DAY_BRIEF/i, "create or replace view " + fq + ".DAY_BRIEF");
    run(shiftText(v, nObj));
    run("GRANT SELECT ON VIEW " + fq + ".DAY_BRIEF TO ROLE VOICE_ROOM_ROLE");

    // Semantic view.
    let d = scalar("SELECT GET_DDL('SEMANTIC_VIEW', ?)", [fq + "." + sv]);
    d = d.replace(new RegExp("create or replace semantic view " + sv, "i"), "create or replace semantic view " + fq + "." + sv);
    run(shiftText(d, nObj));
    run("GRANT REFERENCES, SELECT ON SEMANTIC VIEW " + fq + "." + sv + " TO ROLE VOICE_ROOM_ROLE");

    // Agent: spec JSON from DESCRIBE, shifted, re-created under the same name.
    const a = run("DESCRIBE AGENT " + fq + "." + agent);
    a.next();
    const comment = a.getColumnValue(5);
    const spec = shiftText(a.getColumnValue(7), nObj);
    run("CREATE OR REPLACE AGENT " + fq + "." + agent + " COMMENT = " + lit(comment) + " FROM SPECIFICATION " + DD + spec + DD);
    run("GRANT USAGE ON AGENT " + fq + "." + agent + " TO ROLE VOICE_ROOM_ROLE");
    out.objects.push(s + ".DAY_BRIEF", sv, agent);
  }
  if (!rebuild) run("UPDATE VOICE_EXEC_ROOM.OPS.DEMO_CLOCK SET OBJECTS_THROUGH = ?::DATE", [target]);
} catch (e) {
  return JSON.stringify({ status: "error", stage: "objects", message: String(e.message || e), note: "Tables are shifted; rerun to finish the views and agents." });
}
return JSON.stringify(out);
$$;

GRANT SELECT ON TABLE VOICE_EXEC_ROOM.OPS.DEMO_CLOCK TO ROLE VOICE_ROOM_ROLE;
GRANT USAGE ON PROCEDURE VOICE_EXEC_ROOM.OPS.REFRESH_DEMO_DATA(VARCHAR) TO ROLE VOICE_ROOM_ROLE;
