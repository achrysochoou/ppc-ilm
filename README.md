# PPC ILM Scenario 1 pilot

This repository runs a Scenario 1 policy and action-planning API alongside the Syncope, OpenLDAP and Keycloak development stack. It processes all 12 supplied cases. It does not yet execute plans against Syncope, LDAP, Keycloak, Entra, SAP or Grafana. Live provisioning, notifications, session revocation and PIM integration remain unimplemented.

## Run the functional pilot

Requires Node.js 24 or later. No npm packages need installing.

```powershell
node scripts/setup-env.js
npm test
docker compose --env-file .env.local up -d --wait db keycloak
npm run ledger:setup
# Configure DL_BASE_URL in .env.local to the running ledger backend first.
npm run pilot
npm start
```

`npm run pilot` starts a temporary authenticated API on a free loopback port,
submits the sanitized Scenario 1 batch over HTTP, then shuts that API down. It
obtains a service-account access token from Keycloak first. Start Keycloak and
PostgreSQL before running it. It does not send case traffic to the deployed ILM
container; its temporary API validates the token against the same realm's keys.
`npm test` uses isolated signing-key/token-server fixtures and needs no Docker.
Request/response summaries appear in the terminal. One batch containing 12 cases
produces one ILM HTTP request/response pair plus the per-case DL calls. The target
execution simulation still runs locally without provisioning API calls.

The default pilot also sends every case result to the configured DL. Set
`DL_BASE_URL` to the reachable backend (for the optional local overlay,
`http://127.0.0.1:3000`) and generate the signing key with `npm run ledger:setup`.
It attempts all 12 cases, verifies each read-back, and exits nonzero if any case
was not stored. It never silently substitutes a mock DL. For an explicit
Keycloak-authenticated run without ledger delivery, use `npm run pilot:local`.

Each invocation has a fresh batch ID, so repeated executions produce distinct
result records. Retries for an existing execution reuse its stored document and
DID. One ILM batch request produces 12 per-case DL create operations (plus read
checks), including denied, invalid and human-review outcomes. Logs include the
outgoing DL request/response metadata correlated by ledger event ID.

The pilot creates four ignored local artifacts:

- `runtime/scenario1-results.json`: synthetic historical-evidence replay and decision/state comparisons for all 12 cases. Expected answers are used only by the evaluation harness after processing.
- `runtime/scenario1-simulation.json`: action execution against in-memory target doubles, including injected partial failure and compensation. These model accounts, access, sessions and grant expiry; they are not real services.
- `runtime/scenario1-http.jsonl`: structured HTTP request/response summaries,
  replaced on every pilot run. Full payloads and credentials are excluded.
- `runtime/scenario1-ledger-results.json`: one delivery outcome and receipt per
  case, plus the run's batch ID. Local-only runs overwrite this file with explicit
  `skipped` outcomes. Failed deliveries remain queued in `runtime/pilot.sqlite`;
  use that database with `npm run ledger:worker` to retry them.

Local-only runs are still audited and queued locally. Explicitly pointing a retry
worker at `runtime/pilot.sqlite` can deliver those records later.

The supplied data directory is not modified. Runtime output and secrets are ignored by Git.

## API

The API listens on http://127.0.0.1:8000. All routes except readiness require
`Authorization: Bearer <Keycloak access_token>`. Static `ILM_API_TOKEN` values are
no longer accepted. The pilot realm is `ppc-pilot`, with resource client `ilm-api`
and confidential service-account client `ilm-pilot`. The generated client secret
is held in ignored `.env.local`, not in the realm JSON.

ILM verifies RS256 signatures using Keycloak's JWKS, exact issuer, audience
`ilm-api`, expiry, not-before and issued-at timestamps. Keys are cached for five
minutes, with a rate-limited refresh for new signing keys. Invalid/missing tokens
return 401; insufficient roles return 403; unavailable signing keys return 503.
Only client roles in `resource_access.ilm-api.roles` authorize access:

