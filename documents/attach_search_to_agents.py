#!/usr/bin/env python3
"""Give each domain agent a Cortex Search tool over its policy and contract documents.

Reads the agent's live specification, adds the tool, the tool resource and one instruction paragraph (only if
they are not there yet), and re-creates the agent. Safe to run again. The date refresh procedure rebuilds agents
from their live spec, so the tool survives refreshes.

    python3 attach_search_to_agents.py [--connection hcls_demo]
"""
import argparse
import json
import os

import snowflake.connector

AGENTS = {
    "VOICE_EXEC_ROOM.OPS.HOSPITAL_OPS_AGENT": "VOICE_EXEC_ROOM.DOCS.DOCS_SEARCH_PROVIDER",
    "VOICE_EXEC_ROOM.PAYER.PAYER_EXEC_AGENT": "VOICE_EXEC_ROOM.DOCS.DOCS_SEARCH_PAYER",
}
TOOL = "search_documents"
DESCRIPTION = (
    "Search the organization's policies, procedures and contracts. Use it for questions about what a policy "
    "requires, what a contract says, escalation steps, criteria, thresholds, responsibilities or service levels. "
    "Do not use it for operational numbers; those come from the data tool."
)
INSTRUCTION = (
    "\nDocuments. For questions about what a policy, procedure or contract says or requires, use search_documents "
    "and answer only from what it returns. Name the document and the page in one short phrase, for example "
    "\"per the Post-Acute Placement and Escalation Policy, page 2\". If the documents do not say, say so. "
    "Combine a document answer with a data answer in one reply when the question asks for both.\n"
)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--connection", default="hcls_demo")
    args = ap.parse_args()
    con = snowflake.connector.connect(connection_name=args.connection)
    cur = con.cursor(snowflake.connector.DictCursor)
    no_admin = os.environ.get("NO_ADMIN") == "1"  # run as the connection's own role, no grants
    cur.execute("USE ROLE VOICE_ROOM_ROLE" if no_admin else "USE ROLE ACCOUNTADMIN")
    for agent, service in AGENTS.items():
        cur.execute(f"DESCRIBE AGENT {agent}")
        row = cur.fetchone()
        spec = json.loads(row["agent_spec"])
        tools = spec.setdefault("tools", [])
        if not any(t["tool_spec"]["name"] == TOOL for t in tools):
            tools.append({"tool_spec": {"type": "cortex_search", "name": TOOL, "description": DESCRIPTION}})
        spec.setdefault("tool_resources", {})[TOOL] = {"name": service, "max_results": 4, "title_column": "TITLE", "id_column": "CHUNK_ID"}
        orch = spec.setdefault("instructions", {}).get("orchestration", "")
        if "search_documents" not in orch:
            spec["instructions"]["orchestration"] = orch.rstrip() + "\n" + INSTRUCTION
        comment = (row["comment"] or "").replace("'", "''")
        assert "$$" not in json.dumps(spec)
        cur.execute(f"CREATE OR REPLACE AGENT {agent} COMMENT = '{comment}' FROM SPECIFICATION $$ {json.dumps(spec)} $$")
        if not no_admin:
            cur.execute(f"GRANT USAGE ON AGENT {agent} TO ROLE VOICE_ROOM_ROLE")
        print("updated", agent, "->", service)
    con.close()


if __name__ == "__main__":
    main()
