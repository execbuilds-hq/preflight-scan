# PreFlight scan

Scan your live site after every deploy. [PreFlight](https://preflight.execbuilds.com) looks for leaked API keys, public `.env` and `.git` files, missing security headers, insecure cookies, SEO gaps and slow pages, and tells you what this deploy made worse.

```yaml
- uses: execbuilds-hq/preflight-scan@v1
  with:
    token: ${{ secrets.PREFLIGHT_TOKEN }}
```

**It checks a deploy that is already live.** You hear about a bad deploy within minutes, but the scan doesn't stop it from going out.

The scan is passive: it only requests what a visitor's browser or a search crawler would. [Every request it makes](https://preflight.execbuilds.com/bot).

## Set it up

1. Sign in to [PreFlight](https://preflight.execbuilds.com/dashboard/sites) and add your site. Free covers one.
2. Open the site, go to **Deploys**, and create a deploy token.
3. In your GitHub repository, go to **Settings → Secrets and variables → Actions** and save it as `PREFLIGHT_TOKEN`.
4. Add the step after the one that deploys, or use one of the examples below.

## Vercel

Vercel tells GitHub when a deployment succeeds, for previews too, so check the environment. The file has to be on your default branch to run.

```yaml
# .github/workflows/preflight.yml
name: PreFlight
on:
  repository_dispatch:
    types: [vercel.deployment.success]
permissions: {}
jobs:
  scan:
    if: github.event.client_payload.environment == 'production'
    runs-on: ubuntu-latest
    steps:
      - uses: execbuilds-hq/preflight-scan@v1
        with:
          token: ${{ secrets.PREFLIGHT_TOKEN }}
```

If several Vercel projects deploy from the same repository, this runs for each of them.

## Without GitHub Actions

These start the scan and alert you if something got worse. They can't fail a check. Use the **Webhook URL** from the Deploys tab, and treat it like a password: the token is part of it.

| Host | Where |
|---|---|
| **Netlify** | Project configuration → Notifications → Deploy notifications → **HTTP Post Request**, event **Deploy succeeded** |
| **Railway** | Project → Settings → **Webhooks**, deployment events |
| **Render** | Integrations → **Webhooks**, event `deploy_ended`. Needs Render's Pro plan, and fires for every service in the workspace |
| **Anything else** | `curl -X POST https://preflight.execbuilds.com/api/hooks/deploy -H "Authorization: Bearer $PREFLIGHT_TOKEN"` |

PreFlight skips the previews, failed builds and unfinished deploys these hosts also report.

Lovable and Bolt have no deploy hook that we know of. Use **Rescan now** on the site's page after you publish, or rely on the scheduled check.

## Fail the check (Pro)

```yaml
- uses: execbuilds-hq/preflight-scan@v1
  with:
    token: ${{ secrets.PREFLIGHT_TOKEN }}
    fail-on: high
```

Turn on the **deploy gate** in the site's Deploys tab first. The step then fails when a scan finds a new critical or high problem, and keeps failing on later deploys until the problem is fixed or you accept it on that tab. Problems the site already had when you turned the gate on don't count.

## Inputs

| Input | Default | |
|---|---|---|
| `token` | required | The site's deploy token |
| `fail-on` | `none` | `none`, `high` (high and critical) or `critical` |
| `timeout` | `600` | Seconds to wait for the result |

## Outputs

`grade`, `score`, `new-findings`, `gate` (`passed`, `failed` or `off`) and `report-url`.

## Good to know

- **Timing:** the scan starts about a minute after the call, so the new version is live everywhere. Deploys that land during that minute share one scan.
- **Limits:** Free includes 5 deploy scans a month. Pro includes 10 a day for each site.
- **If PreFlight is down, over its limit or can't reach your site,** the step warns and passes. Only a closed gate or a setup mistake, such as a wrong token, fails it.
- **Public repositories:** the logs and job summary show how many problems there are, not which. The report itself stays private to your workspace unless you share it.
- **The token** can only start scans of its own site and read their results. Replace it any time on the Deploys tab.

No dependencies; the whole action is [`index.mjs`](index.mjs). MIT licensed.
