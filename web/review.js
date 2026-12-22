// The host returns authorized calls newest first. Show one report per appointment, with its original start time even after a rejoin. Use the newest closed session as the lookup key. The host checks access again.
export function reportChoices(calls) {
  const meetings = new Map();
  for (const { closed, botId, meetingId, sessionId, startedAt } of calls) {
    if (!closed || !botId) continue;
    const group = meetings.get(meetingId);
    if (group) {
      group.startedAt = Math.min(group.startedAt, startedAt);
      group.sessions++;
    } else {
      meetings.set(meetingId, { meetingId, sessionId, startedAt, sessions:1 });
    }
  }
  return [...meetings.values()];
}

// Review is explicitly opened for one occurrence. Its final transcript never replaces the live replay, changes prospect selection or edits deal notes.
export function showReview({ api, el, button, seconds, company, canSummarize, input, reports, selectedMeeting }) {
  const modal = document.getElementById("report");
  const body = document.getElementById("reportBody");
  const demo = input.mode === "demo";
  document.getElementById("reportTitle").textContent = company + (demo ? " · Sample report" : " · Meeting report");
  document.getElementById("closeReport").onclick = () => modal.close();
  const picker = document.getElementById("reportPicker");
  const meetings = document.getElementById("reportMeeting");
  const jump = document.getElementById("reportRecording");
  let request = 0;
  let closed = false;
  // Select reports independently of the live call. Changing the report must never retarget Stop recording or the prospect being coached underneath.
  picker.hidden = demo;
  meetings.replaceChildren();
  if (!demo) {
    for (const entry of reports) {
      const label = new Date(entry.startedAt).toLocaleString() + " · " + entry.meetingId.slice(0,8) +
        " · " + entry.sessions + (entry.sessions === 1 ? " session" : " sessions");
      meetings.add(new Option(label, entry.sessionId));
    }
    const initial = reports.find(r => r.meetingId === selectedMeeting) ?? reports[0];
    meetings.value = initial.sessionId;
    input = { ...input, session:initial.sessionId };
    meetings.onchange = () => {
      input = { ...input, session:meetings.value };
      load();
    };
  }
  function clearReport() {
    for (const player of body.querySelectorAll("video")) {
      player.pause();
      player.removeAttribute("src");
      player.load();
    }
    body.replaceChildren();
    jump.parentElement.hidden = true;
    jump.onchange = null;
    jump.replaceChildren();
    modal.scrollTop = 0;
  }
  modal.onclose = () => {
    closed = true;
    clearReport();
    meetings.onchange = null;
    meetings.replaceChildren();
    modal.onclose = null;
  };
  modal.showModal();
  const states = {
    active:"This session is still active.", pending:"Recall is processing the recording. Refresh in a moment.",
    unavailable:"No final transcript is available. It may have expired or been deleted.",
    error:"Could not load the final transcript. Check access and refresh.",
  };

  function render(report) {
    const recordings = report.sessions.flatMap(s => s.recordings);
    const complete = report.status === "complete";
    const count = report.wordCount;
    const duration = report.durationSeconds == null ? "" : seconds(report.durationSeconds) + " recorded · ";
    const top = el("div", undefined, "review-tools");
    top.append(el("b", duration + count.toLocaleString() + " words · " + report.sessions.length +
      (report.sessions.length === 1 ? " session" : " sessions")));
    if (!demo) top.append(button("Refresh", () => load(true)));
    const save = button("Export JSON", () => {
      const link = el("a");
      const file = new Blob([JSON.stringify(report, null, 2)], { type:"application/json" });
      link.href = URL.createObjectURL(file);
      link.download = "report-" + report.meetingId + ".json";
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    });
    top.append(save);
    body.replaceChildren(top);
    if (!complete) body.append(el("p", "Partial report · Some sessions or recordings are unavailable.", "review-warn"));
    const text = el("p", "Highlights use " + report.playbook + " phrases from all speakers. Confirm actions against the transcript before saving them.", "review-info");
    body.append(text);
    if (!demo && canSummarize && complete && count) {
      const summary = el("div", undefined, "summary");
      const generate = button("Generate summary", async () => {
        if (!confirm("Send this meeting’s transcript to the configured summary provider? This can incur fees.")) return;
        generate.disabled = true;
        summary.textContent = "Preparing draft…";
        try {
          const result = await api("summarize", { ...input, consent:true });
          report.summary = result.summary;
          summary.textContent = "Draft summary · " + report.summary;
        } catch { summary.textContent = "Summary unavailable. The transcript is still available."; }
        generate.disabled = false;
      });
      body.append(generate, summary);
    }
    const search = el("input");
    search.type = "search";
    search.placeholder = "Search all speakers and transcript text";
    search.setAttribute("aria-label", search.placeholder);
    const panels = [];
    const sections = [];
    if (recordings.length > 1) {
      jump.parentElement.hidden = false;
      jump.add(new Option("All recordings (" + recordings.length + ")", ""));
      jump.onchange = () => {
        if (!jump.value) modal.scrollTop = 0;
        else sections[Number(jump.value)]?.scrollIntoView({ block:"start" });
        jump.value = "";
      };
    }
    if (count) body.append(search);
    let index = 0;
    for (const session of report.sessions) {
      if (!session.recordings.length) body.append(el("p", "Session " + session.sessionId.slice(0,8) +
        " · " + states[session.state], "review-warn"));
      for (const recording of session.recordings) {
        const section = el("section", undefined, "recording");
        const heading = el("h3", "Recording " + ++index + (recording.started ?
          " · " + new Date(recording.started).toLocaleString() : ""));
        section.append(heading);
        if (recordings.length > 1) {
          jump.add(new Option(heading.textContent + " · Session " + session.sessionId.slice(0,8), String(sections.length)));
          sections.push(section);
        }
        if (!demo) section.append(el("small", "Session " + session.sessionId.slice(0,8) + " · " +
          (recording.expires ? "Expires " + new Date(recording.expires).toLocaleString() : "No expiry reported")));
        let video;
        if (recording.video) {
          const path = "/video/" + input.deal + "/" + session.sessionId + "/" + recording.recordingId;
          video = el("video");
          video.controls = true;
          video.preload = "none";
          video.src = path + "/play";
          const download = el("a", "Download MP4");
          download.href = path + "/download";
          download.download = "";
          video.onerror = () => { if (!closed) download.textContent = "Playback unavailable · Try MP4 download"; };
          section.append(video, download);
        } else if (!demo) section.append(el("p", "No mixed video available.", "review-info"));
        body.append(section);
        if (recording.state !== "ready") {
          section.append(el("p", states[recording.state], "review-warn"));
          continue;
        }
        if (!recording.transcript.length) {
          section.append(el("p", "The completed transcript contains no speech."));
          continue;
        }
        const speakers = el("div", undefined, "speaker-totals");
        for (const s of recording.speakers) {
          const label = s.id == null || s.name === "Speaker #" + s.id ? s.name : s.name + " #" + s.id;
          speakers.append(el("span", label + " · " + s.words + " words"));
        }
        section.append(speakers);
        const list = el("div", undefined, "final-lines");
        for (const hit of recording.highlights) {
          const jump = button("", () => {
            search.value = "";
            search.oninput();
            const match = recording.transcript.findIndex(t => t.startSeconds === hit.at && t.name === hit.name);
            list.children[Math.max(0, match)]?.scrollIntoView({block:"nearest"});
          }, null, "highlight");
          jump.append(el("b", hit.topic + " · " + seconds(hit.at) + " · " + hit.name), el("span", hit.text));
          section.append(jump);
        }
        section.append(el("h3", demo ? "Sample transcript" : "Final transcript"), list);
        panels.push({ list, recording, video });
      }
    }
    search.oninput = () => {
      const query = search.value.toLowerCase().trim();
      for (const { list, recording, video } of panels) {
        list.replaceChildren();
        for (const line of recording.transcript) {
          const label = line.speakerId == null || line.name === "Speaker #" + line.speakerId
            ? line.name : line.name + " #" + line.speakerId;
          if (query && !(label + " " + line.text).toLowerCase().includes(query)) continue;
          const row = el("div");
          const time = seconds(line.startSeconds);
          const clock = !video || line.startSeconds === null ? el("time", time) : button(time, () => {
            video.currentTime = line.startSeconds;
            video.scrollIntoView({ block:"nearest" });
            video.play().catch(() => { video.focus(); });
          });
          row.append(clock, el("b", label), el("p", line.text));
          list.append(row);
        }
        if (!list.children.length) list.append(el("p", "No matches in this recording."));
      }
    };
    search.oninput();
  }

  async function load(refresh = false) {
    // The older request can finish last, especially with multi-session calls.
    const ticket = ++request;
    clearReport();
    body.replaceChildren(el("p", "Loading meeting report…"));
    try {
      const report = await api("report", { ...input, refresh });
      if (!closed && ticket === request) render(report);
    } catch {
      if (!closed && ticket === request) body.replaceChildren(el("p", "Could not load the report."), button("Try again", () => load(true)));
    }
  }
  load();
}