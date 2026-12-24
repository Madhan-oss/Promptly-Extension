// ──────────────────────────────────────────────────────────────
//  Promptly — Background Service Worker (v1.2.0)
//
//  Relays prompt-optimization requests to the Groq API.
//  Falls back to a built-in key if the user has not saved one,
//  so first-run experience requires zero configuration.
// ──────────────────────────────────────────────────────────────

const GROQ_API_URL      = "https://api.groq.com/openai/v1/chat/completions";
const MODEL_POOL        = [
  "openai/gpt-oss-120b",
  "qwen/qwen3.8-27b",
  "openai/gpt-oss-20b"
];
const MAX_INPUT_CHARS   = 1500;
const MAX_TOKENS        = 1024;
// Fair-share limit for 500+ users on the 3-model free tier pool:
// 3 models × 100 RPD = 300 RPD = 2,100 calls/week ÷ 500 users ≈ 4.2 calls/week/user
const WEEKLY_CALL_LIMIT = 4;
const WEEK_MS           = 7 * 24 * 60 * 60 * 1000; // rolling 7 days
const CALL_COOLDOWN_MS  = 6000; // prevents rapid bursts from hitting RPM limits
const DEFAULT_GROQ_API_KEY = "YOUR_DEFAULT_GROQ_API_KEY_HERE";
let lastDirectCallMs    = 0;
let modelRrIndex        = Math.floor(Math.random() * MODEL_POOL.length);
const PROXY_API_URL   = "https://promptly-umber.vercel.app/api/optimize";

// ── Tone presets ───────────────────────────────────────────────
const TONE_INSTRUCTIONS = {
  default:   "",
  technical: " Prioritize technical precision: use exact terminology, mention edge cases, " +
             "specify types/interfaces/return values where relevant, and prefer code examples.",
  creative:  " Prioritize imaginative and expressive language. Encourage exploration of " +
             "novel ideas, metaphors, and narrative. The output should be engaging and vivid.",
  concise:   " Be maximally concise: strip all filler words. Use bullet points and terse " +
             "sentences. Target 50% fewer words than a typical response without losing meaning.",
};

const SYSTEM_PROMPT_BASE =
  "You are a prompt engineering assistant. Rewrite the user's short, casual request " +
  "into a clear, well-structured prompt for an LLM. Always include: (1) the explicit " +
  "goal, (2) relevant context or constraints implied by the request, (3) a requested " +
  "output format if applicable (code, list, table, prose), (4) any tech stack or " +
  "style hints if the request is about building software or design. Keep the tone " +
  "instructional, not conversational. Do not answer the request yourself — only " +
  "rewrite it as a better prompt. Return ONLY the rewritten prompt text, no preamble, " +
  "no quotation marks, no explanation.";


// ── Helper: build system prompt with tone ──────────────────────
function buildSystemPrompt(tone) {
  const toneNote = TONE_INSTRUCTIONS[tone] || "";
  return SYSTEM_PROMPT_BASE + toneNote;
}

// ── Helper: call one Groq model directly (with reasoning fallback) ──
async function callGroqApi(apiKey, userMessage, tone, model, useReasoningParams = true) {
  const body = {
    model: model || MODEL_POOL[0],
    messages: [
      { role: "system", content: buildSystemPrompt(tone) },
      { role: "user",   content: userMessage    }
    ],
    temperature: 0.4,
    max_tokens: MAX_TOKENS
  };

  if (useReasoningParams) {
    body.reasoning_effort = "low";
    body.reasoning_format = "hidden";
  }

  const response = await fetch(GROQ_API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${apiKey}`
    },
    body: JSON.stringify(body)
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    let detail = errText.slice(0, 200);
    try {
      const parsed = JSON.parse(errText);
      if (parsed?.error?.message) detail = parsed.error.message;
    } catch (_) { /* keep raw slice */ }

    if (
      useReasoningParams &&
      response.status === 400 &&
      /reasoning_effort|reasoning_format/i.test(detail)
    ) {
      return callGroqApi(apiKey, userMessage, tone, model, false);
    }

    const err = new Error(`API error ${response.status}: ${detail}`);
    err.status = response.status;
    throw err;
  }

  const data = await response.json();
  let optimized = data?.choices?.[0]?.message?.content;
  if (!optimized) throw new Error("Unexpected API response shape.");
  optimized = optimized.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  if (!optimized) throw new Error("Model returned an empty prompt.");
  return optimized;
}

// ── Helper: rotate & fail over across all 3 Groq models ─────────
async function callGroqPool(apiKey, userMessage, tone) {
  const start = modelRrIndex % MODEL_POOL.length;
  modelRrIndex = (modelRrIndex + 1) % MODEL_POOL.length;
  let lastErr = null;
  for (let i = 0; i < MODEL_POOL.length; i++) {
    const model = MODEL_POOL[(start + i) % MODEL_POOL.length];
    try {
      return await callGroqApi(apiKey, userMessage, tone, model, true);
    } catch (err) {
      lastErr = err;
      if (err.status === 401 || err.status === 403) throw err;
    }
  }
  throw lastErr || new Error("All models failed to respond.");
}

// ── Helper: format remaining time until weekly reset ──────────
function formatResetRemaining(ms) {
  const safeMs = Math.max(0, ms);
  const totalMinutes = Math.ceil(safeMs / 60000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${Math.max(1, minutes)}m`;
}

// ── Helper: read weekly usage (auto-resets every 7 days) ───────
async function getWeeklyUsageState() {
  const now = Date.now();
  const data = await chrome.storage.local.get([
    "promptly_calls",
    "promptly_total_ms",
    "promptly_week_start"
  ]);
  const weekStart = Number(data.promptly_week_start) || 0;
  const expired = !weekStart || (now - weekStart) >= WEEK_MS;
  if (expired) {
    const fresh = {
      promptly_calls: 0,
      promptly_total_ms: 0,
      promptly_week_start: now
    };
    await chrome.storage.local.set(fresh);
    return { calls: 0, totalMs: 0, weekStart: now };
  }
  return {
    calls: Number(data.promptly_calls) || 0,
    totalMs: Number(data.promptly_total_ms) || 0,
    weekStart
  };
}

// ── Helper: record 1 API call in rolling 7-day window ──────────
async function recordUsageMetric(elapsedMs) {
  try {
    const usage = await getWeeklyUsageState();
    await chrome.storage.local.set({
      promptly_calls: usage.calls + 1,
      promptly_total_ms: usage.totalMs + elapsedMs,
      promptly_week_start: usage.weekStart
    });
  } catch (_) { /* non-fatal */ }
}

// ── Helper: call the Vercel Proxy Server ────────────────────────
async function callProxyApi(text, projectContext, tone) {
  if (!PROXY_API_URL || PROXY_API_URL.includes("YOUR_PROXY_DEPLOYMENT_URL")) {
    throw new Error("No API key configured, and the cloud proxy URL is not set. Please set a custom key in popup settings, or configure the PROXY_API_URL in background.js.");
  }

  const response = await fetch(PROXY_API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ text, projectContext, tone })
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || `Proxy error ${response.status}`);
  }

  if (!data.success || !data.optimizedPrompt) {
    throw new Error(data.error || "Unexpected proxy response format.");
  }

  return data.optimizedPrompt;
}

