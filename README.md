# Boardroom Voice Agent ("Snowy")

A voice assistant for an executive meeting room. Execs ask questions out loud; Snowy answers from governed Snowflake data, changes the charts on the shared screen, opens the policy or contract page behind an answer, logs action items, and closes the meeting with a summary.

Two ready-made rooms, both deployed:

| Room | Story | Data |
|---|---|---|
| **Provider** (3-hospital system) | West ED boarding has doubled. It isn't staffing: discharges are stuck waiting on skilled-nursing beds, mostly Medicare Advantage. | Synthetic census, ED, discharges, staffing, quality, OR |
| **Payer** (Medicare Advantage plan) | MA loss ratio is climbing because of GLP-1 volume from one fee-for-service group in the South, which our own policy already flags. | Synthetic claims, premiums, GLP-1 utilization, provider groups, risk adjustment |

Everything runs inside Snowflake: Snowflake App Runtime (the app), Cortex Agents with Cortex Analyst semantic views (data questions), Cortex Search (policies and contracts), AI_COMPLETE (action items, wrap-up), and `openai-gpt-live-1` through the AI Gateway (voice). All data is synthetic.

**Everything is in the repo:** the scripts that generate all the synthetic data (deterministic, so every install has the same numbers), the six policy and contract documents (Markdown sources and PDFs), semantic views, agent definitions, the app, and the demo scripts. Nothing to download or request apart from the voice model.

## What you need

