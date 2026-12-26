# Blasto Integrations

Send webhooks from GitHub, Slack, PagerDuty, Sentry, Linear or your own tools to your own HTTP receiver or Blasto Core. Each one becomes an alert, a bug report or a feature request with a consistent severity and deduplication key.

The adapters are written in the [Blasto programming language](https://github.com/blastoinc/blasto) and compiled to WebAssembly. Run them on Cloudflare Workers or in Docker.

For setup instructions and payload formats, see the [Blasto intake guide](https://blasto.dev/blasto/intake/) or its [Spanish edition](https://blasto.dev/es/blasto/intake/).

## Endpoints

| Request | What it reads | Where it goes |
| --- | --- | --- |
| `POST /webhooks/github` | Issues, failed workflows and deployments, security alerts | Bugs, feature requests or alerts |
| `POST /webhooks/slack` | Messages and slash commands | Alerts, bugs or feature requests |
| `POST /webhooks/pagerduty` | V3 incident events | Alerts |
| `POST /webhooks/sentry` | Issues, errors, issue alerts and metric alerts | Bugs or alerts |
| `POST /webhooks/linear` | Issue creates and updates | Bugs or feature requests |
| `POST /webhooks/generic` | Any JSON alert or report | Alerts, bugs or feature requests |
| `GET /health` | Nothing | Returns `{"ok":true,"service":"blasto-integrations"}` |

## Choose a destination

**Standalone mode takes precedence.** Set `BLASTO_RECEIVER_URL` to a non-empty HTTP or HTTPS base URL without credentials, query or fragment. Even if Core is configured, an invalid receiver URL returns `503 intake_not_configured` without contacting Core. Set `BLASTO_RECEIVER_TOKEN` to send `Authorization: Bearer <token>`. Leave it empty or unset to omit the header. The Core token is never sent to a standalone receiver.

**Blasto Core mode** applies when `BLASTO_RECEIVER_URL` is empty or unset. Set both `BLASTO_CORE_URL` and `BLASTO_INTAKE_TOKEN`.

Both modes POST the same normalized JSON to `/api/intake/alerts`, `/api/intake/bugs` and `/api/intake/feature-requests`. The bridge strips trailing slashes from the base and preserves path prefixes. For example, an alert with base `https://receiver.example.com/hooks/` goes to `https://receiver.example.com/hooks/api/intake/alerts`. Return a 2xx status to accept a report. Redirects are rejected.

## Settings

Set only one destination and the signing secret for each sender you actually connect. A standalone receiver with one signed sender normally needs two variables (its URL and the sender secret); a Core destination needs three (Core URL, intake token and sender secret). Add a standalone receiver token only if your receiver requires authentication. Port and timeout already have defaults. Keep unsigned webhooks disabled.

<details>
<summary>Full environment variable reference</summary>

| Variable | Purpose |
| --- | --- |
| `BLASTO_RECEIVER_URL` | Base URL for standalone mode. |
| `BLASTO_RECEIVER_TOKEN` | Optional standalone Bearer token. |
| `BLASTO_CORE_URL` | Address of your Blasto Core, such as `https://core.example.com`. Required for Core. |
| `BLASTO_INTAKE_TOKEN` | Token sent to Core as `Authorization: Bearer`. Required for Core. |
| `GITHUB_WEBHOOK_SECRET` | Secret from the GitHub webhook form. |
| `SLACK_SIGNING_SECRET` | Signing secret from your Slack app's Basic Information page. |
| `PAGERDUTY_WEBHOOK_SECRET` | Secret PagerDuty shows when you create a V3 webhook subscription. |
| `SENTRY_CLIENT_SECRET` | Client secret of your Sentry integration. |
| `LINEAR_WEBHOOK_SECRET` | Signing secret from the Linear webhook page. |
| `GENERIC_WEBHOOK_SECRET` | A long random value you choose for `/webhooks/generic`. |
| `ALLOW_UNSIGNED_WEBHOOKS` | Set to `true` to accept webhooks that have no secret configured. Use this only on a private network or for local tests. |
| `BLASTO_INTAKE_TIMEOUT_MS` | How long to wait for the receiver. The default is `10000`. |
| `PORT` | Docker and Node only. The default is `8787`. |

</details>

Set a secret for each sender you use. By default, an endpoint without a secret returns `503`. Enabling `ALLOW_UNSIGNED_WEBHOOKS` lets anyone who can reach that endpoint send reports with your token.

## Run on Cloudflare Workers

You need Node 22 and a Cloudflare account. The compiled program is in this repository, so you do not need the Blasto compiler.

```sh
git clone https://github.com/blastoinc/integrations.git
cd integrations
npx wrangler deploy
npx wrangler secret put BLASTO_RECEIVER_URL
# Optional for receivers that require authentication
npx wrangler secret put BLASTO_RECEIVER_TOKEN
npx wrangler secret put GITHUB_WEBHOOK_SECRET
```

Enter the standalone base URL at the first secret prompt. For Core, skip both receiver commands and run `npx wrangler secret put BLASTO_CORE_URL` and `npx wrangler secret put BLASTO_INTAKE_TOKEN`.

Add the secrets for your other senders the same way. Keep the `fetch_redirect_error` flag in `wrangler.toml`. Without it, forwarding fails.

## Run with Docker or Node 22

Create a local `.env` file. This standalone example accepts signed generic webhooks and sends reports without outbound authentication. Replace the example values and keep the file private.

```dotenv
BLASTO_RECEIVER_URL=https://receiver.example.com/hooks
GENERIC_WEBHOOK_SECRET=replace-with-a-long-random-secret
```

Add `BLASTO_RECEIVER_TOKEN` if the destination requires it. For Core, replace the receiver settings with the two Core settings above. Run `node --env-file=.env src/server.mjs` or start Docker with the same file.

```sh
docker build -t blasto-integrations .
docker run --rm -p 8787:8787 --env-file .env blasto-integrations
curl http://localhost:8787/health
```

The build downloads Blasto 0.8.0, verifies its checksum, runs the tests and compiles the adapters. The container runs as a non-root user. Put it behind a proxy that provides HTTPS.

## Connect a sender

### GitHub

Add a webhook with the content type `application/json`. Choose **Issues**, **Workflow runs**, **Deployment statuses** and any security alerts you want.

- An issue is sent when it gets a type label such as `bug`, `feature-request` or `enhancement`.
- A new issue without one is sent only if its issue type or title says what it is, such as `[Bug] Save fails`.
- Closed issues and issues labeled `wontfix`, `duplicate`, `invalid` or `spam` are skipped.

### Slack

Use `/webhooks/slack` as both the Events API request URL and the slash command URL. Start the text with a report word. You can add a severity before the colon.

```text
/blasto bug high: Saving a draft clears the title
@Blasto alert: Checkout is down
@Blasto feature request: Dark mode
```

Commands named `/bug`, `/feature` and `/alert` do not need the report word. Slack waits three seconds for an answer to a command, so a slow receiver can show a timeout even when the report arrives.

### PagerDuty

Create a V3 webhook subscription for incident events. Priority sets the severity, from `P1` as critical to `P5` as info. Incidents without a priority use their urgency.

### Sentry

Create an internal integration, set its webhook URL and turn on **Alert Rule Action**. Select the issue or error webhooks you want. Issues and errors become bug reports with a stack trace. Alert rules become alerts.

### Linear

Create a webhook for **Issues**. Labels such as `Bug` or `Feature` choose the endpoint. Without one, urgent and high priority issues become bugs and the rest become feature requests.

### Anything else

Send JSON with a `title`. Set `type` to `alert`, `bug` or `feature_request`.

```sh
curl https://hooks.example.com/webhooks/generic \
  -H "Content-Type: application/json" \
  -H "X-Blasto-Webhook-Secret: $GENERIC_WEBHOOK_SECRET" \
  -d '{"type":"alert","title":"Disk almost full","severity":"warning","service":"database","dedup_key":"db-disk"}'
```

Add a `source` such as `datadog` to name the sender. It starts the deduplication key, so two senders can use the same ID.

You can sign the body instead. Send `X-Blasto-Signature-256: sha256=<hex HMAC-SHA256 of the body>`. Prometheus Alertmanager and Grafana webhook payloads work without changes to their JSON.

## Responses

| Status | Meaning |
| --- | --- |
| `200` | The receiver accepted the report, or the event did not need one. `forwarded` tells you which. |
| `400` | The payload is not valid or has no title. |
| `401` | The signature is missing or wrong. |
| `413` | The body is larger than 512 KiB. |
| `502`, `504` | The receiver refused the report, could not be reached or took too long. |
| `503` | A required setting is missing or the destination is invalid. |

Severity is always `critical`, `high`, `medium`, `low` or `info`. The [BlastoSpec](spec/integrations.blastospec) lists every field.

## Develop

Install [Blasto 0.8.0](https://github.com/blastoinc/blasto/releases/tag/v0.8.0), Rust with the `wasm32-wasip1` target and Node 22. Follow the commands in [CLAUDE.md](CLAUDE.md#check-and-build).

To publish the image, a maintainer pushes a tag such as `v1.0.0` or runs the **Docker image** workflow. It needs the repository secrets `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN`.

## License

Blasto Integrations uses the [MIT License](LICENSE).
