// Example host UI. No API keys or recording URLs are embedded in the page. Treat all remote speaker names, words and saved notes as untrusted text.
import { reportChoices, showReview } from "./review.js";
const $ = id => document.getElementById(id);
const icons = {
  search:'<circle cx="10" cy="10" r="7"/><path d="m15 15 6 6"/>',
  briefcase:'<rect x="3" y="7" width="18" height="14" rx="3"/><path d="M8 7V4h8v3M3 12q9 4 18 0M12 12v3"/>',
  right:'<path d="m9 6 6 6-6 6"/>', left:'<path d="m15 6-6 6 6 6"/>',
  clock:'<circle cx="12" cy="12" r="9"/><path d="M12 6v6l4 2"/>',
  wave:'<path d="M2 10v4m4-9v14m4-11v8m4-13v18m4-14v10m4-7v4"/>',
  spark:'<path d="M10 3c1 7 2 8 9 9-7 1-8 2-9 9-1-7-2-8-9-9 7-1 8-2 9-9zM19 2v6m-3-3h6"/>',
  lock:'<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 1 1 8 0v3M12 14v3"/>',
  note:'<path d="M14 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-9M8 16l1-4L19 2l3 3-10 10z"/>',
  record:'<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4" fill="currentColor" stroke="none"/>',
  play:'<path d="M7 4v16l12-8z"/>', pause:'<path d="M6 5h4v14H6zm8 0h4v14h-4z"/>',
  replay:'<path d="M3 11a9 9 0 1 1 2 7M3 4v7h7"/>',
  copy:'<rect x="8" y="8" width="13" height="13" rx="2"/><path d="M15 4V3H3v12h1"/>',
  x:'<path d="M6 6l12 12M6 18 18 6"/>',
  demo:'<rect x="2" y="4" width="20" height="16" rx="3"/><path d="m10 9 5 3-5 3z"/>',
  check:'<path d="m4 12 5 5L20 6"/>',
};
const svg = name => '<svg viewBox="0 0 24 24" aria-hidden="true">' + icons[name] + '</svg>';
for (const i of document.querySelectorAll("[data-icon]")) i.innerHTML = svg(i.dataset.icon);
function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}
function icon(name) { const i = el("i"); i.innerHTML = svg(name); return i; }
function button(label, action, symbol, cls = "") {
  const b = el("button", label, cls);
  if (symbol) b.prepend(icon(symbol));
  b.onclick = action;
  return b;
}
function iconButton(label, symbol, action) {
  const b = button("", action, symbol, "icon");
  b.title = label;
  b.setAttribute("aria-label", label);
  return b;
}
function companyIcon(index) {
  const node = el("span", undefined, "company-icon c" + index);
  const paths = [
    "M2 27 12 5h6L8 27zm10 0L22 5h6L18 27zm10 0 5-11 5 11z",
    "M4 4h25v8H13v4h11v7H13v6H4z",
    "M5 3q10 0 10 11Q5 14 5 3m22 0q-10 0-10 11Q27 14 27 3M5 15q10 0 10 11Q5 26 5 15m22 0q-10 0-10 11Q27 26 27 15M15 10h2v19h-2z",
  ];
  node.innerHTML = '<svg viewBox="0 0 34 32" aria-hidden="true"><path d="' + paths[index] + '"/></svg>';
  return node;
}
const money = n => "$" + n.toLocaleString("en-US");
const seconds = n => n == null ? "--:--" : [Math.floor(n / 60), Math.floor(n % 60)].map(v => String(v).padStart(2, "0")).join(":");
function notice(message = "") {
  $("notice").hidden = !message;
  $("notice").textContent = message;
}
async function api(action, payload = {}) {
  const response = await fetch("/api/" + action, {
    method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(payload),
  });
  if (response.status === 403) throw new Error("Open the CRM directly at 127.0.0.1.");
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Could not complete the request.");
  return result;
}

let catalog, deal, data, state, playback, poll, request = 0;
let currentMoment = -1, lastSignature = "";
const drafts = new Map(), notes = new Map();
const demo = () => state.mode === "demo";