| Role | Permission |
|---|---|
| `ilm-submit` | POST case batches |
| `ilm-read` | GET batch results |
| `ilm-audit-read` | GET batch audit records |

The pilot service account has all three roles. `GET /health/ready` remains public
and reports process readiness, not Keycloak availability. Tokens and client
secrets are excluded from request logs. The pilot requests one short-lived token
per run using `client_credentials`; it never uses administrator credentials.

After starting the ILM and Keycloak containers, run `npm run check:auth` to verify
real service-account token issuance, the three mapped roles, and the deployed
API's authentication behavior. It makes no case or identity changes. Set
`ILM_BASE_URL` if testing an ILM address other than `http://127.0.0.1:8000`.

For token errors before the pilot starts, run `npm run check:keycloak`. It checks
only Keycloak, prints effective non-secret settings, and distinguishes connection
failures, a missing realm (404), rejected client credentials (401/invalid_client),
disabled service accounts and unexpected responses. It never prints tokens,
client secrets or unfiltered provider error descriptions.

Host-run commands need the published host port in `KEYCLOAK_ISSUER`, matching
`KEYCLOAK_PUBLIC_URL` and `KEYCLOAK_HTTP_PORT`. Use the Docker service name only
from another container. An existing `ppc-pilot` realm is not reimported when you
restart Keycloak or generate a new `.env.local`: compare the `ilm-pilot` client's
secret under its Credentials tab with `ILM_PILOT_CLIENT_SECRET`, and confirm
Service accounts roles is enabled. Do not delete database volumes to fix a secret
mismatch. The repository requires Node.js 24 or later.

```powershell
$pilot = Get-Content -Raw data/RECITALS_PPC_PoC_Package/recitals_scenario1_compact_normalized_dataset.json
$config = @{}
Get-Content .env.local | ForEach-Object {
  if ($_ -match '^([^#=]+)=(.*)$') { $config[$matches[1]] = $matches[2] }
}
$auth = Invoke-RestMethod -Method Post -Uri "$($config.KEYCLOAK_ISSUER)/protocol/openid-connect/token" -Body @{
  grant_type = 'client_credentials'
  client_id = $config.ILM_PILOT_CLIENT_ID
  client_secret = $config.ILM_PILOT_CLIENT_SECRET
}
$headers = @{
  Authorization = "Bearer $($auth.access_token)"
  'Idempotency-Key' = ($pilot | ConvertFrom-Json).batch_id
}
Invoke-RestMethod -Method Post -Uri http://localhost:8000/api/v1/identity-lifecycle/cases/batch -Headers $headers -ContentType application/json -Body $pilot
```

Default `plan` mode computes actions without changing targets. Future-effective cases are marked `scheduled`; this is a planning status, not a background job. `?as_of=<timezone-qualified timestamp>` supplies a reproducible planning clock. `?mode=replay` requires both `synthetic: true` and `ILM_ALLOW_REPLAY=true` on the server. Replay evaluates supplied historical execution evidence: `completed` in replay does not assert live changes or target readback.

- Results: `GET /api/v1/identity-lifecycle/batches/{batch_id}`
- Audit: `GET /api/v1/identity-lifecycle/batches/{batch_id}/audit`
- Readiness: `GET /health/ready`

Batches contain 1-50 cases and are limited to 1 MiB. Identical batch IDs and payloads return the original result; reuse with different content/options returns 409. Invalid structure returns 400 without partial storage. Business-policy rejection is a per-case result. SQLite persists results and audit entries in one transaction. Changing evaluation labels does not change batch identity.

## Request and response logs

The API writes one JSON line for request receipt and another for response completion
or disconnection. `X-Request-ID` is returned to the caller and included in both
records; safe IDs supplied by callers are preserved. Response logs contain the
route template, HTTP status, elapsed milliseconds, byte counts, a SHA-256 batch
reference and case/record counts. Rejected requests and storage failures are logged
too. Successful readiness probes are excluded unless `ILM_LOG_HEALTH=true`.

