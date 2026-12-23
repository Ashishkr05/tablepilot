# TablePilot

A reservation can succeed even when the visitor sees a network error. This local AI Connect example lets you interrupt an HTTP response **after** the booking commits, then retry without taking another table or spending another booking unit.

[AI Connect's guidance on interrupted actions](https://github.com/tensorpass/aiconnect#actions-that-must-run-once) motivates the design. TablePilot is an independent example with fictional inventory.

## Run

Use Node.js 24 (24.11.1 or newer) or Node.js 26 or newer, plus npm. `.nvmrc` selects the tested Node.js 24.24.0 release. The CI matrix checks Node.js 24 and 26. In the extracted project directory run

```sh
npm ci
npm run build
npm run lab
```

Open http://127.0.0.1:4607. The lab enables response interruption on loopback only. Use `npm start` to run without the switch. Alternatively run `docker compose up --build` for a loopback-published lab with a persistent volume. The container binds internally to `0.0.0.0`; Compose publishes only to `127.0.0.1`.

## A 60-second review

1. Leave the scripted provider and interruption checkbox selected. Request the 19:00 window table for two. Approve the details in the dialog.
2. The server commits the reservation, starts the HTTP reply, then closes the connection before the receipt arrives. The interface shows an unknown outcome. Missing confirmation cannot establish that the operation failed.
3. Choose **Check status**. Note the receipt prefix, one active booking and one usage unit. Hover over the receipt row for its full ID.
4. Reload the same tab. Choose **Retry same intent**. Compare the receipt and counters. Expect two attempts, one replay, one active booking and one unit.
5. Cancel the table. The seating reopens. Retrying the original intent never resurrects a cancellation. To book again, explicitly choose an available time and request a fresh booking.
6. Try declining approval. No reservation attempt is recorded. Use **New sandbox** to get an independent dinner service. This changes the cookie for every tab of the current browser profile.

## AI Connect

Both modes run the official `@tensorpass/aiconnect` 0.1.26 conversation loop and tool approval rules. The default deterministic ProviderSession asks for availability and a reservation. It does not contact a live model. The SDK invokes real application tools and the API writes to SQLite.

For optional live use, install a compatible AI Wallet, connect a supported test account and authorize the local site. If needed, set PUBLIC_SITE_KEY in a local .env file before starting the lab. Use only a public site key. Never enter provider keys or personal data here. Select **AI Wallet**, connect and enter “Please check availability and book a window table for two at 19:00.” The prompt overrides the selector defaults. Verify the actual time and party size in the approval dialog. Each request is a separate turn. Model text may stream. Server receipts determine outcomes. A live account may incur provider usage. Live wallet behavior has not been verified in this environment.

## Design

- **src/assistant.ts** provides read-only availability and approval-gated booking. Each turn can request at most one booking approval. Time and party size are validated. Model tool IDs are independent from business operations.
- **src/browser.ts** stores the server-issued intent and session generation in sessionStorage before issuing the write. A refresh in that tab preserves the retry key. An unresolved operation blocks a new booking until the same intent is retried or status reconciliation finds its receipt. A retry never asks a model to recreate the operation. A timeout or Stop cannot undo a write already sent. A failed dashboard refresh is reported separately from a confirmed write and leaves the dashboard marked stale.
- **src/server.ts** issues one-hour HttpOnly SameSite sessions, checks request origin when present, requires a custom JSON header and limits request bodies to 2,048 bytes. Runtime configuration validates ports, paths and rate limits. The local limiter permits 30 API requests per session per minute by default. New sessions have a separate per-address bucket. HTTP 429 includes Retry-After.
- **src/ledger.ts** binds the immutable selection to the session and a random two-minute approval. An immediate SQLite transaction checks for an existing receipt before expiry, quota and inventory. The unique active-slot index protects inventory. Booking, usage and success event commit together. Cancellations keep the usage record. Events show server decision time before commit in milliseconds and abbreviated trace IDs.

Each session owns a separate fictional restaurant with six slots and three lifetime booking units. Concurrent requests compete **inside the same sandbox**. Usage counts successful bookings, not tokens, model cost or provider charges. The attempt count covers recognized reservation decisions, excluding invalid requests, preflight reads, cancellations and rolled-back transactions.

## Verify

```sh
npm run check
npm test
npx playwright install chromium
npm run e2e
```

The browser suite expects an existing build and starts an isolated server on port 4610. Set CHROMIUM to an executable path to use a locally installed Chromium. The API tests use ephemeral ports. They exercise a truncated reply, eight retries, 100 competing approved intents, quota boundaries, cancellation, isolation, rollback and database reopen. This is a correctness test of one Node process with synchronous SQLite writes. It makes no distributed performance claim.

## Boundaries

Keep this lab local. Fault injection is disabled by default; `npm run lab` enables it only on loopback, and the supplied Compose setup publishes its isolated container only on loopback. Do not expose the container port publicly. The server validates a session-bound approval record but trusts its own first-party client to obtain human consent. A client controlling its session can call /approve directly. Production writes would need authenticated principals, independently verifiable approval and an authorization policy. Session creation resets inventory and quota by design. Rate limits are in memory. Expired sessions are cleaned up on new session creation.

The guarantee is limited to a stable server-issued intent in one live session and the local SQLite database: a committed intent returns its original receipt without consuming another unit. A fresh intent is a new operation, even with identical booking details. An expired or replaced session cannot replay another session's intent. A real external booking provider would need downstream idempotency or reconciliation because the local transaction cannot cover a remote side effect. No changes are made to TensorPass or AI Wallet.

OpenAI Codex assisted with the implementation, tests and documentation.
