# Integrate Recall with your backend

Follow the [setup instructions](../README.md#try-a-real-meeting) first. The CRM starts both servers in [server.ts](../examples/crm/server.ts). To run just the webhook receiver, use `npm run dev`.

## Webhook setup

| Route on your backend | Configure it in | Receives |
| --- | --- | --- |
| `POST /webhooks/recall` | Recall dashboard → Webhooks | Bot lifecycle and recording or transcript status |
| `POST /webhooks/transcript` | [Create Bot request](../src/config.ts) (automatic) | Finalized speech from `transcript.data` |

Set `PUBLIC_API_BASE_URL` to the HTTPS origin only. With `PUBLIC_API_BASE_URL=https://api.acme.com`, each live bot gets `https://api.acme.com/webhooks/transcript` automatically. If your app uses a different path, such as `/api/v1/recall/transcript`, replace `/webhooks/transcript` in both [src/config.ts](../src/config.ts) and [src/server.ts](../src/server.ts).

Register only `/webhooks/recall` in the Recall dashboard, once per workspace. For example, use `https://your-domain.ngrok-free.dev/webhooks/recall`. Subscribe to these [bot events](https://docs.recall.ai/docs/bot-status-change-events) and [artifact events](https://docs.recall.ai/docs/recording-webhooks).

- **Bot** — `joining_call`, `in_waiting_room`, `in_call_not_recording`, `recording_permission_allowed`, `recording_permission_denied`, `in_call_recording`, `call_ended`, `done`, `fatal`.

- **Recording** — `processing`, `done`, `failed`, `deleted`.

- **transcript** — `processing`, `done`, `failed`, `deleted`.

Send a dashboard test. Look for `[STATUS]` in the server terminal. A health check only proves reachability. For a 401, check the [signing secret and headers](https://docs.recall.ai/docs/authenticating-requests-from-recallai). Set `RECALL_SVIX_WEBHOOK_SECRET` only if your legacy dashboard endpoint uses `svix-*` headers. Live speech always uses the workspace secret.

When adapting [the receiver](../src/server.ts) to a framework, preserve the raw body before JSON middleware. Verify the signature and timestamp, deduplicate and commit the event, then return 2xx promptly. Use provider timestamps per resource to handle late deliveries. Queue expensive work separately.

## Connect a meeting to your records

Start with the [backend example](../README.md#integrate-it-into-your-app). Keep one `MeetingIntegration` instance for your receiver and request handlers. Build `reference` from an authorized record. Only opaque customer, record type and record IDs belong there. Use `meetings.listSessions(reference)` for history. The integration looks up each incoming bot ID locally.

| [Version 1.0 output](../src/integration/contracts.ts) | How to use it |
| --- | --- |
| `onTranscript` | Display `data.text` with `data.participant`. A finalized speech fragment can be part of a longer turn. |
| `onCoachingMoment` | Send `data.prompt` only to the authorized `data.viewerId`. |
| `onStatus` | Update the matching bot, recording or transcript from `data.status`. Superseded events stay in the ledger. |
| `onMeetingComplete` | Upsert the report by `meetingId`. A rejoin can extend the same report. |

Callbacks run in-process after verification and deduplication. Each subscription returns an unsubscribe function. Route by customer, record type and ID as shown in the [ticket example](../examples/support.ts). Use `eventId` to deduplicate live updates. Callbacks have no durable delivery guarantee. Recover a missed report with `getReport(reference, meetingId, { refresh: true })`.

## Add private coaching

Load your own rules with `readPlaybooks` from [the integration](../src/integration/index.ts). Get speakers from `meetings.getLive(reference, sessionId).participants`. Pass the selected speaker's `key` back with the authenticated viewer and a playbook.

```ts
const view = meetings.getLive(reference, sessionId, { viewerId: user.id, speakerKey, book });
```

Display `view.turns` and `view.moments` immediately. New matches trigger the coaching callback. Pass `speakerKey: null` to stop following that speaker. The last 500 fragments and viewer selections expire after 30 minutes of inactivity or a restart.

## Reopen a meeting

Use `getReport(reference, meetingId, { book })` for optional phrase highlights. Read `sessions[].recordings[]` for speakers, transcript lines and word timings. Each recording has its own clock and speaker IDs. Highlights cover all speakers and stay separate from private live prompts. Check `status` for `complete`, `pending`, `partial`, `error` or `unavailable`. Recorded duration excludes gaps between sessions and is null when timing is incomplete.

For a rejoin, pass `rejoin: previous.meetingId` to `join`. Omit it for a fresh occurrence. Use `meetings.leave(reference, sessionId)` to request departure.

| User action | Meeting ID | Session ID |
| --- | --- | --- |
| Retry an interrupted join | Same | Same |
| Rejoin after confirmed departure | Same | New |
| Start next week's call on the same link | New | New |

[Recall's idempotency key](https://docs.recall.ai/reference/idempotency) lasts one hour. The demo saves a key before each create and stops replaying after 55 minutes. Check `npm run meeting:status` for `retryAt`. Honor [Retry-After](https://docs.recall.ai/reference/errors). If the result is uncertain, check Recall Explorer before creating anything else. Use `npm run bot:reconcile -- <session-id> <bot-id>` to verify the bot's metadata and recover the association.

## Test without the CRM

`npm run demo:live` prints two simulated speech events. For a real test, set `RECALL_TEST_MEETING_URL` and `RECALL_LIVE_TRANSCRIPTION=true` in `.env`. Start `npm run dev` and `npm run tunnel` in separate terminals. Join the call with consent, then use a third terminal.

```sh
npm run bot:create
npm run bot:get
```

Admit the bot if prompted. Once you see `in_call_recording`, speak and look for `[LIVE]` in the server terminal. When finished, run `npm run bot:leave`, confirm `call_ended` with `npm run bot:get`, then check `npm run bot:recordings` after processing. Each command targets the CLI selection by default. Add `-- <bot-id>` to get, leave or inspect a specific CRM bot.

## Operate the demo

- `npm run bots:status` checks workspace inventory, usage and local capacity. `npm run bots:watch` takes one snapshot, then follows local webhook and reservation changes.
- [Local limits](../.env.example) apply across processes sharing the same SQLite database. Recall enforces [automatic departure](https://docs.recall.ai/docs/automatic-leaving-behavior) independently.
- `npm run bot:rejoin -- <meeting-id>` continues the latest appointment in that room. Optional [CLI recovery](../src/meetings/recovery.ts) can replace a failed bot twice for selected transient failures. Leave `RECALL_AUTO_RECOVERY=false` for manual control.

For deployment, use a stable public HTTPS backend, keep credentials server-side and replace the local CRM with authenticated routes. Keep one private `.local` directory per workspace. Replace SQLite and the local locks with shared transactional storage and durable jobs across servers. Drive lifecycle updates through [webhooks](https://docs.recall.ai/reference/bot_list). For known appointments, [schedule bots ahead of time](https://docs.recall.ai/docs/creating-and-scheduling-bots) to avoid relying on ad hoc capacity.