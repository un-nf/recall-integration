# Embed a Recall.ai meeting bot in your app

>> Recall.ai take-home interview. Built in one day.

This repo shows how to send a bot to a meeting, stream a speaker's words into your app and pull the finished transcript and recording after the call.

The demo uses a CRM. A rep opens a deal, enters a meeting link and gets private coaching prompts during the call. If you're building a support tool, start from a ticket instead. The bot and webhook code stays the same.

## Run the demo

Install [Node.js](https://nodejs.org/en/download) 24.2 or later with npm. Clone the repo and run these commands from a terminal.

```sh
git clone https://github.com/un-nf/recall-integration.git
cd recall-integration
npm ci
npm run crm
```

Open [the demo CRM](http://127.0.0.1:3100). Select **Try phrases** to see objections, or open **Meeting report** to see the sample transcript. This runs locally without a Recall account, a tunnel or an AI key.

## Try a real meeting

You'll need a [Recall.ai workspace](https://docs.recall.ai/docs/regions), a meeting link and a public HTTPS address for webhooks. For local development, [install ngrok](https://ngrok.com/download), [authenticate the agent](https://ngrok.com/docs/getting-started/) and copy your [dev domain](https://dashboard.ngrok.com/domains). If you already have a public backend, use its HTTPS address and skip ngrok.

Copy [`.env.example`](.env.example) to `.env` in the repo root. If you already have a `.env`, update it in place. Do not commit your `.env` file

| Variable | Where to get it |
| --- | --- |
| `RECALL_REGION` | Your workspace region, [us-east-1](https://us-east-1.recall.ai/), [us-west-2](https://us-west-2.recall.ai/), [eu-central-1](https://eu-central-1.recall.ai/), [ap-northeast-1](https://ap-northeast-1.recall.ai/). Use that region's dashboard for the next two values. |
| `RECALL_API_KEY` | **Developers → API Keys & Secrets**. Paste the raw API key. |
| `RECALL_WORKSPACE_VERIFICATION_SECRET` | Create a workspace secret on the same page. It starts with `whsec_`. See [legacy webhooks](docs/integration.md#webhook-setup) if your endpoint has its own signing secret. |
| `PUBLIC_API_BASE_URL` | Your backend's HTTPS origin, e.g. `https://api.acme.com` or your [ngrok domain](https://dashboard.ngrok.com/domains) with `https://`. Leave out the path. The app [adds the transcript route](docs/integration.md#webhook-setup) automatically. |

1. Stop the offline demo with Ctrl+C. Run `npm run recall:check` and look for HTTP 200. This checks the key and region without sending a bot.

2. Run `npm run crm:live`. It starts the CRM on port 3100 and the webhook server on port 3000. Stop any other `npm run dev` or `npm start` process using port 3000 first.

3. In a second terminal, run `npm run tunnel`. Only expose port 3000. Check that `/health` on your public URL returns `{"ok":true}`.

4. In the Recall dashboard, open **Webhooks → Add Endpoint**. Append `/webhooks/recall` to your public URL and subscribe to the [bot, recording and transcript status events](docs/integration.md#webhook-setup). The demo configures live speech when it creates each bot.

5. Join a meeting where everyone agrees to recording and transcription. Open [the CRM](http://127.0.0.1:3100), select a deal and click **Record meeting**. A real bot and transcription may use credits.

Once you see speech, choose the speaker under **Prospect**. For a solo test, select yourself and say “That's outside our budget.” Use **Stop recording** to ask the bot to leave. Closing the browser or terminal leaves the bot running.

## Integrate it into your app

You can replace the demo CRM with your own application and reuse the bot management, webhook handling, transcription and reporting logic in [`MeetingIntegration`](src/integration/index.ts).

For example, a support app might link meetings to tickets, display live captions and save meeting activity to the ticket's timeline. Run `npm run demo:ticket` to see the full JSON report and the four fields the example selects for the timeline. This demo runs offline.

### 1. Initialize the integration

Use the [webhook setup](docs/integration.md#webhook-setup) from the live demo and set `RECALL_LIVE_TRANSCRIPTION=true` in your backend's environment. When your Node backend starts, create one instance of `MeetingIntegration` and share it across your request handlers.

```ts
import { MeetingIntegration } from "./src/integration/index.ts";

const meetings = new MeetingIntegration(".local");
meetings.webhookServer().listen(3000, "127.0.0.1");
```

The webhook server receives events for all your meeting bots. The [live CRM](examples/crm/server.ts) already starts one on port 3000, so stop it before using that port in your own app. The integration stores meeting and ticket IDs in a local SQLite database under `.local`.

### 2. Handle meeting events

Register these handlers once at startup. Your app supplies `showCaption` and `saveActivity`. Both receive a `reference` that identifies the customer and ticket the event belongs to.

```ts
// Display incoming speech to users who can view this ticket.
meetings.onTranscript(event => {
  showCaption(event.reference, event.data);
});

// Save meeting activity to the ticket's timeline when the report is ready.
meetings.onMeetingComplete(report => {
  saveActivity(report.reference, report.meetingId, report.wordCount);
});
```

See [examples/support.ts](examples/support.ts) for how to filter events by customer and ticket.

### 3. Send a bot to a meeting

When a user requests a bot, verify that they can access the ticket and confirm recording consent. In your backend's join route, use the authenticated user, their account, the ticket and the meeting URL they supplied.

Generate a UUID for each new join request and save it as `joinRequest.id`. Reuse that UUID if you retry the same request.

```ts
const reference = {
  customerId: account.id,
  type: "ticket",
  id: ticket.id
};

const bot = await meetings.join({
  reference,
  actorId: user.id,
  assistantId: "support",
  meetingUrl,
  sessionId: joinRequest.id
});
```

### 4. Retrieve the meeting report

After the call, use the ticket reference and the meeting ID returned by `join` to reopen the report.

```ts
const report = await meetings.getReport(reference, bot.meetingId);
```

The [report](src/integration/contracts.ts) includes the transcript, speakers, recording information and meeting statistics. Check `report.status` to see whether processing is complete. By default, the integration requests 24 hours of retention from Recall and disables mixed video recording.

## More examples and guides

- [Integration guide](docs/integration.md) covers webhook handling, retries, CLI commands and deployment.
- [CRM example](examples/crm/README.md) shows where to replace the demo data, playbook and UI.
- [Call summary guide](docs/call-summary-guide.md) shows how to connect an optional model or video processor.

Run `npm run typecheck` and `npm test` to check your changes. The tests use mock Recall responses and temporary local databases.