Logging uses an explicit metadata allowlist: raw bodies, headers, query strings,
identity attributes, passwords, tokens, expected answers and raw exception messages
are excluded. These are operational summaries, not full request/response archives.
Lifecycle decisions remain in the separate SQLite audit store.

The writer queues at most `ILM_LOG_QUEUE_BYTES` bytes (default 1 MiB). A slow sink
causes excess records to be dropped, followed by a `logging.dropped` count when it
catches up. Logging does not block requests awaiting delivery. Sink failures are
counted and reported to stderr at most once per minute. This is best-effort
operational logging, not a guaranteed-delivery compliance journal. Shutdown drains
the queue with a ten-second deadline.

Docker's local logging driver retains five files of up to 10 MiB each for the ILM
container, rotating automatically. This is size-based retention, not a time-based
archive. View records with:

```powershell
docker compose --env-file .env.local logs --tail 100 -f ilm
```

When using `npm start`, output goes to the terminal; the process supervisor or
collector must provide rotation. SQLite audit retention is independent and has
not been changed. Live external connector calls are still unimplemented, so their
outbound request/response logging is not yet present.

## Policy behavior

Policies and birthright profiles are operator-owned in `ilm/engine.js`, never loaded from submitted reference data or policy conclusions. The processor removes `ground_truth`, `expected_recitals`, `expected_batch_result` and `policy_evaluation` before evaluation and persistence.

Checks cover lifecycle source authority, mandatory fields, approvals, contractor expiry, duplicate matches, Finance segregation of duties, time-bound employee PIM eligibility, old-access removal, access-review revocation and leaver account/session/access actions. Security exceptions produce recommendations for PPC SOC/IAM review with `automatic_execution: false`. Severity uses `medium` in place of the dataset's non-severity value `extended`.

Approval records and current access are trusted synthetic context; source strings do not authenticate real HR or ServiceNow events. The processor is a functional pilot, not a production governance engine or threat detector.

## Docker stack

Keycloak imports `keycloak/ppc-pilot-realm.json` at startup. Its secret placeholder
is resolved from the container environment. Existing realms are skipped on
startup: if `ppc-pilot` already exists, review and apply client, mapper, role and
service-account changes through the Keycloak admin console; startup does not
overwrite existing realm configuration or rotate an existing client secret.

The canonical local issuer is `http://localhost:8080/realms/ppc-pilot`. Host tools
fetch keys there; the ILM container fetches keys through the private
`http://keycloak:8080/.../certs` address while checking the same canonical issuer.
Do not set the issuer to the Docker hostname just to make network access work.
For a VM, use its actual Keycloak public URL in `KEYCLOAK_PUBLIC_URL` and the
matching realm issuer in `KEYCLOAK_ISSUER`. Use HTTPS, production Keycloak startup
and `sslRequired=external` or `all` outside the isolated local development setup.
The imported realm deliberately allows HTTP for this local pilot.

If host port 8080 is occupied, set `KEYCLOAK_HTTP_PORT` to an available port and
update both `KEYCLOAK_PUBLIC_URL` and `KEYCLOAK_ISSUER` in `.env.local` to match.
The container continues to use port 8080 internally.

```powershell
node scripts/setup-env.js
docker compose --env-file .env.local config --quiet
docker compose --env-file .env.local up -d --build --wait
```

Ports bind to localhost. PostgreSQL readiness gates Syncope and Keycloak startup. PostgreSQL, LDAP, ZooKeeper and ILM results use persistent volumes. ZooKeeper, Mailpit and Adminer have explicit version tags. Secrets are generated into ignored `.env.local`; fresh database initialization reads passwords from the environment.