function navigation() {
  const list = $("deals");
  list.replaceChildren();
  catalog.deals.forEach((d, index) => {
    if (!d.company.toLowerCase().includes($("search").value.trim().toLowerCase())) return;
    const row = button("", () => open(d, state.mode));
    const label = el("div");
    label.append(el("b", d.company), el("small", money(d.value) + " · " + d.stage));
    row.append(companyIcon(index), label);
    row.setAttribute("aria-current", String(d.id === deal.id));
    list.append(row);
  });
  if (!list.children.length) list.append(el("p", "No matching deals"));
}

function open(next, mode = "demo", session) {
  clearTimeout(playback);
  clearTimeout(poll);
  playback = null;
  notice();
  currentMoment = -1;
  lastSignature = "";
  const same = next === deal;
  deal = next;
  state = { deal: deal.id, mode, session, book: same ? state.book : catalog.books[0].id };
  data = null;
  navigation();
  $("crumb").textContent = $("company").textContent = deal.company;
  $("logo").replaceChildren(companyIcon(catalog.deals.indexOf(deal)));
  $("stage").textContent = deal.stage;
  $("product").textContent = deal.product;
  $("value").textContent = money(deal.value);
  $("seats").textContent = deal.seats + " seats";
  $("book").value = state.book;
  $("lines").replaceChildren();
  $("hint").replaceChildren();
  $("prospect").replaceChildren();
  $("note").value = drafts.get(deal.id) ?? notes.get(deal.id) ?? "";
  noteState();
  $("play").disabled = true;
  $("practice").disabled = true;
  $("tracking").textContent = "";
  $("record").disabled = true;
  $("review").hidden = true;
  $("history").disabled = true;
  $("mode").classList.toggle("live", !demo());
  $("mode").replaceChildren(icon(demo() ? "demo" : "wave"), demo() ? "Demo mode" : "Live mode");
  $("mode").title = demo() ? "Open live workspace" : "Switch to demo";
  $("player").hidden = !demo();
  $("liveFooter").hidden = demo();
  refresh();
}

async function refresh() {
  const ticket = ++request;
  clearTimeout(poll);
  try {
    const next = await api("view", state);
    if (ticket !== request) return;
    notice();
    // Saving a note or receiving unrelated speech should not move the rep away from a suggestion they are reviewing.
    const newMoments = !data || next.prospect !== data.prospect || next.book !== data.book ||
      JSON.stringify(next.moments) !== JSON.stringify(data.moments);
    data = next;
    const signature = JSON.stringify(next);
    if (signature !== lastSignature) {
      notes.set(deal.id, data.note);
      if (!drafts.has(deal.id)) $("note").value = data.note;
      noteState();
      if (newMoments) currentMoment = data.moments.length - 1;
      render();
      lastSignature = signature;
    }
    if (!demo() && !state.session && data.session) state.session = data.session.sessionId;
  } catch (error) {
    if (ticket === request) notice(error.message);
  } finally {
    if (ticket === request && !demo()) poll = setTimeout(refresh, 10_000);
  }
}

function noteState() {
  const dirty = drafts.has(deal.id);
  $("save").disabled = !dirty;
  $("saved").textContent = dirty ? "Unsaved changes" : notes.get(deal.id) ? "Saved on this device" : "Private to this workspace";
  $("chars").textContent = $("note").value.length + " / 2000";
}

function transcript() {
  const list = $("lines");
  const bottom = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
  const position = list.scrollTop;
  list.replaceChildren();
  const moment = data.moments[currentMoment];
  for (const [index, turn] of data.turns.entries()) {
    const selected = moment?.turn === index;
    const name = turn.speakerName || "Speaker " + (turn.speakerId ?? "?");
    const rep = demo() && turn.speakerId === 1;
    const row = el("div", undefined, "turn" + (selected ? " match" : ""));
    const initials = name.split(/\s+/).slice(0,2).map(word => word[0]).join("").toUpperCase();
    const body = el("div", undefined, "body");
    const speaker = el("div", name, "speaker");
    if (turn.speakerKey && turn.speakerKey === data.prospect) speaker.append(el("small", "Prospect"));
    else if (rep) speaker.append(el("small", "You"));
    speaker.append(el("time", seconds(turn.startSeconds)));
    const p = el("p", turn.text);
    if (selected) {
      const i = turn.text.toLowerCase().indexOf(moment.phrase.toLowerCase());
      if (i >= 0) p.replaceChildren(turn.text.slice(0,i), el("mark", turn.text.slice(i, i + moment.phrase.length)),
        turn.text.slice(i + moment.phrase.length));
    }
    body.append(speaker, p);
    row.append(el("span", initials, "avatar" + (rep ? " rep" : "")), body);
    list.append(row);
  }
  if (!data.turns.length) {
    const help = demo() ? "Press play to preview the conversation." : !data.session
      ? "Record a meeting to see verified speech here." : data.session.closed
      ? "This session has ended. Open Meeting report for the final transcript and available recordings."
      : "Waiting for finalized speech. Select your prospect after they speak.";
    list.append(el("p", help, "empty"));
  }
  list.scrollTop = demo() || bottom ? list.scrollHeight : position;
}