- A Snowflake account where you have **ACCOUNTADMIN**, with Cortex available (cross-region inference on if your region lacks the models).
- [Snowflake CLI](https://docs.snowflake.com/developer-guide/snowflake-cli/installation/installation) 3.27 or later, with a connection for that account in `~/.snowflake/connections.toml`.
- [uv](https://docs.astral.sh/uv/) (`brew install uv`), used to run the document loader. Or `pip install snowflake-connector-python pymupdf`.
- **For voice:** `openai-gpt-live-1` enabled on the account. It is in Private Preview: see [Voice model access](#voice-model-access-private-preview) below. Without it everything deploys and works with **typed** questions; add voice later with one command.

## Deploy (about 10 minutes)

```bash
git clone https://github.com/sfc-gh-jrag/boardroom-voice-agent.git
cd boardroom-voice-agent
cp config.example.env config.env      # set SNOWFLAKE_CONNECTION; change the names if you like
./deploy.sh
```

`deploy.sh` does, in order:

1. Writes `.build/`, a copy of the project with your names from `config.env`.
2. Builds the Provider and Payer data, semantic views and Cortex Agents (`snowflake/setup.sql`, `setup_payer.sql`).
3. Creates the demo clock and the `REFRESH_DEMO_DATA` procedure.
4. Grants the voice model (skipped with a warning if the account doesn't have it).
5. Loads the six policy and contract PDFs, builds two Cortex Search services, and gives each agent a document search tool.
6. Moves the demo data to today.
7. Deploys the app and prints its URL.

It is safe to run again. After a code change, `./deploy.sh --app-only` redeploys just the app.

Open the URL and sign in with a user that has the role from `config.env` (the deploying user gets it automatically; grant it to anyone else who presents).

**Turn on voice later:** once the account has `openai-gpt-live-1`, run `snow sql -c <connection> -f .build/snowflake/voice_grants.sql`.

### No-admin deploy (Snowhouse, or any account where you can't use ACCOUNTADMIN)

Like the Member Decision Lab Snowhouse target: everything goes into schemas you create in a shared database, owned by your own role, on an existing warehouse. Nothing is created at account level (no role, warehouse, database or grants).

```bash
cp config.snowhouse.example.env config.snowhouse.env   # set SCHEMA_PREFIX to your own, e.g. ABC_SNOWY
CONFIG=config.snowhouse.env ./deploy.sh
```

- Creates `TEMP.<PREFIX>_OPS`, `TEMP.<PREFIX>_PAYER` and `TEMP.<PREFIX>_DOCS`; the app is `TEMP.<PREFIX>_OPS.SNOWY_EXEC_ROOM`.
- Your role (`SALES_ENGINEER` on Snowhouse) needs to be able to create schemas in the database; deploy.sh checks first.
- Voice uses the account's existing AI Gateway access (on Snowhouse, `PUBLIC` has USAGE on gateway `SNOWFLAKE`).
- If the connection signs in through a browser (OAuth), run deploy.sh from your own terminal so the sign-in window can open.
- `LOW_COST=yes`: no background compute besides the app. Refresh data is hidden and turned off on the server, the warehouse keep-alive is off, and search indexing is suspended once the documents are loaded (search still answers). The data stays at the date of the deploy.
- `SHARE_WITH_ROLE=PUBLIC`: grants USAGE on the app and its schema (and on the database when your role can).
- `ROUTING=agent`: every data question goes to the Cortex Agent, with no live SQL fast path, chart engine or storyline tiles. Answers are more considered but take about 15-20 s instead of about 2 s. Action items, wrap-up and opening cited documents work as before. Leave it unset for the default mixed routing.
- Remove it with `CONFIG=config.snowhouse.env ./teardown.sh`: it drops only those three schemas.

## Voice model access (Private Preview)

**Status as of 2026-12-15, when this project was built:** `openai-gpt-live-1` is in **Private Preview**. It is not in the public Snowflake documentation, and accounts must be enabled one by one. A public-preview launch is being tracked internally; check the status before you rely on this section. It runs on Azure US, so the account needs cross-region inference.

How to get an account enabled (the same route for a customer account and an SE demo account):

1. **File a request in go/prpr-tracker** for `openai-gpt-live-1`, one request per account, with **cross-region inference set to Yes**. Include the account locator, organization and region.
   - **Customer account:** the customer must have accepted the Preview Terms. Legal approves the request in the tracker. Questions about a customer's preview terms go to product-legal@snowflake.com, with the latest Order Form and MSA.
   - **SE demo account:** internal requests can stay in "Open". If yours stalls, post the tracker request ID and the account locator in #feat-cortex-llm and tag the Cortex team.
2. **When the request shows Enabled**, set up the account as ACCOUNTADMIN:
   ```sql
   ALTER ACCOUNT SET CORTEX_ENABLED_CROSS_REGION = 'ANY_REGION';  -- account-wide: applies to every model
   CALL SNOWFLAKE.MODELS.CORTEX_BASE_MODELS_REFRESH();
   SHOW MODELS LIKE '%GPT-LIVE%';                                 -- should list OPENAI-GPT-LIVE-1
   ```
   Then run `snow sql -c <connection> -f .build/snowflake/voice_grants.sql` (or rerun `./deploy.sh`).
3. **Check it:** `SNOWFLAKE_CONNECTION=<conn> SNOWFLAKE_ACCOUNT_URL=https://<account>.snowflakecomputing.com python3 tools/probe_auth.py`. A 400 on the `gateway:` line means enabled; a 403 (`model "openai-gpt-live-1" is not available for this account`) means the enablement step isn't done yet, even if `SHOW MODELS` lists the model.

`ANY_REGION` can route other models' requests outside the account's region. Check data-residency requirements before you set it on a customer account.

## Before each demo

1. **Settings > Refresh data**: moves every date to today, so "this week" is this week. The numbers and stories stay the same.
2. **Settings > Reset demo**: clears action items and the transcript from earlier runs.
3. Pick the room (Provider or Payer), click **Start voice**, and say "Hey Snowy".

## The 5-minute demo: six questions per room

The app's **sample questions** panel lists exactly these six questions per room (click one to ask it), with the expected answer next to each. Click **Pop out** in that panel to open the questions in their own window: keep it on your laptop, share only the app window, and click a question there to ask it in the app.

**Payer**

| # | Shows | Say |
|---|---|---|
| 1 | Analytics | Show me Medicare Advantage MLR on the screen |
| 2 | Change the screen | Can you show bar graphs by region, and just focus on the latest quarter |
| 3 | Dig deeper | Show weekly GLP-1 claims by provider group in the South as a line chart for the last 12 weeks |
| 4 | Document | Does Pinecrest meet the review trigger in our GLP-1 policy? *(tap the source chip to open the page)* |
| 5 | Action | Snowy, assign the CMO a GLP-1 step therapy and prior auth review for Pinecrest by next Wednesday |
| 6 | Wrap-up | Snowy, wrap up |

**Provider**

| # | Shows | Say |
|---|---|---|
| 1 | Analytics | Hey Snowy, what should we worry about today? |
| 2 | Change the screen | Show ED boarding on the screen, split by campuses |
| 3 | Dig deeper | Which payers are the SNF placement delays at West tied to? Show it as a pie chart |
| 4 | Document | Under our placement policy, what status is West in, given how many discharges were held up waiting for a post-acute bed this week? |
| 5 | Action | Snowy, assign the COO a West discharge-before-noon recovery plan by Friday |
| 6 | Wrap-up | Snowy, wrap up the meeting |

The full 9-minute stories, expected answers and recovery lines are in [docs/DEMO_NARRATIVES.md](docs/DEMO_NARRATIVES.md). How the synthetic data is shaped: [docs/DEMO_DATA_STORY.md](docs/DEMO_DATA_STORY.md).

## How it works

- **Voice:** the browser talks to `openai-gpt-live-1` over WebRTC through the AI Gateway. The voice model has no data of its own: every figure comes from a Snowflake lookup made for that question.
- **Fast path (under 2 s):** chart changes ("by region", "monthly bars", "last 30 days") and single-metric questions are answered by live SQL on the daily metric table.
- **Cortex Agent (15–25 s):** anything needing reasoning, other tables or documents goes to the room's agent (Cortex Analyst over the semantic view, Data to Chart, Cortex Search over the documents). A chart request the fast path can't make is handed to the agent too.
- **Documents:** answers cite the policy or contract page; tapping the source chip, or saying "open the document", shows the page with the cited lines highlighted.
- **Typed fallback:** the keyboard button sends the same questions without voice.

## Project layout

| Path | What |
|---|---|
| `deploy.sh`, `teardown.sh`, `config.example.env` | Deploy, remove, configure |
| `app/` | The app: Node/TypeScript server (`server/src`), browser UI (`web/`), `app.yml` for Snowflake App Runtime |
| `snowflake/` | Data, semantic views, agents, grants, demo-date refresh |
| `documents/` | Policy and contract sources (`src/*.md`), PDFs, loader and search setup |
| `tools/probe_auth.py` | Checks whether the voice model is enabled (400 = enabled, 403 = not yet) |
| `docs/` | Demo narratives, data story, talk tracks |

## Troubleshooting

| Symptom | Fix |
|---|---|
| `Connection ... failed` | Check the connection name in `config.env` against `snow connection list`. |
| Voice button does nothing / 403 in the browser console | The voice model isn't enabled. Check with `SNOWFLAKE_CONNECTION=<conn> SNOWFLAKE_ACCOUNT_URL=https://<account>.snowflakecomputing.com python3 tools/probe_auth.py`. Typed questions still work. |
| "This week" looks stale | Settings > Refresh data, or `CALL <DATABASE>.OPS.REFRESH_DEMO_DATA('')`. |
| App logs | `cd .build/app && snow app events -c <conn> --role <ROLE> --type log --since 1h --last 500` |
| A presenter can't open the app | Grant them the role: `GRANT ROLE <ROLE> TO USER <name>`. |

## Remove

```bash
./teardown.sh     # drops the database (data, agents, app), warehouse and role from config.env
```

## License

Apache-2.0. Based on the gpt-live-agents-showcase sample app.
