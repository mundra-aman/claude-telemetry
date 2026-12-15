# Vercel deployment

The dashboard uses `api/[...path].ts` as a compatibility adapter so the
Cloudflare-style function modules under `functions/` can run as Vercel
Functions. This fork ports the upstream v0.5.1 dashboard while keeping the
installed agents unchanged.

## Upgrading the web app

1. Before merging, confirm the permitted dashboard accounts are in
   `ALLOWED_EMAILS` for each environment. A missing list blocks sign-in.
   Verify the Supabase sign-in redirects and disable public signup. Keep an
   existing administrator account on the list.
2. Test the preview with an isolated database. Vercel previews allow
   sign-in and sign-out but block dashboard writes, scheduled checks and
   webhook commands. Use a separate test environment for delivery tests.
3. After the production rollout, use Settings → Database to run
   `013_app_settings`. Our migrations 010–012 already cover model costs,
   Fable and deleted machines. Never substitute upstream 010 for them.
   Review existing consumers of direct public API access before applying
   013. It restricts public access to telemetry objects. Take a database
   backup before applying it.
4. Open the production dashboard on its canonical domain. Confirm that
   notifications show recent history, then verify one scheduled check.
   Existing v0.5.1 daemons can request checks every 15 minutes when
   configured and running. Older installations can keep sending usage.
   A dashboard deployment never requests an agent upgrade.

For a web rollback restore the previous Vercel deployment. This does not
reverse database permissions or remove migration 013.

## Project settings

- Repository: `mundra-aman/claude-telemetry`
- Root Directory: `dashboard`
- Framework Preset: Vite
- Build Command: `npm run build`
- Output Directory: `dist`

## Environment variables

Configure these in Vercel for Production, Preview, and Development:

| Variable | Purpose |
| --- | --- |
| `SUPABASE_URL` | Supabase project URL |
| `SUPABASE_SERVICE_KEY` | Supabase `service_role` key |
| `ALLOWED_EMAILS` | Comma-separated dashboard email allowlist |
| `CRON_SECRET` | At least 16 random characters for the optional notification cron |

Never expose `SUPABASE_SERVICE_KEY` as a `VITE_` variable and never commit any
of the values.

## Deploy

```bash
cd dashboard
npm ci
npm run build
npm run typecheck:server
npx vercel --prod
```

After deployment, set the Supabase Auth Site URL and Redirect URL to the
production Vercel URL.

The cron in `vercel.json` runs once daily. If no compatible daemon
is running, use an external scheduler for more frequent checks.