// Keep suggested wording separate from agreed actions. The rep can edit the draft before saving it. No transcript, speaker name or quote is auto-saved.
function addToNotes(moment) {
  const input = $("note");
  const source = demo() ? "Demo" : "Session " + data.session.sessionId.slice(0,8);
  const line = [source, seconds(data.turns[moment.turn].startSeconds), moment.topic,
    "Suggested question — " + moment.prompt].join(" · ");
  const draft = input.value ? input.value + "\n" + line : line;
  if (input.value.split("\n").includes(line)) {
    input.focus();
    return;
  }
  if (draft.length > input.maxLength) {
    notice("This suggestion won’t fit. Shorten the note or copy the question manually.");
    return;
  }
  input.value = draft;
  input.dispatchEvent(new Event("input"));
  input.focus();
  input.setSelectionRange(draft.length, draft.length);
  input.scrollTop = input.scrollHeight;
}

// This is a private preview, so a rep can try an objection without a bot. Use the active playbook from the server so the list follows JSON edits.
function practice() {
  const book = catalog.books.find(b => b.id === state.book);
  if (!book?.rules) {
    return dialog("Try phrases", el("p", "After your call, restart the CRM server and refresh this tab to load the phrase tester."));
  }
  const form = el("form", undefined, "practice");
  const label = el("label", "What might your prospect say?", "field");
  const input = el("input");
  input.maxLength = 500;
  input.required = true;
  input.placeholder = "Type a sentence or pick a phrase below";
  input.autocomplete = "off";
  label.append(input);
  const run = button("Test phrase", null, "spark", "primary");
  run.type = "submit";
  const results = el("div");
  results.setAttribute("aria-live", "polite");
  form.append(label, run, results);
  let latest = 0;
  input.oninput = () => { latest++; results.replaceChildren(); };
  form.onsubmit = async event => {
    event.preventDefault();
    const ticket = ++latest;
    try {
      const { preview } = await api("practice", { deal:deal.id, book:book.id, text:input.value });
      if (ticket !== latest) return;
      results.replaceChildren();
      if (!preview.length) results.append(el("p", "No matching phrase in this playbook. Try one below."));
      for (const match of preview) {
        const row = el("div", undefined, "preview");
        row.append(el("b", match.topic + " · “" + match.phrase + "”"), el("p", match.prompt));
        results.append(row);
      }
    } catch (error) { if (ticket === latest) results.textContent = error.message; }
  };
  const groups = book.rules.map(rule => {
    const group = el("div", undefined, "phrases");
    group.append(el("strong", rule.topic));
    for (const phrase of rule.phrases) {
      group.append(button(phrase, () => {
        input.value = phrase;
        form.requestSubmit();
        input.scrollIntoView({ block:"nearest" });
      }));
    }
    return group;
  });
  dialog(book.name + " phrases", el("p", "Test a line privately. This won’t start a bot or change your transcript, notes or live suggestions."),
    form, el("p", "During a call, select the prospect. Each topic has a " + book.cooldownSeconds + "-second cooldown."), ...groups);
}

