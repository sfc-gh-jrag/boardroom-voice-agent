-- Give each domain agent a Cortex Search tool over its policy and contract documents.
-- Same result as documents/attach_search_to_agents.py, in SQL, so it runs in the deploy's
-- own snow session (no second sign-in). Reads each agent's live specification, adds the
-- tool, its resource and one instruction paragraph (only if not there yet), and re-creates
-- the agent. Safe to run again; REFRESH_DEMO_DATA rebuilds agents from their live spec,
-- so the tool survives refreshes.

CREATE OR REPLACE PROCEDURE VOICE_EXEC_ROOM.OPS.ATTACH_SEARCH_TO_AGENTS()
  RETURNS VARCHAR
  LANGUAGE JAVASCRIPT
  EXECUTE AS CALLER
AS
$$
const AGENTS = [
  ["VOICE_EXEC_ROOM.OPS.HOSPITAL_OPS_AGENT", "VOICE_EXEC_ROOM.DOCS.DOCS_SEARCH_PROVIDER"],
  ["VOICE_EXEC_ROOM.PAYER.PAYER_EXEC_AGENT", "VOICE_EXEC_ROOM.DOCS.DOCS_SEARCH_PAYER"],
];
const TOOL = "search_documents";
const DESCRIPTION = "Search the organization's policies, procedures and contracts. Use it for questions about what a policy " +
  "requires, what a contract says, escalation steps, criteria, thresholds, responsibilities or service levels. " +
  "Do not use it for operational numbers; those come from the data tool.";
const INSTRUCTION = "\nDocuments. For questions about what a policy, procedure or contract says or requires, use search_documents " +
  "and answer only from what it returns. Name the document and the page in one short phrase, for example " +
  "\"per the Post-Acute Placement and Escalation Policy, page 2\". If the documents do not say, say so. " +
  "Combine a document answer with a data answer in one reply when the question asks for both.\n";
const DQ = String.fromCharCode(36, 36);  // the dollar-quote delimiter, never written literally in this body
const out = [];
for (const [agent, service] of AGENTS) {
  const rs = snowflake.createStatement({ sqlText: "DESCRIBE AGENT " + agent }).execute();
  rs.next();
  const spec = JSON.parse(rs.getColumnValue("agent_spec"));
  const comment = String(rs.getColumnValue("comment") || "").replace(/'/g, "''");
  spec.tools = spec.tools || [];
  if (!spec.tools.some((t) => t.tool_spec && t.tool_spec.name === TOOL)) {
    spec.tools.push({ tool_spec: { type: "cortex_search", name: TOOL, description: DESCRIPTION } });
    spec.tool_resources = spec.tool_resources || {};
    spec.tool_resources[TOOL] = { name: service, max_results: 4, title_column: "TITLE", id_column: "CHUNK_ID" };
  }
  spec.instructions = spec.instructions || {};
  const orch = spec.instructions.orchestration || "";
  if (orch.indexOf("search_documents") < 0) spec.instructions.orchestration = orch.replace(/\s+$/, "") + "\n" + INSTRUCTION;
  const body = JSON.stringify(spec);
  if (body.indexOf(DQ) >= 0) throw new Error("agent spec contains a dollar-quote: " + agent);
  snowflake.createStatement({ sqlText: "CREATE OR REPLACE AGENT " + agent + " COMMENT = '" + comment + "' FROM SPECIFICATION " + DQ + " " + body + " " + DQ }).execute();
  out.push(agent + " -> " + service);
}
return out.join("; ");
$$;

CALL VOICE_EXEC_ROOM.OPS.ATTACH_SEARCH_TO_AGENTS();
