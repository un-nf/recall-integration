# Embed a Recall.ai meeting bot in your app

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

Run `npm run demo:ticket` to see the same report as JSON and the four fields a [support app](examples/support.ts) keeps for its ticket timeline. It runs offline.

Use [MeetingIntegration](src/integration/index.ts) in your Node backend. Set `RECALL_LIVE_TRANSCRIPTION=true` and start one receiver per workspace. The CRM starts its own receiver, so stop it before running this on the same port.

```ts
import { MeetingIntegration } from "./src/integration/index.ts";

const meetings = new MeetingIntegration(".local");
meetings.onTranscript(event => showCaption(event.reference, event.data));
meetings.onMeetingComplete(report => saveActivity(report.reference, report.meetingId, report.wordCount));
meetings.webhookServer().listen(3000, "127.0.0.1");
```

Provide your own `showCaption` and `saveActivity` handlers. In your authenticated join route, authorize the record, confirm consent and reuse the same session UUID if you retry.

```ts
const reference = { customerId: account.id, type: "ticket", id: ticket.id };
const bot = await meetings.join({
  reference, actorId: user.id, assistantId: "support", meetingUrl, sessionId: joinRequest.id,
});
```

The integration saves the link to your record before contacting Recall. After the call, use `await meetings.getReport(reference, bot.meetingId)` to reopen it. The default capture requests 24 hours of retention with mixed video disabled.

- [Integration guide](docs/integration.md) covers webhook handling, retries, CLI commands and deployment.
- [CRM example](examples/crm/README.md) shows where to replace the demo data, playbook and UI.
- [Call summary guide](docs/call-summary-guide.md) shows how to connect an optional model or video processor.

Run `npm run typecheck` and `npm test` to check your changes. The tests use mock Recall responses and temporary local databases.