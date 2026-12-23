# TablePilot

TablePilot is a small restaurant reservation app built with TensorPass AI Connect. The guided demo shows a booking being committed, its reply getting lost, and the original receipt coming back on retry.

![TablePilot reservation experience](docs/media/desktop.png)

| Tablet | Mobile |
| --- | --- |
| ![Tablet reservation experience](docs/media/tablet.png) | ![Mobile reservation experience](docs/media/mobile.png) |

Additional captures: [1280 px laptop](docs/media/laptop.png), [1024 px tablet landscape](docs/media/tablet-landscape.png), and [360 px phone](docs/media/small-phone.png).

## Run locally

Requirements: Node.js 24.11.1 or newer in the 24 line (or Node.js 26+), and npm. No account, browser extension, secret, or paid service is needed for the guided demo.

```sh
npm ci
npm run build
npm run lab
```

Open <http://127.0.0.1:4607>. `npm run lab` explicitly enables the controlled post-commit response interruption on loopback. `npm start` starts the application with failure injection disabled. For a persistent local Docker demo, use `docker compose up --build` (published on loopback only).

## Reproduce the signature scenario

1. Select **Guided demo**, then enable **Simulate a lost confirmation**.
2. Choose a time and party size, then use the reservation button and approve the details shown.
3. The server commits the booking and closes the response. The browser reports **Outcome unknown** because it did not receive an authoritative receipt.
4. Choose **Check status**. The session record reveals the original booking and receipt.
5. Choose **Retry same intent**. The server returns the original receipt.
6. Open **Reliability lab**. The real SQLite-backed session view shows two attempts, one replay, one receipt, one active reservation, and one usage unit.

The guided mode uses a deterministic `ProviderSession` through the SDK's actual `runConversation` loop. Its tools read availability, restaurant information and session reservations, and request reservation or cancellation. The SDK approval policy gates every mutation. Guided text and tool choices are scripted; they are not live model responses.

![Reliability lab after interrupted commit and replay](docs/media/reliability.png)

[Watch the 60-second browser walkthrough](docs/media/recovery-walkthrough.webm). It was recorded in a real local browser using the guided provider and synthetic data.

## TensorPass AI Connect

The installed dependency is `@tensorpass/aiconnect` 0.1.26. Both modes use the official SDK conversation loop, ToolSource discovery and execution, streaming callbacks, cancellation signal, and approval policy.

- **Guided demo** needs no credentials and is deterministic.
- **Live AI Connect** obtains a `ProviderSession` from the official client. In a browser without the extension, documented web-account sign-in is available for supported accounts. A configured public site key can enable limited TensorPass free answers where offered. These are optional; no credential is shipped in the repository.
- Live provider execution was not verified in this environment because no account authorization or site key was supplied. The UI identifies this mode and surfaces connection/provider failures. No scripted output is presented as live.

