// widget.js
// Ajmal AI Recruiter Assistant widget (chat + typing indicator + Siri-style speaking overlay)
//
// Voice Conversation Mode (Siri-style):
// - Click mic ONCE to start a voice session.
// - Overlay opens and stays open for the whole session.
// - Bot speaks, then listens.
// - If the user stays silent, the bot checks in once, then ends the session.
// - Otherwise it continues until the user clicks Stop.
// - Stop closes overlay and returns to normal chat.
//
// Requirements:
// - Any browser with MediaRecorder (Chrome, Edge, Firefox, Safari/iPhone).
// - Mic permission must be allowed for your site.
// - ElevenLabs voice is forced (no browser fallback unless you change FORCE_ELEVENLABS).

// A test page can set window.AJMAL_API_BASE first to use a local backend.
const API_BASE =
  window.AJMAL_API_BASE ||
  "https://ajmalamirairecruiterassistant-production-890aa1a4.up.railway.app";

// const API_BASE = "http://localhost:8000";

// Silence window (5–8 seconds). Using 7 seconds default.
const SILENCE_START_WAIT_MS = 7000;

// How long a pause must last before we treat the question as finished. People
// thinking in a second language pause mid-sentence, so this is deliberately long.
const END_OF_SPEECH_MS = 2200;

// Longest single question we record.
const MAX_RECORDING_MS = 60000;

// Give up after this many failed or silent turns in a row, so a forgotten tab
// doesn't keep talking (every spoken line uses voice credits).
const MAX_EMPTY_TURNS = 2;

/* ---------------- Networking ---------------- */