// ── Message listener ────────────────────────────────────────────
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === "OPTIMIZE_PROMPT") {
    const { text, projectContext, tone } = message;

    (async () => {
      try {
        // 1. Fetch user's API key from storage; migrate from old key if exists; fall back to built-in key
        const storage = await chrome.storage.local.get(["groqApiKey", "grokApiKey"]);
        let apiKey = (storage.groqApiKey && storage.groqApiKey.trim()) || "";

        // If no new key, migrate from old grokApiKey
        if (!apiKey && storage.grokApiKey && storage.grokApiKey.trim()) {
          apiKey = storage.grokApiKey.trim();
          await chrome.storage.local.set({ groqApiKey: apiKey });
        }

        // If still no key, check built-in fallback
        if (!apiKey && DEFAULT_GROQ_API_KEY && DEFAULT_GROQ_API_KEY !== "YOUR_DEFAULT_GROQ_API_KEY_HERE") {
          apiKey = DEFAULT_GROQ_API_KEY;
        }

        // 0. Enforce fair-share weekly cap & cooldown ONLY on the shared cloud proxy
        if (!apiKey) {
          const sinceLast = Date.now() - lastDirectCallMs;
          if (lastDirectCallMs > 0 && sinceLast < CALL_COOLDOWN_MS) {
            const waitSec = Math.ceil((CALL_COOLDOWN_MS - sinceLast) / 1000);
            sendResponse({
              success: false,
              error: `Please wait ${waitSec}s before optimizing again.`
            });
            return;
          }
          const usage = await getWeeklyUsageState();
          if (usage.calls >= WEEKLY_CALL_LIMIT) {
            const remaining = formatResetRemaining(WEEK_MS - (Date.now() - usage.weekStart));
            sendResponse({
              success: false,
              error: `Weekly limit reached (${WEEKLY_CALL_LIMIT}/${WEEKLY_CALL_LIMIT}). Resets in ${remaining}.`
            });
            return;
          }
        }

        // 2. Build the user message, capping at MAX_INPUT_CHARS
        let safeText = (text || "").trim();
        if (safeText.length > MAX_INPUT_CHARS) {
          safeText = safeText.slice(0, MAX_INPUT_CHARS) + "...[truncated]";
        }

        let userText = safeText;
        if (projectContext && projectContext.trim() !== "") {
          userText += `\n\n${projectContext.trim()}`;
        }

        // 3. Perform optimization (direct multi-model pool or Proxy Server pool)
        const startTime = Date.now();
        let optimized;
        if (apiKey) {
          optimized = await callGroqPool(apiKey, userText, tone || "default");
        } else {
          // Fall back to backend proxy (pass safeText so projectContext isn't duplicated)
          lastDirectCallMs = Date.now();
          optimized = await callProxyApi(safeText, projectContext, tone || "default");
        }

        await recordUsageMetric(Date.now() - startTime);
        sendResponse({ success: true, optimizedPrompt: optimized });
      } catch (err) {
        console.error("[Promptly] API call failed:", err);
        sendResponse({
          success: false,
          error: err.message || "Unknown error — check your API key in extension settings."
        });
      }
    })();

    // Return true to keep the message channel open for the async response
    return true;
  }

  if (message.type === "TEST_API_KEY") {
    const { apiKey } = message;

    (async () => {
      try {
        if (apiKey && apiKey.trim()) {
          await callGroqPool(apiKey.trim(), "Say OK", "default");
        } else {
          // If no key supplied, verify if proxy is online
          await callProxyApi("Say OK", "", "default");
        }
        sendResponse({ success: true });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();

    return true;
  }

  return false;
});

// ── Keyboard shortcut relay ─────────────────────────────────────
chrome.commands.onCommand.addListener((command) => {
  if (command === "optimize-prompt") {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      if (tabs[0]?.id) {
        chrome.tabs.sendMessage(tabs[0].id, { type: "PROMPTLY_SHORTCUT" })
          .catch(() => { /* Tab may not have content script — ignore */ });
      }
    });
  }
});
