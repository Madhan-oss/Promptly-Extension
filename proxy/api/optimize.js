// ──────────────────────────────────────────────────────────────
//  Promptly Backend Proxy Server — Serverless API Handler
//  Relays prompt-optimization requests across a pool of active
//  Groq free-tier models with automatic rotation and failover.
//
//  Combined free-tier capacity across 3 independent model buckets:
//   - openai/gpt-oss-120b : 10 RPM | 100 RPD | 8K TPM | 200K TPD
//   - qwen/qwen3.8-27b    : 10 RPM | 100 RPD | 8K TPM | 200K TPD
//   - openai/gpt-oss-20b  : 10 RPM | 100 RPD | 8K TPM | 200K TPD
//   Total pool            : 30 RPM | 300 RPD | 24K TPM | 600K TPD
// ──────────────────────────────────────────────────────────────

const GROQ_API_URL    = "https://api.groq.com/openai/v1/chat/completions";
const MAX_INPUT_CHARS = 1500;
const MAX_TOKENS      = 1024;

const MODEL_POOL = [
  "openai/gpt-oss-120b",
  "qwen/qwen3.8-27b",
  "openai/gpt-oss-20b"
];

let rrCounter = Math.floor(Math.random() * MODEL_POOL.length);

const SYSTEM_PROMPT_BASE =
  "You are a prompt engineering assistant. Rewrite the user's short, casual request " +
  "into a clear, well-structured prompt for an LLM. Always include: (1) the explicit " +
  "goal, (2) relevant context or constraints implied by the request, (3) a requested " +
  "output format if applicable (code, list, table, prose), (4) any tech stack or " +
  "style hints if the request is about building software or design. Keep the tone " +
  "instructional, not conversational. Do not answer the request yourself — only " +
  "rewrite it as a better prompt. Return ONLY the rewritten prompt text, no preamble, " +
  "no quotation marks, no explanation.";

const TONE_INSTRUCTIONS = {
  default:   "",
  technical: " Prioritize technical precision: use exact terminology, mention edge cases, " +
             "specify types/interfaces/return values where relevant, and prefer code examples.",
  creative:  " Prioritize imaginative and expressive language. Encourage exploration of " +
             "novel ideas, metaphors, and narrative. The output should be engaging and vivid.",
  concise:   " Be maximally concise: strip all filler words. Use bullet points and terse " +
             "sentences. Target 50% fewer words than a typical response without losing meaning.",
};

function cleanOutput(text) {
  if (!text) return "";
  return text.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
}

async function callSingleModel(apiKey, model, systemPrompt, userText, useReasoningParams = true) {
  const body = {
    model,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user",   content: userText }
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
      "Authorization": `Bearer ${apiKey.trim()}`
    },
    body: JSON.stringify(body)
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    let detail = errText.slice(0, 300);
    try {
      const parsed = JSON.parse(errText);
      if (parsed?.error?.message) detail = parsed.error.message;
    } catch (_) { /* keep raw slice */ }

    // Retry once without reasoning params if a model rejects them with 400
    if (
      useReasoningParams &&
      response.status === 400 &&
      /reasoning_effort|reasoning_format/i.test(detail)
    ) {
      return callSingleModel(apiKey, model, systemPrompt, userText, false);
    }

    const err = new Error(`Groq API error (${response.status}): ${detail}`);
    err.status = response.status;
    err.retryAfter = response.headers.get("retry-after");
    throw err;
  }

  const data = await response.json();
  const optimized = cleanOutput(data?.choices?.[0]?.message?.content);
  if (!optimized) {
    const err = new Error(`Model ${model} returned an empty prompt.`);
    err.status = 502;
    throw err;
  }
  return optimized;
}

function getOrderedModels(preferredModel) {
  const start = rrCounter % MODEL_POOL.length;
  rrCounter = (rrCounter + 1) % MODEL_POOL.length;
  const rotated = [];
  for (let i = 0; i < MODEL_POOL.length; i++) {
    rotated.push(MODEL_POOL[(start + i) % MODEL_POOL.length]);
  }
  if (preferredModel && MODEL_POOL.includes(preferredModel)) {
    return [preferredModel, ...rotated.filter(m => m !== preferredModel)];
  }
  return rotated;
}

module.exports = async (req, res) => {
  // ── CORS Headers Setup ───────────────────────────────────────
  res.setHeader("Access-Control-Allow-Credentials", "true");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,OPTIONS,PATCH,DELETE,POST,PUT");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version, Authorization"
  );

  // Handle CORS preflight options request
  if (req.method === "OPTIONS") {
    res.status(200).end();
    return;
  }

  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method Not Allowed. Use POST." });
  }

  try {
    const rawBody = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
    const { text, projectContext, tone, preferredModel } = rawBody;

    if (!text || !text.trim()) {
      return res.status(400).json({ success: false, error: "Text prompt is required." });
    }

    const apiKey = process.env.GROQ_API_KEY;
    if (!apiKey) {
      console.error("[Promptly Proxy] GROQ_API_KEY environment variable is not configured.");
      return res.status(500).json({
        success: false,
        error: "Default cloud optimizer is not configured. GROQ_API_KEY environment variable is missing on proxy."
      });
    }

    // ── Build Prompt with Tone ──────────────────────────────────
    const toneNote = TONE_INSTRUCTIONS[tone || "default"] || "";
    const systemPrompt = SYSTEM_PROMPT_BASE + toneNote;

    let userText = text.trim();
    if (userText.length > MAX_INPUT_CHARS) {
      userText = userText.slice(0, MAX_INPUT_CHARS) + "...[truncated]";
    }
    if (projectContext && projectContext.trim() !== "") {
      userText += `\n\n${projectContext.trim()}`;
    }

    // ── Rotate & failover across all 3 active Groq models ──────
    const models = getOrderedModels(preferredModel);
    let lastError = null;
    let allRateLimited = true;

    for (const model of models) {
      try {
        const optimizedPrompt = await callSingleModel(apiKey, model, systemPrompt, userText, true);
        return res.status(200).json({
          success: true,
          optimizedPrompt,
          modelUsed: model
        });
      } catch (err) {
        lastError = err;
        console.warn(`[Promptly Proxy] Model ${model} failed (${err.status || "err"}): ${err.message}`);
        if (err.status !== 429) allRateLimited = false;
        // Stop immediately only on auth errors (401/403) — all models share the key
        if (err.status === 401 || err.status === 403) break;
        // Otherwise fail over to the next model (429, 404, 5xx, empty output)
      }
    }

    if (allRateLimited && lastError?.status === 429) {
      return res.status(429).json({
        success: false,
        error: "All free models are temporarily busy (rate limit reached). Please try again shortly."
      });
    }

    return res.status(lastError?.status || 500).json({
      success: false,
      error: lastError?.message || "All models failed to respond."
    });

  } catch (error) {
    console.error("[Promptly Proxy] Optimization request failed:", error);
    return res.status(500).json({ success: false, error: error.message || "Internal server error on proxy." });
  }
};
