# Example CRM

This demo attaches a meeting to a deal. The rep sees a live transcript and private prompts during the call, then opens the final report from the same deal.

## Run it

From the repo root, run `npm ci` once, then `npm run crm`. Open [the CRM](http://127.0.0.1:3100) and select Meridian Labs. At 04:18 the prospect raises a budget concern. Switch playbooks to see how the suggestion changes. **Add to notes** creates a draft. **Save** keeps it on the deal.

For a real call, follow [live setup](../../README.md#try-a-real-meeting) and run `npm run crm:live`. Choose **Record meeting**, select 24 hours or 7 days of storage and check **Include mixed video and audio** if you want an MP4. Select your prospect after they speak. When finished, use **Stop recording** and confirm departure.

**Meeting report** lists appointments on the deal. **Jump to recording** lets you review separate sessions after a rejoin. **History** shows individual sessions.

## Use your own app

Start with [the shared API](../../src/integration/index.ts). [The CRM host](host.ts) gives it a deal reference, listens for changes on that deal and maps the selected prospect to a speaker. The CRM owns consent, the one-active-call rule and saved notes. **Export JSON** gives you the shared meeting report.

- See [the support example](../support.ts) for the same data attached to a ticket.
- Edit [sales.json](../playbooks/sales.json) to change phrases and prompts. Restart the CRM and use **Try phrases** to test them without sending a bot.
- Use [the server](server.ts) and [web UI](../../web/) as examples of routing speech and reports to a private view.

The demo assumes one local user. Keep port 3100 private. SQLite stores IDs, event summaries and saved notes in `.local/meetings.sqlite`. Live speech expires after 30 idle minutes. Stopping Node clears in-memory speech and reports. Saved notes, exports and [media stored by Recall](../../docs/call-summary-guide.md) have separate lifetimes.