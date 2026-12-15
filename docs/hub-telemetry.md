# Hub-only Claude Code telemetry

The Hub dashboard records Claude Code usage from `hub@cognerd.ai` on enrolled machines. The collector checks the email and pinned Claude account UUID on each API usage event. It discards records from other or unidentified accounts before saving a local queue or uploading anything. Account switching on a shared machine does not require a different collector.

## What is shared

| Data | Existing ccusage agent | Hub collector |
| --- | --- | --- |
| Usage | Date, machine, project, model, input/output/cache counts, estimated cost, and billing blocks | UTC date and time, enrolled machine, model, input/output/cache counts and estimated cost |
| Identifiers | Configured machine name, hostname, OS, agent version, project paths and session IDs | Administrator-chosen machine label, machine enrollment ID and SHA-256 request ID for retries |
| Activity and plan | Session totals, reasoning effort, activity and model summaries, plan limits and subscription metadata, and sync status | Last upload time. Project names, sessions, reasoning effort, activity heatmaps, billing blocks and plan limits are outside this feed |
| Conversation | The sync payloads send usage metadata. The local effort collector reads transcripts to derive counters | Claude Code sends events to loopback. The collector only queues allowed usage fields and never uploads prompts, responses, tool arguments, paths or raw events |

The collector uses the signed-in event email locally and sends the pinned UUID as an ingestion check. Supabase stores the pinned UUID once and the enrollment key as a hash. Keep the raw enrollment and loopback keys in your secret manager. The collector trusts each enrolled machine and the events emitted by its Claude Code installation. It cannot backfill or attribute old ccusage rows. Coverage starts at enrollment, while Claude Code exports usage to a running collector.

## Optional request details for the local service collector

Apply migration `013_hub_metrics.sql` through Settings → Database. The Efficiency and Sync Health pages can still use daily usage and sync logs without it. Request details and queue snapshots require the local service collector with an existing Hub-filtered SQLite `events` table. Legacy ccusage agents and the dedicated `cc-telemetry-hub` RPC collector do not publish these extras.

On an existing trusted service host, place `agent/claude_telemetry/hub_metrics.py` alongside the local collector. Once per minute, including idle periods, call `publish_metrics(path, client, machine)` with the existing queue path, authenticated service HTTP client rooted at the project's `/rest/v1/`, and registered machine UUID. Handle failures separately from the daily upload and retry on the next tick. Keep the queue tied to a single machine and project. Never distribute service credentials to additional machines for this feature.

Each pass sends up to 500 retained Hub requests, including events already in the filtered queue. Rows contain a stable random UUID, machine, UTC day, model and estimated cost in microdollars. These costs describe the same requests as daily totals. Pending counts each local request once if its daily total or detail still awaits upload. A snapshot can go stale during an outage. Confirm a new snapshot in Sync Health after restarting the collector. Request rows persist until machine deletion or explicit database cleanup.

## Set up a separate Hub dashboard

1. Apply the standard numbered migrations in a fresh Supabase project, then run [`supabase/hub-only.sql`](../supabase/hub-only.sql) once. It refuses a project with registered machines and disables legacy writes. Use this project's database and Auth settings for the Hub dashboard. Leave the existing dashboard on its current project.
2. On an administrator's machine signed in to the Hub account, get the account UUID from Claude Code's user config. This snippet reads only the default config and checks the email before printing the UUID. For a custom configuration, use the matching `.claude.json` path.

   ```sh
   python -c 'import json; from pathlib import Path; from uuid import UUID; a = json.loads((Path.home() / ".claude.json").read_text(encoding="utf-8")).get("oauthAccount", {}); print(UUID(a["accountUuid"])) if a.get("emailAddress", "").strip().lower() == "hub@cognerd.ai" else exit("Sign in to the Hub account first")'
   ```

3. In the Hub SQL Editor, pin that UUID once. Then enrol each machine with its own short label. Give each machine only its returned enrollment key and the Hub project's publishable Supabase key. Keep the dashboard's service key on the server.

   ```sql
   INSERT INTO hub_telemetry.account (account_uuid) VALUES ('<Hub Claude account UUID>');
   SELECT * FROM hub_telemetry.enroll_machine('Hub laptop 01');
   ```

4. Install the agent from this fork. Run `cc-telemetry-hub` on the enrolled machine with `HUB_SUPABASE_URL`, `HUB_SUPABASE_PUBLIC_KEY`, `HUB_MACHINE_KEY`, `HUB_ACCOUNT_UUID`, and `HUB_LOCAL_TOKEN` supplied by your environment or secret manager. Generate `HUB_LOCAL_TOKEN` separately as 32 cryptographically random bytes in hex. Keep the collector running. It acknowledges a batch after the filtered records reach a local durable queue, then retries temporary upload failures.
5. In Claude Code's user `settings.json`, merge the following keys into the existing `env` object. Substitute the local token from the collector. Use the same port if you override it. Coordinate with your administrator if existing managed settings already send Claude Code telemetry elsewhere.

   ```json
   {
     "env": {
       "CLAUDE_CODE_ENABLE_TELEMETRY": "1",
       "OTEL_LOGS_EXPORTER": "otlp",
       "OTEL_METRICS_EXPORTER": "none",
       "OTEL_TRACES_EXPORTER": "none",
       "OTEL_EXPORTER_OTLP_LOGS_PROTOCOL": "http/json",
       "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT": "http://127.0.0.1:4318/v1/logs",
       "OTEL_EXPORTER_OTLP_LOGS_HEADERS": "Authorization=Bearer <local token>",
       "OTEL_METRICS_INCLUDE_ACCOUNT_UUID": "true",
       "OTEL_LOG_USER_PROMPTS": "0",
       "OTEL_LOG_ASSISTANT_RESPONSES": "0",
       "OTEL_LOG_TOOL_DETAILS": "0",
       "OTEL_LOG_TOOL_CONTENT": "0",
       "OTEL_LOG_RAW_API_BODIES": "0"
     }
   }
   ```

6. Start a new signed-in Hub Claude Code session. Confirm a request updates the enrolled machine's daily total. Test a personal login on that same machine and confirm it adds no usage. Use the host's service manager for the collector after the pilot. If a separate legacy agent is still running, disable it on machines where you want to stop legacy collection too.

See [Claude Code monitoring](https://code.claude.com/docs/en/monitoring-usage) for exporter settings and the API request event. This setup covers Claude Code sessions whose exporter is configured on the enrolled host.
