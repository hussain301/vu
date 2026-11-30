/**
 * background.js — Service Worker
 *
 * Keys are stored encoded in source. On first load, they are decoded
 * and saved to chrome.storage.local with keysDecoded=true flag.
 * Subsequent loads read directly from storage.
 */

// ─── Configuration ──────────────────────────────────────────────────────────────

const GEMINI_MODELS = [
  "gemini-3.8-flash",       // Latest & fastest
  "gemini-3.5-flash",       // Stable fallback
  "gemini-3.5-flash-lite",  // Lightweight fallback
  "gemini-3.6-flash",       // Previous gen
];

const EXTRACTION_PROMPT =
  'This image shows a multiple-choice question with 4 options. ' +
  'Extract the question text, the 4 options, and determine the correct answer. ' +
  'Respond with ONLY valid JSON in this exact shape, no markdown, no explanation: ' +
  '{"question": "...", "options": ["...", "...", "...", "..."], "correctAnswer": "..."}';

/**
 * Encoded API keys (base64). Decoded on first extension load and saved to storage.
 * Never stored as plaintext in source code.
 */
const ENCODED_KEYS = [
  "QVEuQWI4Uk42TGJTRzJRVlVINTROQ0h5ZkZGd2pkd3VVR0JkY1dpTnc5SHBIRE5jTFkyS1E=",
  "QVEuQWI4Uk42SXV6TGtBLUx0OWNNNXFleFdjU2doNUd4U3I1cnNfYTk2b3EzVF9yalZkcmc=",
  "QVEuQWI4Uk42S3NCVWdiUm1EWGtLWmhLWTlReFoyU1QwNldEUlVkbkNFeXJuTmw2OEM3VHc=",
  "QVEuQWI4Uk42S01kdUZUU3lfNTNyQVFKbnFhTDlPSXRsdVRrLVhSMGVFSlFhc2h2OGsyT1E=",
  "QVEuQWI4Uk42S1BzOHZVMWo1TEFkMUh1eERZMlpOOTNvbVVNU1NOVEg3dDgyV1RTTjl0ZHc=",
  "QVEuQWI4Uk42Smh4ZURkbHhXY0t2RVNpQnY0czZfVGI1RW5HRzRfeEwwV3NYQXotVnhFUXc=",
  "QVEuQWI4Uk42SWpFRF92WVFGay1sdHg1aldqVHFGbnpIN0VWSl9hNnkzOWNCRHRKUkNxREE=",
];

/** Decode a base64 string to plain text */
function _d(encoded) {
  return atob(encoded);
}

// ─── Initialize: decode keys on first load, save to storage ─────────────────────

/**
 * Checks if keys have been decoded before (keysDecoded flag in storage)
 * and match the current ENCODED_KEYS list. If not, decodes and saves them.
 * Also ensures api_key_index is set to 0 if missing.
 */
function initializeKeys() {
  return new Promise((resolve) => {
    const expectedKeys = ENCODED_KEYS.map((ek) => _d(ek));
    chrome.storage.local.get(["keysDecoded", "decoded_keys", "api_key_index"], (data) => {
      const stored = data.decoded_keys || [];
      const isSynced =
        data.keysDecoded &&
        stored.length === expectedKeys.length &&
        expectedKeys.every((k, i) => stored[i] === k);

      if (isSynced) {
        if (data.api_key_index === undefined || data.api_key_index === null) {
          chrome.storage.local.set({ api_key_index: 0 }, () => resolve());
        } else {
          resolve();
        }
        return;
      }

      chrome.storage.local.set(
        {
          decoded_keys: expectedKeys,
          keysDecoded: true,
          api_key_index: 0,
        },
        () => resolve()
      );
    });
  });
}

// Run initialization immediately on service worker start
initializeKeys();

// ─── Utility: Get next API key (round-robin from storage) ───────────────────────

function getApiKey() {
  return new Promise((resolve) => {
    chrome.storage.local.get(["decoded_keys", "api_key_index"], (data) => {
      const keys = data.decoded_keys || [];
      if (keys.length === 0) {
        // Fallback: decode inline if storage is somehow empty
        const fallback = ENCODED_KEYS.map((ek) => _d(ek));
        chrome.storage.local.set({ decoded_keys: fallback, keysDecoded: true });
        resolve(fallback[0]);
        return;
      }

      const currentIndex = (data.api_key_index || 0) % keys.length;
      const key = keys[currentIndex];
      const nextIndex = currentIndex + 1;

      chrome.storage.local.set({ api_key_index: nextIndex }, () => {
        resolve(key);
      });
    });
  });
}

// ─── API endpoints with proxy fallback ──────────────────────────────────────────

const API_ENDPOINTS = [
  (model, key) =>
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`,

  (model, key) =>
    `https://corsproxy.io/?${encodeURIComponent(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`)}`,

  (model, key) =>
    `https://api.allorigins.win/raw?url=${encodeURIComponent(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`)}`,

  (model, key) =>
    `https://cors-proxy.fringe.zone/https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`,

  (model, key) =>
    `https://proxy.cors.sh/https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`,
];

// ─── Utility: Capture visible tab ───────────────────────────────────────────────

function captureTab() {
  return new Promise((resolve, reject) => {
    chrome.tabs.captureVisibleTab(null, { format: "png" }, (dataUrl) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      if (!dataUrl) { reject(new Error("Empty screenshot")); return; }
      resolve(dataUrl);
    });
  });
}

function stripDataUrlPrefix(dataUrl) {
  const i = dataUrl.indexOf(",");
  return i !== -1 ? dataUrl.substring(i + 1) : dataUrl;
}

// ─── Utility: Parse & validate ──────────────────────────────────────────────────