function coach() {
  const panel = $("hint");
  panel.replaceChildren();
  const moment = data.moments[currentMoment];
  const book = catalog.books.find(b => b.id === data.book);
  const first = book?.rules?.[0].phrases[0];
  $("tracking").textContent = !data.prospect ? "Waiting for a prospect" :
    data.moments.length + (data.moments.length === 1 ? " coaching moment" : " coaching moments");
  if (!moment) {
    const title = data.prospect ? "Listening for a match" : "Choose a prospect";
    panel.append(el("strong", title), el("p", data.prospect
      ? (first ? "Try saying “" + first + "” as the selected prospect." : "Waiting for a matching phrase.")
      : !demo() && !data.participants.length ? "Speak once to appear in the list. For a solo test, select yourself under Prospect."
      : "Only the selected speaker triggers coaching. For a solo test, choose yourself."));
    return;
  }
  const bar = el("div", undefined, "hint-top");
  const topic = el("strong", moment.topic + " · " + seconds(data.turns[moment.turn].startSeconds));
  topic.prepend(icon("spark"));
  bar.append(topic);
  if (data.moments.length > 1) {
    const move = direction => {
      currentMoment = (currentMoment + direction + data.moments.length) % data.moments.length;
      coach();
      transcript();
      $("lines").querySelector(".match")?.scrollIntoView({ block:"nearest" });
    };
    bar.append(el("span", (currentMoment+1) + " / " + data.moments.length),
      iconButton("Previous suggestion", "left", () => move(-1)),
      iconButton("Next suggestion", "right", () => move(1)));
  }
  const quote = el("blockquote", "“" + moment.prompt + "”");
  const actions = el("div", undefined, "hint-actions");
  const copy = button("Copy prompt", async () => {
    try { await navigator.clipboard.writeText(moment.prompt); copy.replaceChildren(icon("check"), "Copied"); }
    catch { notice("Copy unavailable. Select the prompt text to copy it manually."); }
  }, "copy");
  actions.append(button("Add to notes", () => addToNotes(moment), "note"), copy, button("Show source", () => {
    $("lines").querySelector(".match")?.scrollIntoView({ block:"center", behavior:"smooth" });
  }, "wave"));
  panel.append(bar, quote, el("p", moment.rationale), actions);
}

function render() {
  $("history").disabled = false;
  $("play").disabled = false;
  $("practice").disabled = false;
  $("record").title = catalog.live ? "" : "View live meeting setup";
  const active = data.calls.find(c => !c.closed);
  const current = data.session;
  // Keep previous reports available even during a new live call.
  $("review").hidden = !demo() && !data.calls.some(c => c.closed && c.botId);
  const elsewhere = active && active.sessionId !== current?.sessionId;
  const leaving = active?.leaving;
  $("record").disabled = !elsewhere && !!leaving;
  $("record").classList.toggle("stop", !elsewhere && !!active);
  $("record").replaceChildren(icon("record"), elsewhere ? "View active call" : leaving ? "Leaving…" : active?.botId ? "Stop recording"
    : active ? "Check dispatch" : "Record meeting");
  $("state").textContent = demo() ? playback ? "Playing demo" : data.count === data.steps ? "Demo ended" : "Demo paused"
    : current ? (current.leaving && !current.closed ? "Leaving" : current.closed ? data.outcome :
      data.botStatus === "unknown" ? current.phase : data.botStatus.replace("bot.", "")).replaceAll("_"," ") : "Ready";
  $("state").classList.toggle("active", demo() ? !!playback : !!current && !current.closed);
  const options = [new Option("Select speaker", "")];
  for (const p of data.participants) {
    const number = p.key.split(":").at(-1);
    options.push(new Option(p.name + (demo() ? "" : " #" + number), p.key));
  }
  // A speech update should not interrupt an open speaker picker.
  const existing = $("prospect").options;
  if (options.length !== existing.length || options.some((o,i) =>
    o.value !== existing[i].value || o.text !== existing[i].text)) {
    $("prospect").replaceChildren(...options);
  }
  $("prospect").value = data.prospect ?? "";
  $("prospect").title = demo() ? deal.contact + " · " + deal.title : "Identify the participant to follow";
  $("seek").max = data.steps;
  $("seek").value = data.count;
  $("time").textContent = seconds(data.turns.at(-1)?.startSeconds ?? 0);
  $("play").replaceChildren(icon(playback ? "pause" : "play"));
  $("play").title = playback ? "Pause demo" : "Play demo";
  $("play").setAttribute("aria-label", $("play").title);
  $("liveFooter").textContent = current ? "Meeting " + current.meetingId.slice(0,8) + "  ·  Session " +
    current.sessionId.slice(0,8) + (current.botId ? "  ·  Bot " + current.botId.slice(0,8) : "") :
    "Live speech is visible only in this local workspace.";
  if (current) $("liveFooter").append(button("Details", details, "right"));
  transcript();
  coach();
}

