/** Replace this small catalog with records the signed-in rep may access. The demo uses fictional contacts. The browser can choose a deal, never the customer, bot owner or assistant identity used to dispatch it. */
import type { Fragment } from "../../src/integration/index.ts";

export const deals = [
  { id: "deal_1042", company: "Meridian Labs", contact: "Sam Rivera", title: "VP of Operations",
    value: 48000, stage: "Proposal", product: "Enterprise rollout", seats: 80 },
  { id: "deal_1043", company: "Forma Studio", contact: "Nora Patel", title: "Managing Director",
    value: 21600, stage: "Discovery", product: "Team expansion", seats: 36 },
  { id: "deal_1044", company: "Fieldwork", contact: "Kai Bishop", title: "Head of Sales",
    value: 72000, stage: "Negotiation", product: "Annual renewal", seats: 120 },
];

export type Deal = typeof deals[number];

export function example(deal: Deal): Fragment[] {
  const samples: [number, number, string][] = [
    [214, 1, "How are you managing the handoff between teams today?"],
    [222, 2, "Mostly spreadsheets. We lose a lot of context after each sales call."],
    [231, 1, "Where would you like to see the biggest change?"],
    [239, 2, "We want to roll this out across all " + deal.seats + " seats, starting with sales."],
    [252, 1, "Would this be outside your budget?"],
    // One objection split over two final deliveries, as in a real streaming call.
    [258, 2, "Yes, it's outside"],
    [260, 2, "our budget this quarter."],
    [269, 1, "Would a later start date help, or is the total cost the issue?"],
    [278, 2, "It's mainly the timing. We have more flexibility next quarter."],
    [287, 1, "Should we look at a phased rollout together?"],
    [295, 2, "That could work. I need to talk to finance before we decide."],
  ];
  return samples.map(([startSeconds, speakerId, text]) => ({
    recordingId: "demo-" + deal.id, startSeconds, endSeconds: startSeconds + 2,
    speakerId, speakerName: speakerId === 1 ? "Alex Morgan" : deal.contact,
    receivedAtMs: (startSeconds + 3) * 1000, text,
  }));
}