PostgreSQL is available only on the Docker network as `db:5432`; it does not bind
a host port. Adminer and the identity services can access it internally without
conflicting with other databases running on the VM or development machine.

Existing initialized volumes retain their passwords: changing environment values does not rotate database or LDAP credentials. Preserve volumes and provide matching credentials or perform a deliberate migration. Do not use `down -v` against data you need. Database initialization scripts run only for a fresh data directory.

| Service | Local URL |
|---|---|
| ILM | http://localhost:8000/health/ready |
| Keycloak | http://localhost:8080 |
| Syncope Core | http://localhost:18080/syncope |
| Syncope Console | http://localhost:28080/syncope-console |
| Syncope Enduser | http://localhost:38080/syncope-enduser |
| Mailpit | http://localhost:8025 |
| Adminer | http://localhost:8081 |
| phpLDAPadmin | https://localhost:6443 |

Keycloak remains in development mode. Syncope retains its image's bootstrap admin defaults until changed; ZooKeeper discovery has no configured authentication. Use this stack as an isolated local pilot. Syncope WA and SRA are not deployed.

## Distributed ledger integration

The RECITALS ledger repository at commit
`0a0c5cc97b5b712cc448aff73db7fc3304a54b95` exposes DID storage, not a general
audit-log contract. ILM uses its actual `POST /did/createDIDDataStruct` and
`GET /did/getDID/:did` interfaces to anchor audit commitments. This is a pilot
compatibility extension in DID metadata; agree this representation with the DL
team before using it as a long-term audit contract.

Each new lifecycle audit entry creates an outbox entry in the same SQLite
transaction. The ledger receives a stable random event ID, processing mode,
record timestamp, case-result summary and salted SHA-256 hash. Names, person IDs, batch IDs,
entitlements, evaluation labels and full request/response bodies stay off-ledger.
`plan` and `replay` remain explicitly labeled; anchoring a replay does not prove
real provisioning. Historical audit entries are backfilled when the worker starts.

Every new record now includes a result summary inside the signed
`Metadata.ILMAudit` object, with schema `ilm-case-result/v1`:

```json
{
  "case_id": "S1-JOINER-001",
  "decision": "approve_and_provision",
  "final_state": "completed",
  "severity": "informational",
  "mode": "replay",
  "automatic_execution": false
}
```

The summary is stored on the DL, not just its hash. The full audit hash still
links to the private detailed record. Only synthetic/pseudonymous case IDs should
be used. Expected answers, identity attributes and raw input payloads are excluded.
Existing signed hash-only anchors remain unchanged; new pilot executions receive
new result-bearing records rather than overwriting ledger history.

A separate worker signs commitments with a persistent secp256k1 private key. It
persists the signed DID document before sending, retries with backoff, reclaims
expired delivery leases and reuses the same DID after a lost response or restart.
Delivery is `anchored` only after a matching, signature-verified read-back.
Conflicting records or local audit hash mismatches become `blocked`, requiring
investigation; they are never overwritten automatically.

`GET /api/v1/identity-lifecycle/batches/{batch_id}/ledger` requires
`ilm-audit-read` and returns delivery state, attempts, safe error codes, audit ID,
commitment, verification nonce and receipt. Authorized reviewers can correlate
the audit ID with `/audit` and recompute
`SHA256(canonical({nonce, audit}))`. Canonicalization recursively sorts object
keys and preserves array order. Keep the nonce with the private ILM audit data.

The receipt is a DID read-back receipt, **not** a Fabric transaction ID or block
confirmation proof; upstream does not expose those. Its DID signature covers only
action/time. ILM therefore adds `Metadata.ILMAuditSignature` covering the entire
commitment and DID. Upstream DID routes currently have no bearer-token middleware
and include update/delete operations with incomplete authorization checks. Keep
the backend private; ILM does not send its Keycloak token to unprotected DID routes.
This integration does not make those upstream authorization gaps disappear.