function parseGeminiJson(text) {
  let c = text.trim();
  c = c.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  return JSON.parse(c);
}

function validateResult(obj) {
  return (
    obj &&
    typeof obj.question === "string" &&
    Array.isArray(obj.options) &&
    obj.options.length === 4 &&
    obj.options.every((o) => typeof o === "string") &&
    typeof obj.correctAnswer === "string"
  );
}

// ─── Core: Call Gemini with proxy fallback ───────────────────────────────────────

async function callGeminiApi(base64Image, apiKey) {
  const requestBody = {
    contents: [
      {
        parts: [
          { inlineData: { mimeType: "image/png", data: base64Image } },
          { text: EXTRACTION_PROMPT },
        ],
      },
    ],
    generationConfig: { temperature: 0.1, maxOutputTokens: 4096 },
  };

  const bodyStr = JSON.stringify(requestBody);

  // Get last working model + endpoint from storage
  let lastModel = 0;
  let lastEndpoint = 0;
  try {
    const stored = await new Promise((r) =>
      chrome.storage.local.get(["last_working_model", "last_working_endpoint"], (d) => r(d))
    );
    lastModel = stored.last_working_model || 0;
    lastEndpoint = stored.last_working_endpoint || 0;
  } catch (e) { /* ignore */ }

  const errors = [];

  // Try each model, and for each model try each endpoint
  for (let m = 0; m < GEMINI_MODELS.length; m++) {
    const modelIdx = (lastModel + m) % GEMINI_MODELS.length;
    const model = GEMINI_MODELS[modelIdx];

    for (let e = 0; e < API_ENDPOINTS.length; e++) {
      const endpointIdx = (m === 0 ? lastEndpoint + e : e) % API_ENDPOINTS.length;
      const url = API_ENDPOINTS[endpointIdx](model, apiKey);

      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 15000);

        const response = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: bodyStr,
          signal: controller.signal,
        });

        clearTimeout(timeout);

        if (response.status === 503 || response.status === 429) {
          // Model overloaded — skip to next model
          errors.push(`${model} EP${endpointIdx + 1}: ${response.status} overloaded`);
          break;
        }

        if (response.status === 404) {
          // Model not available — skip to next model
          errors.push(`${model}: 404 not available`);
          break;
        }

        if (!response.ok) {
          errors.push(`${model} EP${endpointIdx + 1}: HTTP ${response.status}`);
          continue;
        }

        const data = await response.json();
        const candidates = data?.candidates;
        if (!candidates || candidates.length === 0) {
          errors.push(`${model} EP${endpointIdx + 1}: No candidates`);
          continue;
        }

        const textContent = candidates[0]?.content?.parts?.[0]?.text;
        if (!textContent) {
          errors.push(`${model} EP${endpointIdx + 1}: No text`);
          continue;
        }

        const result = parseGeminiJson(textContent);
        if (!validateResult(result)) {
          errors.push(`${model} EP${endpointIdx + 1}: Invalid JSON`);
          continue;
        }

        // Save working model + endpoint for next time
        chrome.storage.local.set({
          last_working_model: modelIdx,
          last_working_endpoint: endpointIdx,
        });
        return result;

      } catch (err) {
        errors.push(`${model} EP${endpointIdx + 1}: ${err.message}`);
        continue;
      }
    }
  }

  throw new Error(`All models/endpoints failed: ${errors.join(" | ")}`);
}

// ─── Utility: Save result ───────────────────────────────────────────────────────

function saveResult(result) {
  return new Promise((resolve) => {
    const key = `r_${Date.now()}`;
    chrome.storage.local.set({ [key]: { ...result, t: Date.now() } }, () => resolve(key));
  });
}

// ─── Utility: Send progress to content script ───────────────────────────────────

function sendProgress(tabId, step) {
  if (!tabId) return;
  try {
    chrome.tabs.sendMessage(tabId, { action: "progress", step });
  } catch (e) { /* ignore */ }
}

// ─── Core solve pipeline (shared by message + hotkey) ───────────────────────────

async function solvePipeline(tabId) {
  sendProgress(tabId, "init");
  await initializeKeys();

  sendProgress(tabId, "capture");
  const dataUrl = await captureTab();
  const base64Image = stripDataUrlPrefix(dataUrl);

  sendProgress(tabId, "key");
  const apiKey = await getApiKey();

  sendProgress(tabId, "sending");
  const result = await callGeminiApi(base64Image, apiKey);

  sendProgress(tabId, "saving");
  await saveResult(result);

  sendProgress(tabId, "done");
  return result;
}

// ─── Message listener (from content-script button click) ────────────────────────

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action !== "captureNow") return false;

  (async () => {
    try {
      const result = await solvePipeline(sender.tab?.id);
      sendResponse({ result });
    } catch (err) {
      sendProgress(sender.tab?.id, "error");
      sendResponse({ error: err.message });
    }
  })();

  return true;
});

// ─── Hotkey listener (Ctrl+Shift+S) ─────────────────────────────────────────────

chrome.commands.onCommand.addListener((command) => {
  if (command !== "solve-quiz") return;

  (async () => {
    try {
      // Get active tab
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab) return;

      const result = await solvePipeline(tab.id);
      const options = result.options || [];
      const correctAnswer = result.correctAnswer || "";

      // Map correct answer to letter
      const letters = ["A", "B", "C", "D"];
      const idx = options.findIndex(
        (opt) => opt.trim().toLowerCase() === correctAnswer.trim().toLowerCase()
      );
      const letter = idx !== -1 ? letters[idx] : correctAnswer;

      // Send result to content script for display
      chrome.tabs.sendMessage(tab.id, {
        action: "displayAnswer",
        letter: letter,
      });
    } catch (err) {
      sendProgress(tab.id, "error");
    }
  })();
});