async function postJSON(path, payload) {
  const res = await fetch(`${API_BASE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout ? AbortSignal.timeout(90000) : undefined,
  });

  if (!res.ok) {
    const t = await res.text();
    console.error("API error:", res.status, t);

    throw new Error(t);
  }

  return res.json();
}

// Recent messages, sent with each question so "what about AWS?" makes sense.
// Kept in memory only: it disappears when the page closes.
const chatHistory = [];

// The server's own wording for limits and outages is friendlier than a generic error.
function friendlyError(e, fallback) {
  try {
    const { detail } = JSON.parse(e.message);
    if (typeof detail === "string") return detail;
    if (Array.isArray(detail)) return "That message is too long for me. Could you shorten it?";
  } catch (_) {}
  return fallback;
}

async function askQuestion(message, mode) {
  const chat = await postJSON("/chat", { message, mode, history: chatHistory.slice(-6) });
  chatHistory.push({ role: "user", content: message }, { role: "assistant", content: chat.answer });
  return chat;
}

// For job-fit questions, list each requirement with its evidence. It's shown as
// text only, because a long list is hard to follow when spoken.
function fitSummary(fit) {
  if (!fit || fit.length < 2) return "";
  const labels = { direct: "✓ Yes", related: "≈ Related", not_documented: "– Not documented" };
  return fit
    .map((f) => `${labels[f.label]}: ${f.requirement}${f.evidence ? ` (${f.evidence})` : ""}`)
    .join("\n");
}

/* ---------------- Siri Overlay Helpers ---------------- */

function showSiriOverlay(statusText = "Listening...") {
  const el = document.getElementById("siri-overlay");
  const status = document.getElementById("siri-status");
  if (status) status.textContent = statusText;
  if (el) el.classList.add("active");
}

function setSiriStatus(statusText) {
  const status = document.getElementById("siri-status");
  if (status) status.textContent = statusText;
}

// IMPORTANT: only hide overlay when STOP is clicked / session ends.
function hideSiriOverlay() {
  const el = document.getElementById("siri-overlay");
  if (el) el.classList.remove("active");
}

/* ---------------- Chat UI Helpers ---------------- */

function addMsg(bodyEl, who, text) {
  const row = document.createElement("div");
  row.className = `msg-row ${who}`;

  const bubble = document.createElement("div");
  bubble.className = `msg ${who}`;
  bubble.textContent = text;

  row.appendChild(bubble);
  bodyEl.appendChild(row);
  bodyEl.scrollTop = bodyEl.scrollHeight;
  return bubble;
}

function addTyping(bodyEl, label = "Typing") {
  const row = document.createElement("div");
  row.className = "msg-row bot";

  const bubble = document.createElement("div");
  bubble.className = "msg bot typing";
  bubble.innerHTML = `
    ${label}
    <span class="typing-dots">
      <span></span><span></span><span></span>
    </span>
  `;

  row.appendChild(bubble);
  bodyEl.appendChild(row);
  bodyEl.scrollTop = bodyEl.scrollHeight;
  return row;
}

/* ---------------- Voice Output (ElevenLabs) ---------------- */

let currentAudio = null;

function stopAllAudio() {
  if ("speechSynthesis" in window) window.speechSynthesis.cancel();

  if (currentAudio) {
    currentAudio.pause();
    currentAudio.currentTime = 0;
    currentAudio = null;
  }
}

/**
 * Play ElevenLabs audio and resolve when finished.
 * NOTE: We do NOT hide the overlay here. We only update status.
 */
function playElevenLabsAudioAwait(mime, audioBase64) {
  return new Promise((resolve) => {
    const audio = new Audio(`data:${mime};base64,${audioBase64}`);
    currentAudio = audio;

    setSiriStatus("Speaking...");

    const finish = () => {
      currentAudio = null;
      resolve(true);
    };

    audio.addEventListener("ended", finish);
    audio.addEventListener("pause", finish);
    audio.addEventListener("error", finish);

    audio.play().catch(() => finish());
  });
}

// If true: ONLY use ElevenLabs voice (no browser fallback).
const FORCE_ELEVENLABS = true;

// Speak text using ElevenLabs. Retry once.
async function speakText(text, { bodyForErrors = null } = {}) {
  stopAllAudio();
  setSiriStatus("Speaking...");

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const tts = await postJSON("/tts", { text });
      // Stop may have been clicked while the audio was being made.
      if (!voiceSessionActive) return false;
      await playElevenLabsAudioAwait(tts.mime, tts.audio_base64);
      return true;
    } catch (e) {
      console.warn(`ElevenLabs TTS attempt ${attempt} failed`, e);

      if (attempt === 2) {
        if (bodyForErrors) {
          addMsg(
            bodyForErrors,
            "bot",
            "My voice isn’t working right now, but we can keep chatting here.",
          );
        }
        if (!FORCE_ELEVENLABS) return true;
        return false;
      }
    }
  }

  return false;
}

/* ---------------- Speech-to-Text (record, then /transcribe) ---------------- */

// WHY record instead of using the browser's SpeechRecognition? That engine differs
// per browser and can't be given hints. Our server uses one strong model for all.

// Chrome and Firefox record WebM; Safari and iPhones record MP4.
function pickMimeType() {
  const types = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];
  return types.find((t) => MediaRecorder.isTypeSupported(t)) || "";
}

// Opens the mic once per session. Must run right after a click: Safari only
// allows audio to start from a user action.
async function openMic() {
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
    return { ok: false, message: "This browser can’t record audio, but you can type your question here." };
  }
  const audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  audioCtx.resume().catch(() => {});
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 2048;
    audioCtx.createMediaStreamSource(stream).connect(analyser);
    return { ok: true, stream, audioCtx, analyser };
  } catch (e) {
    audioCtx.close();
    const message =
      e?.name === "NotFoundError"
        ? "I can’t find a microphone, but you can type your question here."
        : "I can’t hear you because the microphone is blocked. Allow it in your browser settings, or type your question here.";
    return { ok: false, message };
  }
}

function closeMic(mic) {
  if (!mic?.ok) return;
  mic.stream.getTracks().forEach((t) => t.stop());
  mic.audioCtx.close().catch(() => {});
}

// Set while recording, so the Done and Stop buttons can end it.
let activeRecording = null;

/**
 * Record ONE question. Resolves with a Blob, or null if nobody spoke.
 * Loudness only decides when to stop; the full recording is always sent, so
 * quiet first words aren't lost.
 */
function recordUtterance(mic) {
  return new Promise((resolve) => {
    const mimeType = pickMimeType();
    const rec = new MediaRecorder(mic.stream, mimeType ? { mimeType } : undefined);
    const parts = [];
    const samples = new Float32Array(mic.analyser.fftSize);
    const startedAt = performance.now();
    let noiseFloor = Infinity;
    let loudTicks = 0;
    let heardSpeech = false;
    let lastLoudAt = 0;
    let keep = true;

    const stop = (keepAudio) => {
      if (rec.state === "inactive") return;
      keep = keepAudio;
      rec.stop();
    };

    const timer = setInterval(() => {
      mic.analyser.getFloatTimeDomainData(samples);
      const level = Math.sqrt(samples.reduce((sum, x) => sum + x * x, 0) / samples.length);
      const now = performance.now();

      // Compare with the room's own background noise, not a fixed volume, so this
      // works for quiet speakers and noisy offices alike.
      noiseFloor = Math.min(noiseFloor * 1.005, Math.max(level, 0.001));
      if (level > Math.max(0.008, noiseFloor * 3)) {
        loudTicks += 1;
        lastLoudAt = now;
        if (loudTicks >= 3) heardSpeech = true; // ignores single clicks and bumps
      }

      if (now - startedAt > MAX_RECORDING_MS) stop(true);
      else if (heardSpeech && now - lastLoudAt > END_OF_SPEECH_MS) stop(true);
      else if (!heardSpeech && now - startedAt > SILENCE_START_WAIT_MS) stop(false);
    }, 50);

    rec.ondataavailable = (e) => e.data.size && parts.push(e.data);
    rec.onerror = () => stop(false);
    rec.onstop = () => {
      clearInterval(timer);
      activeRecording = null;
      setDoneVisible(false);
      resolve(keep && parts.length ? new Blob(parts, { type: rec.mimeType || mimeType }) : null);
    };

    activeRecording = { done: () => stop(true), cancel: () => stop(false) };
    rec.start();
    setSiriStatus("Listening...");
    setDoneVisible(true);
  });
}

// Returns { text, clear }. clear === false means "ask again, don't answer".
async function transcribeAudio(blob) {
  const form = new FormData();
  form.append("file", blob, "question");
  const res = await fetch(`${API_BASE}/transcribe`, {
    method: "POST",
    body: form,
    signal: AbortSignal.timeout ? AbortSignal.timeout(60000) : undefined,
  });
  if (!res.ok) throw new Error(`transcribe ${res.status}`);
  return res.json();
}

function setDoneVisible(visible) {
  const el = document.getElementById("siri-done");
  if (el) el.hidden = !visible;
}

// Shows what was heard, so a mistake can be spotted and corrected.
function setHeard(text) {
  const box = document.getElementById("siri-heard");
  const line = document.getElementById("siri-heard-text");
  if (!box || !line) return;
  line.textContent = text ? `“${text}”` : "";
  box.hidden = !text;
}

/* ---------------- Voice Session Loop ---------------- */

let voiceSessionActive = false;
let voiceSessionStopRequested = false;

// Each session gets a number. If the user stops and quickly restarts, the old
// loop sees a newer number and exits instead of running alongside the new one.
let voiceRunId = 0;

function endVoiceSession() {
  voiceSessionStopRequested = true;
  voiceSessionActive = false;
  if (activeRecording) activeRecording.cancel();
  stopOverlayLock();
  stopAllAudio();
  setHeard("");
  hideSiriOverlay();
}

/* ---- Overlay lock: keep overlay forced open during voice session ---- */

let overlayLockTimer = null;

function startOverlayLock() {
  stopOverlayLock();
  overlayLockTimer = setInterval(() => {
    if (voiceSessionActive && !voiceSessionStopRequested) {
      const el = document.getElementById("siri-overlay");
      if (el && !el.classList.contains("active")) {
        el.classList.add("active");
      }
    }
  }, 150);
}

function stopOverlayLock() {
  if (overlayLockTimer) {
    clearInterval(overlayLockTimer);
    overlayLockTimer = null;
  }
}

async function runVoiceSession({ body } = {}) {
  const runId = ++voiceRunId;
  voiceSessionActive = true;
  voiceSessionStopRequested = false;
  const live = () => runId === voiceRunId && voiceSessionActive && !voiceSessionStopRequested;

  // Overlay stays open for the whole session (no closing/reopening)
  showSiriOverlay("Starting...");
  setHeard("");
  startOverlayLock();

  const mic = await openMic();
  let closing = "";

  if (!mic.ok) {
    closing = mic.message;
  } else if (live()) {
    await speakText("Hey, thanks for stopping by! What would you like to know about my work?", {
      bodyForErrors: body,
    });
  }

  let emptyTurns = 0;
  while (mic.ok && live()) {
    // Listen, then turn the recording into text
    let heard = { text: "", clear: false };
    let failed = false;
    const audio = await recordUtterance(mic);
    if (!live()) break;
    if (audio) {
      setSiriStatus("Got it, one second...");
      try {
        heard = await transcribeAudio(audio);
      } catch (e) {
        console.error("Transcription failed:", e);
        failed = true;
      }
      if (!live()) break;
    }
    setHeard(heard.text);

    // Never answer a guess: if we're unsure what was said, ask again.
    if (!heard.clear) {
      emptyTurns += 1;
      if (emptyTurns >= MAX_EMPTY_TURNS) {
        closing = failed
          ? "I’m having trouble with voice right now. You can type your question here instead."
          : "I’ll stop listening for now. Tap the mic whenever you’re ready, or just type here.";
        break;
      }
      const again = failed
        ? "Sorry, something went wrong on my end. Could you say that again?"
        : audio
          ? "Sorry, I didn’t quite catch that. Could you say it again?"
          : "I’m still here. Is there anything else you’d like to know?";
      addMsg(body, "bot", again);
      await speakText(again, { bodyForErrors: body });
      continue;
    }

    emptyTurns = 0;
    addMsg(body, "user", heard.text);

    // Call /chat
    setSiriStatus("Thinking...");
    const typingRow = addTyping(body, "Thinking");
    let reply;
    let fit = "";
    try {
      // Spoken answers are always short; long ones are hard to follow by ear.
      const chat = await askQuestion(heard.text, "short");
      reply = chat.answer;
      fit = fitSummary(chat.fit);
    } catch (e) {
      console.error(e);
      reply = friendlyError(e, "Sorry, I lost my train of thought there. Could you ask me that again?");
    }
    typingRow.remove();
    addMsg(body, "bot", reply);
    if (fit) addMsg(body, "bot", fit);
    if (live()) await speakText(reply, { bodyForErrors: body });
  }

  closeMic(mic);
  if (runId !== voiceRunId) return; // a newer session owns the overlay now
  endVoiceSession();
  if (closing) addMsg(body, "bot", closing);
}

/* ---------------- Main Mount ---------------- */

function mount() {
  // Widget
  const bot = document.createElement("div");
  bot.id = "ajmal-bot";

  bot.setAttribute("role", "region");
  bot.setAttribute("aria-label", "Ajmal AI Recruiter Assistant");

  bot.innerHTML = `
  <header>
    <div class="title">
      <img src="img/web/ajmalai-icon.png" alt="" class="ajmal-avatar" width="32" height="32" />
      <span>
        <span class="title-main">Ajmal AI Recruiter Assistant</span>
        <span class="title-sub">Ask about my projects, skills &amp; experience</span>
      </span>
    </div>

    <div class="header-actions">
      <select id="ajmal-mode" title="Answer style" aria-label="Answer style">
        <option value="short" selected>Short</option>
        <option value="detailed">Detailed</option>
      </select>

      <button id="ajmal-close" type="button" title="Close">✕</button>
    </div>
  </header>

  <div class="body" id="ajmal-body" role="log" aria-live="polite"></div>

  <div class="footer">
    <input id="ajmal-input" maxlength="8000" aria-label="Your question" placeholder="Ask about my projects, skills, or experience..." />
    <button id="ajmal-send" type="button">Send</button>
    <button id="ajmal-mic" type="button" title="Talk (voice session)" aria-label="Start voice conversation">🎙</button>
  </div>
`;

  document.body.appendChild(bot);

  // Siri overlay (created once)
  const overlay = document.createElement("div");
  overlay.id = "siri-overlay";
  overlay.innerHTML = `
    <div id="siri-card">
      <div id="siri-title">Ajmal AI Voice</div>
      <div id="siri-orb">
        <div class="orb-ring"></div>
        <div class="orb-ring"></div>
        <div class="orb-ring"></div>
      </div>
      <div id="siri-status" role="status">Listening...</div>
      <div id="siri-heard" hidden>
        <span id="siri-heard-text"></span>
        <button id="siri-edit" type="button">Not right? Edit it</button>
      </div>
      <button id="siri-done" type="button" hidden>Done speaking</button>
      <button id="siri-stop">Stop</button>
    </div>
  `;
  document.body.appendChild(overlay);

  // Elements
  const body = document.getElementById("ajmal-body");
  const input = document.getElementById("ajmal-input");
  const send = document.getElementById("ajmal-send");
  const mode = document.getElementById("ajmal-mode");
  const mic = document.getElementById("ajmal-mic");
  const stopBtn = document.getElementById("siri-stop");

  // Welcome chat line
  addMsg(
    body,
    "bot",
    "Hey, thanks for stopping by! What would you like to know about my work?",
  );

  // Normal typed chat (DOES NOT open overlay)
  async function onSend() {
    const msg = input.value.trim();
    if (!msg) return;

    addMsg(body, "user", msg);
    input.value = "";
    // Analytics: counts that a question was asked, never what was asked
    if (window.aaTrack) window.aaTrack("chatbot_message", { mode: mode.value });

    const typingRow = addTyping(body, "Typing");
    try {
      const chat = await askQuestion(msg, mode.value);
      typingRow.remove();

      addMsg(body, "bot", chat.answer);
      const fit = fitSummary(chat.fit);
      if (fit) addMsg(body, "bot", fit);

      // Keep typed chat as chat only (overlay/voice session only starts on mic click)
    } catch (e) {
      typingRow.remove();
      addMsg(
        body,
        "bot",
        friendlyError(e, "Sorry, something went wrong on my end. Could you try that again?"),
      );
      console.error(e);
    }
  }

  const closeBtn = document.getElementById("ajmal-close");

  function setCloseButtonOpenMode(isMinimized) {
    if (isMinimized) {
      // Use your PNG icon
      closeBtn.innerHTML = `<span class="ajmal-open-label">Ask Ajmal AI</span>`;
      closeBtn.title = "Open Ajmal AI";
      closeBtn.setAttribute("aria-label", "Open Ajmal AI Recruiter Assistant");
      closeBtn.setAttribute("aria-expanded", "false");
      closeBtn.classList.add("open-mode");
    } else {
      closeBtn.textContent = "✕";
      closeBtn.title = "Close";
      closeBtn.setAttribute("aria-label", "Close assistant");
      closeBtn.setAttribute("aria-expanded", "true");
      closeBtn.classList.remove("open-mode");
    }
  }

  function openBot({ focus = true } = {}) {
    if (bot.classList.contains("minimized") && window.aaTrack) window.aaTrack("chatbot_open");
    bot.classList.remove("minimized");
    markGreeted(); // they know the chat exists, so don't pop it up later
    setCloseButtonOpenMode(false);
    body.scrollTop = body.scrollHeight;
    if (focus) input.focus({ preventScroll: true });
  }

  function minimizeBot() {
    // If voice session is active, stop it so overlay doesn’t stay open
    endVoiceSession();

    bot.classList.add("minimized");
    setCloseButtonOpenMode(true);
  }

  // Default: start as a compact launcher so it never covers page content
  bot.classList.add("minimized");
  setCloseButtonOpenMode(true);

  closeBtn.addEventListener("click", () => {
    // If minimized, OPEN it; otherwise CLOSE it (minimize)
    if (bot.classList.contains("minimized")) openBot();
    else minimizeBot();
  });

  // When minimized, the whole launcher pill is clickable
  bot.querySelector("header").addEventListener("click", (e) => {
    if (e.target.closest("#ajmal-close")) return;
    if (bot.classList.contains("minimized")) openBot();
  });

  /* ---- Greet visitors who reach the end of the page ---- */

  // WHY text and not voice? Browsers block sound and the microphone until the
  // visitor clicks, so the greeting offers a button that starts the voice chat.
  const GREETED_KEY = "ajmalGreeted";
  let autoOpened = false; // open because of scrolling, and not used yet

  function alreadyGreeted() {
    try {
      return sessionStorage.getItem(GREETED_KEY) === "1";
    } catch (_) {
      return false; // storage can be blocked; the greeting still runs once per page
    }
  }

  function markGreeted() {
    try {
      sessionStorage.setItem(GREETED_KEY, "1");
    } catch (_) {}
  }

  // Never interrupt someone who is typing or reading a pop-up.
  function visitorIsBusy() {
    const el = document.activeElement;
    return (
      (el && el.matches("input, textarea, select")) ||
      document.querySelector("dialog[open], .modal:not([hidden])") !== null
    );
  }

  function greetAtEnd() {
    markGreeted();
    autoOpened = true;
    if (window.aaTrack) window.aaTrack("chatbot_auto_open");
    bot.classList.add("greeting"); // shorter on phones, so the page stays visible
    // The usual first line would repeat this greeting, so this one replaces it.
    body.textContent = "";
    openBot({ focus: false }); // taking focus would open the phone keyboard
    const typingRow = addTyping(body, "Typing");
    setTimeout(() => {
      typingRow.remove();
      const hello = "Thanks for taking the time to look through my work! Do you have any questions for me?";
      addMsg(body, "bot", hello);
      chatHistory.push({ role: "assistant", content: hello });
      const talk = document.createElement("button");
      talk.type = "button";
      talk.className = "talk-btn";
      talk.textContent = "🎙 Talk with me";
      talk.addEventListener("click", () => mic.click());
      body.appendChild(talk);
      body.scrollTop = body.scrollHeight;
    }, 1100);
  }

  // Any real use of the chat means it should no longer hide itself.
  // WHY "click" and not "pointerdown"? This changes the chat's height, and doing
  // that mid-press would move the button away before the click lands.
  bot.addEventListener("click", () => {
    autoOpened = false;
    bot.classList.remove("greeting");
  });
  input.addEventListener("focus", () => {
    autoOpened = false;
    bot.classList.remove("greeting");
  });

  // Reaching for the contact form? Get out of the way.
  document.addEventListener("focusin", (e) => {
    if (autoOpened && !bot.contains(e.target) && e.target.matches("input, textarea, select")) {
      autoOpened = false;
      bot.classList.remove("greeting");
      minimizeBot();
    }
  });

  const endOfPage = document.getElementById("contact");
  if (endOfPage && "IntersectionObserver" in window && !alreadyGreeted()) {
    let timer = null;
    const attempt = () => {
      // They've already used or opened the chat: nothing to offer.
      if (alreadyGreeted() || !bot.classList.contains("minimized")) return stopWatching();
      if (visitorIsBusy()) {
        timer = setTimeout(attempt, 3000);
        return;
      }
      stopWatching();
      greetAtEnd();
    };
    const watcher = new IntersectionObserver(
      ([entry]) => {
        clearTimeout(timer);
        // A short pause, so scrolling straight past doesn't trigger it.
        if (entry.isIntersecting) timer = setTimeout(attempt, 1200);
      },
      { rootMargin: "0px 0px -25% 0px" },
    );
    const stopWatching = () => {
      clearTimeout(timer);
      watcher.disconnect();
    };
    watcher.observe(endOfPage);
  }

  // Public hooks for page buttons ("Ajmal Amir AI Bot", "Try it live")
  window.AjmalBot = { open: openBot, close: minimizeBot };

  // Open/restore
  // openPill.addEventListener("click", () => {
  //   bot.classList.remove("minimized");
  //   openPill.classList.remove("active");
  // });

  send.addEventListener("click", onSend);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") onSend();
  });

  // Mic click starts session (ONLY here overlay opens)
  mic.addEventListener("click", async () => {
    if (voiceSessionActive) return;
    await runVoiceSession({ body });
  });

  // "Done speaking" sends the question without waiting for the pause
  document.getElementById("siri-done").addEventListener("click", () => {
    if (activeRecording) activeRecording.done();
  });

  // Edit: leave voice mode with the heard text ready to correct and resend
  document.getElementById("siri-edit").addEventListener("click", () => {
    const text = document.getElementById("siri-heard-text").textContent.slice(1, -1);
    endVoiceSession();
    input.value = text;
    input.focus();
  });

  // Stop ends session
  stopBtn.addEventListener("click", () => {
    endVoiceSession();
  });
}

document.addEventListener("DOMContentLoaded", mount);