### Same-VM deployment

1. Check out the DL repository locally at the inspected commit:

   ```powershell
   git clone https://github.com/RECITALS-project/RECITALS-distributed-ledger.git .external/recitals-distributed-ledger
   git -C .external/recitals-distributed-ledger checkout 0a0c5cc97b5b712cc448aff73db7fc3304a54b95
   npm run ledger:setup
   ```

2. Obtain the running Fabric network and generated credentials from the DL team,
   or provision an isolated network following their repository instructions on a
   supported Linux host. `DIDcc` must be deployed on `didchannel`; the upstream
   backend also expects `vcchannel`. Do not run their `scripts/setup.sh` on a
   shared existing Fabric deployment without checking its reset behavior: it calls
   `network.sh down`. ILM's overlay never runs that script.

3. Set `DL_FABRIC_ORG_PATH` in `.env.local` to the generated
   `organizations/peerOrganizations/org1.example.com` directory. Set
   `DL_FABRIC_NETWORK` if its name differs from `fabric_test`. Optional
   `DL_REPO_PATH` selects another checkout. The default private key is
   `runtime/ledger-signing-key.pem`; preserve it and ensure the worker's container
   user can read the bind-mounted file.

4. Start the optional services on the same VM:

   ```powershell
   docker compose --env-file .env.local -f docker-compose.yml -f docker-compose.ledger.yml up -d --build --wait ilm dl-backend ledger-worker
   npm run check:ledger
   ```

The backend joins both the ILM Compose network and the existing Fabric network.
The worker calls `http://dl-backend:3000`. The backend exposes a loopback-only host
port (default 3000, configurable with `DL_HTTP_PORT`) so the host-run pilot can
reach it; `DL_BASE_URL` must match that host port. The worker exposes no host port.
Separate Compose projects must share a Docker network for service names to
resolve. `localhost` inside a container refers to that container.

`npm run check:ledger` submits **one new synthetic plan** to the deployed ILM and
waits up to 120 seconds for its audit commitment to be anchored and read back.
This writes a persistent test commitment to the ledger but executes no identity
changes. `npm run pilot` uses a separate local database and delivers its 12 case
results itself through the same ILM worker/client implementation. Its failures
will not be retried by the Compose worker, which uses the deployed API database.
For a host-run retry worker, configure `ILM_DB=runtime/pilot.sqlite`,
`DL_BASE_URL` and `DL_SIGNING_KEY_FILE`, then run `npm run ledger:worker`.

`npm test` includes HTTP-contract tests with signature checks, lost-response
recovery, restart recovery, leases, local tampering, privacy and atomic enqueueing.
Those tests use a ledger fixture and do not claim Fabric consensus verification.
With the DL checkout present, `npm run check:ledger:contract` also runs the actual
upstream DID create/read transactions against an in-memory Fabric state interface,
substituting only imports, decorators and the contract base class. This verifies
signature and metadata compatibility, not a deployed peer or consensus network.
The base Compose stack works without a ledger network; commitments remain pending
until a worker is enabled. Outbox and audit retention are not automatically pruned.

## Remaining live integrations

Agree on local equivalents for dataset targets: LDAP groups cannot implement Entra PIM or SAP authorization semantics. Configure and verify a Syncope LDAP resource with user/group mappings, Keycloak LDAP federation and group mappings, and application clients. Then add a target executor with readback, propagation-failure handling, durable compensation, retry/reconciliation, and effective-date/expiry scheduling. Keycloak session revocation requires its own verified admin integration. Issue live completion only after targets confirm each action.

Official references: [Syncope provisioning](https://syncope.apache.org/docs/4.1/reference-guide.html), [Keycloak containers](https://www.keycloak.org/server/containers), [realm import](https://www.keycloak.org/server/importExport), [Keycloak administration and service accounts](https://www.keycloak.org/docs/latest/server_admin/index.html).