// Show identifiers for the operator's CLI without exposing a meeting link, credential or signed media URL. Readiness and retrieval are separate jobs.
function details() {
  const current = data.session;
  const rows = [el("b", deal.company), el("p", data.outcome.replaceAll("_", " "))];
  const item = (name, value) => rows.push(el("small", name), el("code", value));
  item("Meeting", current.meetingId);
  item("Session", current.sessionId);
  if (current.botId) item("Bot · " + data.botStatus, current.botId);
  if (data.issue) rows.push(el("p", data.issue));
  if (data.retryAt) rows.push(el("p", "Retry after " + new Date(data.retryAt).toLocaleString()));
  for (const recording of data.recordings ?? []) {
    item("Recording · " + recording.status, recording.recordingId);
    for (const t of recording.transcripts) {
      item("Transcript · " + t.status + " · " + t.words + " live words", t.transcriptId);
    }
  }
  dialog("Session details", ...rows);
}

function dialog(title, ...children) {
  $("dialogTitle").textContent = title;
  $("content").replaceChildren(...children);
  $("dialog").showModal();
}

function offline() {
  dialog("Connect a live meeting",
    el("p", "This is the offline demo. For a real call, stop this preview and any existing webhook server, then run these commands in separate terminals."),
    el("code", "npm run crm:live\nnpm run tunnel"),
    el("p", "Use the same Recall credentials and public webhook URL as the CLI. Only tunnel the webhook port. Recording and transcription can use Recall credits."),
    button("Back to demo", () => $("dialog").close(), null, "primary"));
}

function history() {
  const rows = data.calls.map(c => {
    const row = button("", () => { $("dialog").close(); open(deal, "live", c.sessionId); }, null, "history");
    row.append(el("b", new Date(c.startedAt).toLocaleString()), el("small", "Meeting " + c.meetingId.slice(0,8)
      + " · Session " + c.sessionId.slice(0,8) + " · " + (c.closed ? "Closed" : c.phase)));
    return row;
  });
  dialog("Meeting history", ...rows, button("Sample conversation", () => {
    $("dialog").close(); open(deal);
  }, "demo", "history"), el("p", "Live words expire from memory after 30 minutes of inactivity. Meeting IDs stay linked to the deal."));
}

async function submit(action, payload, trigger) {
  const selected = deal;
  trigger.disabled = true;
  const errorText = el("p");
  errorText.setAttribute("role","alert");
  $("content").append(errorText);
  try {
    const result = await api(action, { ...payload, deal: selected.id });
    if (deal === selected) {
      $("dialog").close();
      open(selected, "live", result.sessionId ?? payload.session);
    }
  } catch (error) {
    errorText.textContent = error.message;
    trigger.disabled = false;
    if (selected === deal) refresh();
  }
}