To use TensorPass free answers where available, create a public site key in the [TensorPass site owners' page](https://plan.tensorpass.app/sites), copy `.env.example` to `.env`, and set `PUBLIC_SITE_KEY`. The key is public and is sent to the browser; keep it out of Git so it can be managed or revoked. Both `npm start` and `npm run lab` load `.env`. OpenRouter sign-in does not need a site key, though answers use the account's credits. Guided demo needs neither.

References: [AI Connect client](https://tensorpass.app/docs/reference/core/client), [web accounts](https://tensorpass.app/docs/providers/web-accounts), [site key quickstart](https://tensorpass.app/docs/quickstart/site-key), [SDK repository](https://github.com/tensorpass/aiconnect).

## Architecture

```mermaid
flowchart LR
  Browser[Browser UI and local presentation state]
  SDK[AI Connect runConversation and approval policy]
  Tools[TablePilot ToolSource]
  HTTP[Native Node.js HTTP API]
  Ledger[SQLite ledger and constraints]
  Browser --> SDK --> Tools --> HTTP --> Ledger
  HTTP --> Tools
  Tools --> SDK --> Browser
```

```mermaid
sequenceDiagram
  participant U as Visitor
  participant B as Browser and AI Connect
  participant A as HTTP API
  participant D as SQLite
  U->>B: Ask to reserve
  B->>A: Read availability
  A->>D: Read current session inventory
  B->>U: Present exact action for approval
  U->>B: Approve
  B->>A: Submit approved intent
  A->>D: Write reservation and usage in one transaction
  D-->>A: Commit receipt
  A--xB: Response interrupted after commit
  B->>A: Reconcile or replay same intent
  A->>D: Read committed intent and original receipt
  D-->>B: Original receipt, with no extra usage
```

## Guarantees and boundaries

- SQLite transaction commits the reservation and usage record together. A usage-write failure rolls back the reservation.
- A session-bound intent is idempotent within its authorized session. Replaying a committed intent returns its original receipt and does not consume another unit.
- Each sandbox has its own session, reservation inventory, and three-unit booking quota. A table booked in one sandbox remains available in another.
- Intent identity is explicit. A new approved intent is a new business operation, even when reservation details match.
- Approval, session and sandbox generation checks authorize writes. The server compares the expected generation with the session from the current cookie on approval, reservation, cancellation, and reset. An operation ID by itself is not authorization. Reset revokes the prior session.
- A missing HTTP response is an unknown outcome until status reconciliation or same-intent replay provides an authoritative result. The UI does not automatically retry a write.
- Cancellation releases the table while retaining the original usage record.
- Local fault injection closes the response after commit. It is disabled by default and requires `FAULTS=1`; configuration accepts it only on loopback or in the isolated local Docker demo.

The demo uses one Node.js process and SQLite. It is not a multi-instance deployment design. It has no production identity provider, real restaurant inventory, payments, provider token/cost accounting, or production monitoring. Dashboard event history is bounded/session-scoped. Provider-reported usage is not invented or displayed.

## Quality checks

```sh
npm audit --audit-level=high
npm run check
npm run build
npm test
npm run e2e
npm run lab
docker compose config
docker compose build
```

`npm test` covers SDK tool-loop behavior, approval, provider/tool failures, concurrency, rollback, idempotent replay, session isolation, persistence, request validation, and fault-injection boundaries. Playwright exercises interruption recovery, cancellation, refresh failure, reset, and mobile interaction. Docker uses a named volume; do not remove it to reset a demonstration database.

To recapture the desktop, laptop, tablet, and phone screenshots and the local walkthrough, run `npm run build` followed by `npm run capture`. The capture uses an isolated in-memory database and the guided provider.

## Configuration

| Variable | Default / purpose |
| --- | --- |
| `PORT` | `4607` for `npm run lab`; validated TCP port |
| `BIND` | `127.0.0.1` locally; container binds internally to `0.0.0.0` |
| `DB_PATH` | Local SQLite file; `:memory:` for isolated checks |
| `RATE_LIMIT` | Validated per-session request limit |
| `FAULTS` | Disabled normally; lab entry point explicitly enables the demo interruption |
| `PUBLIC_SITE_KEY` | Optional public TensorPass site key for supported free-answer behavior |

Keep private credentials in local environment configuration. The live account flow stores credentials in the browser origin according to the SDK web-account behavior; only use it with an account and browser profile you choose.

## Engineering notes

- [Node.js version policy](.nvmrc) aligns the local runtime, Docker and CI.
- The modular monolith keeps transport, request validation, reservation ledger, and SDK orchestration small and directly inspectable.
- No ORM, queue, cache, or service split is needed for this single-process demonstration.
- Contributions and review should preserve the transaction invariant and add a regression test for every changed failure boundary.

AI assistance was used during implementation and review. All included behavior and verification claims are based on the repository and commands actually run; live provider claims are explicitly withheld.