function record() {
  if (!catalog.live) return offline();
  const active = data.calls.find(c => !c.closed);
  if (active && active.sessionId !== data.session?.sessionId) return open(deal, "live", active.sessionId);
  if (active?.botId) {
    const stop = button("Ask bot to leave", () => submit("leave", { session: active.sessionId }, stop), "record", "primary stop");
    return dialog("Stop recording?", el("p", "This removes bot " + active.botId.slice(0,8) + " from " + deal.company +
      "’s active meeting. It may take a moment to confirm departure."), stop);
  }
  const form = el("form");
  const label = el("label", "Meeting URL", "field");
  const url = el("input");
  url.type = "url";
  url.required = true;
  url.pattern = "https://.+";
  url.placeholder = "https://meet.google.com/…";
  label.append(url);
  const occurrence = el("select");
  occurrence.append(new Option("New meeting", ""));
  const prior = data.calls.find(c => c.botId);
  if (prior && !active) {
    occurrence.append(new Option("Rejoin meeting " + prior.meetingId.slice(0,8), prior.meetingId));
    const field = el("label", "Appointment", "field");
    field.append(occurrence);
    form.append(field);
  }
  const retention = el("select");
  retention.append(new Option("24 hours", "24"), new Option("7 days", "168"));
  const duration = el("label", "Keep meeting media at Recall for", "field");
  duration.append(retention);
  const video = el("input");
  video.type = "checkbox";
  const capture = el("label", undefined, "check");
  capture.append(video, "Include mixed video and audio (MP4) for playback or download");
  form.append(duration, capture);
  const check = el("input");
  check.type = "checkbox";
  check.required = true;
  const consent = el("label", undefined, "check");
  consent.append(check, "Everyone agrees to recording, transcription and the selected storage period. This may use Recall credits.");
  const send = button(active ? "Retry this dispatch" : "Send recording bot", null, "record", "primary");
  send.type = "submit";
  const sessionId = active?.sessionId ?? crypto.randomUUID();
  form.append(label, consent, send);
  form.onsubmit = event => {
    event.preventDefault();
    submit("join", { url: url.value, consent: check.checked, sessionId, rejoin: occurrence.value,
      video: video.checked, hours: Number(retention.value) }, send);
  };
  dialog(active ? "Unconfirmed dispatch" : "Record meeting",
    el("p", active ? "Check Recall Explorer before retrying. Use the original link and settings. The existing request key will be reused."
      : "The bot will join the call for " + deal.company + ". For a recurring link, start a new meeting each week."), form);
}

function pause() {
  clearTimeout(playback);
  playback = null;
  if (data) render();
}

async function tick() {
  if (!playback || !data) return;
  state.count = data.count >= data.steps ? 1 : data.count + 1;
  if (state.count === data.steps) playback = null;
  await refresh();
  if (playback) playback = setTimeout(tick, 1700);
}

$("play").onclick = () => {
  if (playback) return pause();
  playback = setTimeout(tick, 100);
  render();
};
$("reset").onclick = () => {
  pause();
  state.count = 0;
  refresh();
};
$("seek").oninput = event => {
  clearTimeout(playback);
  playback = null;
  state.count = Number(event.target.value);
  lastSignature = "";
  refresh();
};
$("prospect").onchange = () => { state.prospect = $("prospect").value; refresh(); };
$("book").onchange = () => { state.book = $("book").value; refresh(); };
$("search").oninput = navigation;
$("mode").onclick = () => catalog.live ? open(deal, demo() ? "live" : "demo") : offline();
$("record").onclick = record;
$("history").onclick = history;
$("practice").onclick = practice;
$("review").onclick = () => {
  if (demo()) pause();
  showReview({ api, el, button, seconds, company:deal.company, canSummarize:catalog.canSummarize,
    reports:reportChoices(data.calls), selectedMeeting:data.session?.meetingId,
    input:{ deal:deal.id, book:state.book, mode:state.mode, session:data.session?.sessionId } });
};
$("close").onclick = () => $("dialog").close();
$("note").oninput = () => {
  if ($("note").value === (notes.get(deal.id) ?? "")) drafts.delete(deal.id);
  else drafts.set(deal.id, $("note").value);
  noteState();
};
$("save").onclick = async () => {
  const id = deal.id;
  const draft = drafts.get(id);
  $("save").disabled = true;
  try {
    const { note } = await api("note", { deal:id, note:draft });
    notes.set(id, note);
    if (drafts.get(id) === draft) drafts.delete(id);
    if (deal.id === id && !drafts.has(id)) $("note").value = note;
  } catch (error) { notice(error.message); }
  noteState();
};
try {
  catalog = await api("catalog");
  if (catalog.live) {
    // Keep the ten-second poll as a fallback for reconnects and missed updates. Coalesce a burst of status changes into one view request.
    const updates = new EventSource("/updates");
    let queued = false;
    updates.onmessage = event => {
      if (queued || demo() || JSON.parse(event.data).dealId !== deal.id) return;
      queued = true;
      setTimeout(() => { queued = false; if (!demo()) refresh(); }, 60);
    };
  }
  $("total").textContent = catalog.deals.length;
  $("book").replaceChildren(...catalog.books.map(b => new Option(b.name, b.id)));
  open(catalog.deals[0], catalog.live ? "live" : "demo");
} catch (error) {
  notice(error.message);
}