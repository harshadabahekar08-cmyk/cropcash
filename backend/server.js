const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const dns = require("dns");
const fs = require("fs");
const path = require("path");

if (typeof dns.setDefaultResultOrder === "function") {
  dns.setDefaultResultOrder("ipv4first");
}

// Load .env from backend/.env, root .env, or Render Secret Files (/etc/secrets/.env)
[
  path.join(__dirname, ".env"),
  path.join(__dirname, "..", ".env"),
  "/etc/secrets/.env"
].forEach((envPath) => {
  try {
    if (fs.existsSync(envPath)) {
      require("dotenv").config({ path: envPath });
    }
  } catch (err) {
    // Ignore inaccessible paths
  }
});

const { processIncomingMessage } = require("./services/responseHandler");
const { isValidIncomingMessage } = require("./services/safetyValidator");
const { evaluatePriceAlerts, getAllAlertsSummary } = require("./services/priceAlertService");
const {
  renderDemoPageHTML,
  generateQRCodeBuffer,
  generateQRCodeSVG,
  getWhatsAppPublicConfig
} = require("./services/demoService");

const app = express();

/**
 * Safely resolves an environment variable by checking multiple aliases and case-insensitivity
 * @param {...string} keys - Candidate environment variable keys
 * @returns {string} Sanitized string value (without surrounding quotes or whitespace)
 */
function getEnvSafe(...keys) {
  for (const k of keys) {
    // 1. Direct standard key lookup
    if (process.env[k] && typeof process.env[k] === "string" && process.env[k].trim()) {
      return process.env[k].trim().replace(/^["']|["']$/g, "");
    }
    // 2. Case-insensitive exact key lookup
    const lowerKey = k.toLowerCase();
    const match = Object.keys(process.env).find((envKey) => envKey.toLowerCase() === lowerKey);
    if (match && process.env[match] && typeof process.env[match] === "string" && process.env[match].trim()) {
      return process.env[match].trim().replace(/^["']|["']$/g, "");
    }
    // 3. Container fallback: handles keys where value was merged with key name (e.g., KEYvalue or KEY=value)
    const mergedKey = Object.keys(process.env).find((envKey) => {
      const lower = envKey.toLowerCase();
      return lower.startsWith(lowerKey) && lower.length > lowerKey.length;
    });
    if (mergedKey) {
      let extracted = mergedKey.slice(k.length);
      if (extracted.startsWith("=") || extracted.startsWith(":")) {
        extracted = extracted.slice(1);
      }
      extracted = extracted.trim().replace(/^["']|["']$/g, "");
      if (extracted) {
        return extracted;
      }
    }
  }
  return "";
}

function sanitizeTokenString(raw) {
  if (!raw || typeof raw !== "string") return "";
  return raw
    .trim()
    .replace(/^["']|["']$/g, "")
    .replace(/^Bearer\s+/i, "")
    .replace(/[\r\n]+/g, "")
    .trim();
}

const ACCESS_TOKEN_KEYS = ["ACCESS_TOKEN", "WHATSAPP_ACCESS_TOKEN", "META_ACCESS_TOKEN", "GRAPH_API_TOKEN", "WHATSAPP_TOKEN"];
const PHONE_NUMBER_KEYS = ["PHONE_NUMBER_ID", "WHATSAPP_PHONE_NUMBER_ID", "META_PHONE_NUMBER_ID", "PHONE_ID"];
let preferredAccessTokenKey = null;

function getEnvCandidates(keys) {
  const results = [];
  const seenValues = new Set();
  for (const key of keys) {
    const val = sanitizeTokenString(getEnvSafe(key));
    if (val) {
      results.push({ key, value: val, isDuplicateValue: seenValues.has(val) });
      seenValues.add(val);
    }
  }
  return results;
}

// Normalize aliases into standard keys on process.env so all sub-services have them
const standardKeyAliases = {
  VERIFY_TOKEN: ["WHATSAPP_VERIFY_TOKEN", "META_VERIFY_TOKEN", "WEBHOOK_VERIFY_TOKEN"],
  ACCESS_TOKEN: ["WHATSAPP_ACCESS_TOKEN", "META_ACCESS_TOKEN", "GRAPH_API_TOKEN", "WHATSAPP_TOKEN"],
  PHONE_NUMBER_ID: ["WHATSAPP_PHONE_NUMBER_ID", "META_PHONE_NUMBER_ID", "PHONE_ID"],
  APP_SECRET: ["META_APP_SECRET", "WHATSAPP_APP_SECRET"],
  DATA_GOV_IN_API_KEY: ["DATA_GOV_KEY", "AGMARKNET_API_KEY", "MANDI_API_KEY"],
  GEMINI_API_KEY: ["GOOGLE_API_KEY", "GEMINI_KEY"]
};

for (const [standardKey, aliases] of Object.entries(standardKeyAliases)) {
  const resolved = getEnvSafe(standardKey, ...aliases);
  if (resolved && !process.env[standardKey]) {
    process.env[standardKey] = resolved;
  }
}

function verifyMetaSignature(req) {
  const appSecret = getEnvSafe("APP_SECRET", "META_APP_SECRET", "WHATSAPP_APP_SECRET");
  const signature = req.headers["x-hub-signature-256"];

  // If no APP_SECRET is configured, permit request
  if (!appSecret) {
    return true;
  }

  // If signature header is not sent (e.g., local tests), permit request
  if (!signature) {
    return true;
  }

  if (!req.rawBody) {
    return true;
  }

  try {
    const expectedSignature =
      "sha256=" +
      crypto
        .createHmac("sha256", appSecret)
        .update(req.rawBody)
        .digest("hex");

    if (signature.length !== expectedSignature.length) {
      console.error(`[Webhook Security Mismatch] Signature length: ${signature.length} vs Expected: ${expectedSignature.length}`);
      return false;
    }

    const isValid = crypto.timingSafeEqual(
      Buffer.from(signature.toLowerCase()),
      Buffer.from(expectedSignature.toLowerCase())
    );

    if (!isValid) {
      console.error(`[Webhook Security Mismatch] Signature does not match expected HMAC for configured APP_SECRET.`);
    }

    return isValid;
  } catch (err) {
    console.error("Signature verification error:", err?.message || err);
    return false;
  }
}

app.use(cors());

app.use(
  express.json({
    verify: (req, res, buf) => {
      req.rawBody = buf;
    },
  })
);

// Gracefully log malformed JSON payloads from webhooks
app.use((err, req, res, next) => {
  if (err instanceof SyntaxError && err.status === 400 && "body" in err) {
    console.error(`[Webhook Body Error] Malformed JSON received: ${err.message}`);
    return res.status(400).json({ error: "Malformed JSON payload" });
  }
  next();
});

// Home
app.get("/", (req, res) => {
  if (req.headers.accept && req.headers.accept.includes("text/html")) {
    return res.redirect("/demo");
  }
  res.send("CropCash Backend is running! Visit /demo for WhatsApp Chatbot demo portal & QR code.");
});

// Public Demo Access Portal
app.get("/demo", async (req, res) => {
  try {
    const html = await renderDemoPageHTML();
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(html);
  } catch (err) {
    console.error("Error rendering demo page:", err);
    res.status(500).send("Error rendering demo page");
  }
});

// Dynamic QR Code Generator endpoint (PNG or SVG)
app.get("/api/qr", async (req, res) => {
  try {
    const format = (req.query.format || "png").toLowerCase();
    const download = req.query.download === "true";

    if (download) {
      res.setHeader("Content-Disposition", 'attachment; filename="cropcash_whatsapp_qr.png"');
    }

    if (format === "svg") {
      const svg = await generateQRCodeSVG();
      res.setHeader("Content-Type", "image/svg+xml");
      return res.send(svg);
    } else {
      const size = Math.min(Math.max(Number(req.query.size) || 600, 200), 1200);
      const buffer = await generateQRCodeBuffer(size);
      res.setHeader("Content-Type", "image/png");
      return res.send(buffer);
    }
  } catch (err) {
    console.error("Error generating QR code:", err);
    res.status(500).send("Error generating QR code");
  }
});

// WhatsApp Link & Configuration details API
app.get("/api/chat-link", (req, res) => {
  try {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    res.setHeader("Pragma", "no-cache");
    const config = getWhatsAppPublicConfig();
    res.json(config);
  } catch (err) {
    res.status(500).json({ error: "Failed to resolve WhatsApp link" });
  }
});

// Live Fallback Interactive Web Demo API (uses real CropCash responseHandler pipeline)
app.post("/api/demo/chat", async (req, res) => {
  try {
    const rawMessage = typeof req.body?.message === "string" ? req.body.message.trim().slice(0, 1000) : "";
    const buttonId = typeof req.body?.buttonId === "string" ? req.body.buttonId.trim().slice(0, 200) : "";
    const title = typeof req.body?.title === "string" ? req.body.title.trim().slice(0, 200) : rawMessage;
    const rawSession = typeof req.body?.sessionId === "string" ? req.body.sessionId.replace(/[^0-9A-Za-z_]/g, "") : "";
    const userId = rawSession ? `demo_${rawSession.slice(0, 32)}` : "demo_web_visitor";

    if (!rawMessage && !buttonId) {
      return res.status(400).json({ ok: false, error: "Message or button selection is required" });
    }

    const incomingMsg = buttonId
      ? {
          from: userId,
          type: "interactive",
          interactive: buttonId.startsWith("btn_")
            ? { type: "button_reply", button_reply: { id: buttonId, title: title || rawMessage } }
            : { type: "list_reply", list_reply: { id: buttonId, title: title || rawMessage } }
        }
      : {
          from: userId,
          type: "text",
          text: { body: rawMessage }
        };

    const result = await processIncomingMessage(incomingMsg, userId);
    return res.json({
      ok: true,
      replyText: result.replyText,
      lang: result.lang,
      type: result.type,
      intent: result.intent || null,
      interactive: result.interactive || null,
      followUpInteractive: result.followUpInteractive || null
    });
  } catch (err) {
    console.error("[Demo Chat Error]:", err?.message || err);
    return res.status(500).json({ ok: false, error: "Unable to process demo query" });
  }
});

// Price Alerts summary & manual trigger endpoints (zero PII / secrets exposed)
app.get("/api/alerts", (req, res) => {
  const alerts = getAllAlertsSummary();
  res.json({ count: alerts.length, alerts });
});

app.post("/api/alerts/trigger", async (req, res) => {
  try {
    const result = await triggerPriceAlertCycle();
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ ok: false, error: err?.message || "Failed to evaluate price alerts" });
  }
});

// Health check endpoint
app.get("/health", (req, res) => {
  const verifyToken = getEnvSafe("VERIFY_TOKEN", "WHATSAPP_VERIFY_TOKEN", "META_VERIFY_TOKEN", "WEBHOOK_VERIFY_TOKEN");
  const accessToken = getEnvSafe("ACCESS_TOKEN", "WHATSAPP_ACCESS_TOKEN", "META_ACCESS_TOKEN", "GRAPH_API_TOKEN", "WHATSAPP_TOKEN");
  const phoneNumberId = getEnvSafe("PHONE_NUMBER_ID", "WHATSAPP_PHONE_NUMBER_ID", "META_PHONE_NUMBER_ID", "PHONE_ID");
  const appSecret = getEnvSafe("APP_SECRET", "META_APP_SECRET", "WHATSAPP_APP_SECRET");
  const dataGovKey = getEnvSafe("DATA_GOV_IN_API_KEY", "DATA_GOV_KEY", "AGMARKNET_API_KEY", "MANDI_API_KEY");
  const geminiKey = getEnvSafe("GEMINI_API_KEY", "GOOGLE_API_KEY", "GEMINI_KEY");

  res.status(200).json({
    status: "ok",
    service: "CropCash Backend",
    deployedCommit: process.env.RENDER_GIT_COMMIT || null,
    uptime: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
    environment: {
      nodeEnv: process.env.NODE_ENV || "development",
      hasVerifyToken: Boolean(verifyToken),
      hasAccessToken: Boolean(accessToken),
      hasPhoneNumberId: Boolean(phoneNumberId),
      hasAppSecret: Boolean(appSecret),
      hasDataGovKey: Boolean(dataGovKey),
      hasGeminiKey: Boolean(geminiKey),
      verifyTokenLength: verifyToken ? verifyToken.length : 0,
      accessTokenLength: accessToken ? accessToken.length : 0,
      phoneNumberIdLength: phoneNumberId ? phoneNumberId.length : 0,
      secretFileExists: {
        backendEnv: fs.existsSync(path.join(__dirname, ".env")),
        rootEnv: fs.existsSync(path.join(__dirname, "..", ".env")),
        renderSecretEnv: fs.existsSync("/etc/secrets/.env")
      }
    }
  });
});

// Non-secret Meta Cloud API connectivity & permissions diagnostic endpoint
app.get("/health/meta", async (req, res) => {
  const tokenCandidates = getEnvCandidates(ACCESS_TOKEN_KEYS);
  const phoneCandidates = getEnvCandidates(PHONE_NUMBER_KEYS);
  const apiVersion = (process.env.GRAPH_API_VERSION || "v21.0").trim().replace(/^["']|["']$/g, "");

  if (tokenCandidates.length === 0 || phoneCandidates.length === 0) {
    return res.status(500).json({
      ok: false,
      reason: "Missing ACCESS_TOKEN or PHONE_NUMBER_ID in environment",
      hasAccessToken: tokenCandidates.length > 0,
      hasPhoneNumberId: phoneCandidates.length > 0
    });
  }

  let accessToken = tokenCandidates[0].value;
  let activeTokenKey = tokenCandidates[0].key;
  const phoneNumberId = phoneCandidates[0].value;

  try {
    // If multiple distinct access token aliases exist, prefer one with WABA access
    const distinctTokens = tokenCandidates.filter((c) => !c.isDuplicateValue);
    const aliasDiagnostics = [];

    for (const candidate of distinctTokens) {
      const [dbgR, wabaR] = await Promise.all([
        fetch(`https://graph.facebook.com/${apiVersion}/debug_token?input_token=${encodeURIComponent(candidate.value)}&access_token=${encodeURIComponent(candidate.value)}`),
        fetch(`https://graph.facebook.com/${apiVersion}/me/assigned_whatsapp_business_accounts?fields=id,name`, {
          headers: { Authorization: `Bearer ${candidate.value}` }
        })
      ]);
      const dbgJ = await dbgR.json().catch(() => ({}));
      const wabaJ = await wabaR.json().catch(() => ({}));
      const wabaCount = Array.isArray(wabaJ?.data) ? wabaJ.data.length : 0;
      aliasDiagnostics.push({
        key: candidate.key,
        length: candidate.value.length,
        isValid: Boolean(dbgJ?.data?.is_valid),
        issuedAt: dbgJ?.data?.issued_at ? new Date(dbgJ.data.issued_at * 1000).toISOString() : null,
        assignedWabaCount: wabaCount
      });
      if (wabaCount > 0) {
        preferredAccessTokenKey = candidate.key;
        if (activeTokenKey === tokenCandidates[0].key) {
          accessToken = candidate.value;
          activeTokenKey = candidate.key;
        }
      }
    }

    const [meRes, dbgRes, bizRes, wabaRes, phoneRes] = await Promise.all([
      fetch(`https://graph.facebook.com/${apiVersion}/me?fields=id,name`, {
        headers: { Authorization: `Bearer ${accessToken}` }
      }),
      fetch(`https://graph.facebook.com/${apiVersion}/debug_token?input_token=${encodeURIComponent(accessToken)}&access_token=${encodeURIComponent(accessToken)}`),
      fetch(`https://graph.facebook.com/${apiVersion}/me/businesses?fields=id,name`, {
        headers: { Authorization: `Bearer ${accessToken}` }
      }),
      fetch(`https://graph.facebook.com/${apiVersion}/me/assigned_whatsapp_business_accounts?fields=id,name,phone_numbers{id,display_phone_number,verified_name,status,code_verification_status},subscribed_apps`, {
        headers: { Authorization: `Bearer ${accessToken}` }
      }),
      fetch(`https://graph.facebook.com/${apiVersion}/${phoneNumberId}?fields=id,display_phone_number,verified_name,status,code_verification_status`, {
        headers: { Authorization: `Bearer ${accessToken}` }
      })
    ]);

    const meData = await meRes.json().catch(() => ({}));
    const dbgData = await dbgRes.json().catch(() => ({}));
    const bizData = await bizRes.json().catch(() => ({}));
    const wabaData = await wabaRes.json().catch(() => ({}));
    const phoneData = await phoneRes.json().catch(() => ({}));

    const assignedWabas = Array.isArray(wabaData?.data) ? wabaData.data : [];
    const businesses = Array.isArray(bizData?.data) ? bizData.data : [];
    const phoneOk = phoneRes.ok;
    const tokenMeta = dbgData?.data || null;

    return res.status(phoneOk ? 200 : 502).json({
      ok: phoneOk,
      apiVersion,
      activeTokenKey,
      presentAccessTokenKeys: aliasDiagnostics,
      presentPhoneNumberKeys: phoneCandidates.map((p) => ({ key: p.key, maskedId: maskIdentifier(p.value) })),
      configuredPhoneNumberId: maskIdentifier(phoneNumberId),
      tokenMetadata: tokenMeta
        ? {
            type: tokenMeta.type || null,
            application: tokenMeta.application || null,
            isValid: Boolean(tokenMeta.is_valid),
            issuedAt: tokenMeta.issued_at ? new Date(tokenMeta.issued_at * 1000).toISOString() : null,
            expiresAt: tokenMeta.expires_at ? new Date(tokenMeta.expires_at * 1000).toISOString() : "never",
            scopes: Array.isArray(tokenMeta.scopes) ? tokenMeta.scopes : [],
            granularScopes: Array.isArray(tokenMeta.granular_scopes)
              ? tokenMeta.granular_scopes.map((g) => ({
                  scope: g.scope,
                  targetIds: Array.isArray(g.target_ids) ? g.target_ids.map(maskIdentifier) : []
                }))
              : []
          }
        : sanitizeMetaError(dbgData),
      systemUser: meRes.ok ? { id: maskIdentifier(meData.id), name: meData.name } : sanitizeMetaError(meData),
      assignedBusinessCount: businesses.length,
      assignedWabaCount: assignedWabas.length,
      wabas: assignedWabas.map((w) => ({
        id: maskIdentifier(w.id),
        name: w.name || null,
        subscribedAppsCount: Array.isArray(w.subscribed_apps?.data) ? w.subscribed_apps.data.length : 0,
        phoneNumbers: Array.isArray(w.phone_numbers?.data)
          ? w.phone_numbers.data.map((p) => ({
              id: maskIdentifier(p.id),
              matchesConfiguredId: p.id === phoneNumberId,
              displayPhoneNumber: p.display_phone_number || null,
              verifiedName: p.verified_name || null,
              status: p.status || null,
              codeVerificationStatus: p.code_verification_status || null
            }))
          : []
      })),
      phoneAccess: phoneOk
        ? {
            id: maskIdentifier(phoneData.id),
            displayPhoneNumber: phoneData.display_phone_number || null,
            verifiedName: phoneData.verified_name || null,
            status: phoneData.status || null,
            codeVerificationStatus: phoneData.code_verification_status || null
          }
        : sanitizeMetaError(phoneData)
    });
  } catch (err) {
    return res.status(502).json({
      ok: false,
      error: err?.message || "Failed to reach Meta Graph API"
    });
  }
});

// WhatsApp Webhook Verification
app.get("/webhook", (req, res) => {
  const expectedToken = getEnvSafe("VERIFY_TOKEN", "WHATSAPP_VERIFY_TOKEN", "META_VERIFY_TOKEN", "WEBHOOK_VERIFY_TOKEN");

  const mode = req.query["hub.mode"];
  const receivedToken = (req.query["hub.verify_token"] || "").trim().replace(/^["']|["']$/g, "");
  const challenge = req.query["hub.challenge"];

  console.log(`[Webhook Verification] Mode: ${mode} | Token Received: ${receivedToken ? "YES" : "NO"} (len: ${receivedToken.length}) | Expected Token Configured: ${expectedToken ? "YES" : "NO"} (len: ${expectedToken.length})`);

  if (mode === "subscribe" && receivedToken && receivedToken === expectedToken) {
    console.log("✅ Webhook verified successfully with Meta challenge!");
    return res.status(200).send(challenge);
  } else {
    console.error(`❌ Webhook verification failed: Token mismatch (Received len ${receivedToken.length} vs Expected len ${expectedToken.length}) or invalid mode (${mode}).`);
    return res.sendStatus(403);
  }
});

// ============================================================================
// DEDUPLICATION & PRIVACY HELPERS
// ============================================================================

// In-memory deduplication cache for WhatsApp message IDs (TTL: 10 minutes)
// Entry: { state: 'processing' | 'completed', timestamp: number }
const processedMessageIds = new Map();
const DEDUP_TTL_MS = 10 * 60 * 1000;

function cleanupStaleMessageIds() {
  const now = Date.now();
  for (const [id, entry] of processedMessageIds.entries()) {
    if (now - entry.timestamp > DEDUP_TTL_MS) {
      processedMessageIds.delete(id);
    }
  }
}

/**
 * Attempts to acquire processing lock for messageId.
 * Returns true if acquired (caller must process), false if already processing or completed.
 */
function acquireMessageLock(messageId) {
  if (!messageId) return true;
  cleanupStaleMessageIds();
  const existing = processedMessageIds.get(messageId);
  if (existing) {
    return false;
  }
  processedMessageIds.set(messageId, { state: "processing", timestamp: Date.now() });
  return true;
}

function markMessageCompleted(messageId) {
  if (!messageId) return;
  processedMessageIds.set(messageId, { state: "completed", timestamp: Date.now() });
}

function releaseMessageLock(messageId) {
  if (!messageId) return;
  processedMessageIds.delete(messageId);
}

function maskPhoneNumber(phone) {
  if (!phone) return "unknown";
  const str = String(phone).trim();
  if (str.length <= 4) return "****";
  return str.slice(0, 4) + "*".repeat(Math.max(0, str.length - 8)) + str.slice(-4);
}

function maskIdentifier(id) {
  if (!id) return "N/A";
  const str = String(id).trim();
  if (str.length <= 4) return "****";
  return str.slice(0, 4) + "*".repeat(Math.max(0, str.length - 8)) + str.slice(-4);
}

function sanitizeMetaError(errorObj) {
  if (!errorObj) return { message: "Unknown error" };
  const err = errorObj.error || errorObj;
  const rawMsg = String(err.message || "Unknown error");
  const sanitizedMsg = rawMsg
    .replace(/EA[A-Za-z0-9_-]+/g, "[REDACTED_TOKEN]")
    .replace(/sha256=[a-f0-9]+/gi, "[REDACTED_SIG]");
  return {
    message: sanitizedMsg,
    type: err.type || undefined,
    code: err.code || undefined,
    error_subcode: err.error_subcode || undefined,
    fbtrace_id: err.fbtrace_id || undefined
  };
}

// ============================================================================
// OUTBOUND WHATSAPP SEND HELPER WITH BOUNDED TIMEOUT & RETRY STRATEGY
// ============================================================================
const OUTBOUND_TIMEOUT_MS = 10000;

async function sendWhatsAppReply({
  phoneNumberId,
  accessToken,
  apiVersion = "v21.0",
  to,
  replyText,
  interactive,
  fetchFn = fetch
}) {
  const url = `https://graph.facebook.com/${apiVersion}/${phoneNumberId}/messages`;
  let requestPayload;
  if (interactive) {
    requestPayload = {
      messaging_product: "whatsapp",
      to,
      type: "interactive",
      interactive
    };
  } else {
    requestPayload = {
      messaging_product: "whatsapp",
      to,
      type: "text",
      text: { body: replyText }
    };
  }
  const body = JSON.stringify(requestPayload);

  const headers = {
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json"
  };

  const executeSend = async () => {
    let timer;
    const controller = new AbortController();
    timer = setTimeout(() => controller.abort(), OUTBOUND_TIMEOUT_MS);

    try {
      const response = await fetchFn(url, {
        method: "POST",
        headers,
        body,
        signal: controller.signal
      });
      clearTimeout(timer);

      let responseData = null;
      try {
        responseData = await response.json();
      } catch (parseErr) {
        responseData = { message: "Could not parse JSON response" };
      }

      if (!response.ok) {
        const sanitized = sanitizeMetaError(responseData);
        return {
          ok: false,
          status: response.status,
          statusText: response.statusText,
          error: sanitized,
          isTransient: response.status >= 500
        };
      }

      return {
        ok: true,
        status: response.status,
        messageId: responseData?.messages?.[0]?.id || null
      };
    } catch (err) {
      clearTimeout(timer);
      const isTimeout = err.name === "AbortError" || err.code === "ABORT_ERR";
      return {
        ok: false,
        status: 0,
        statusText: isTimeout ? "Request Timeout" : "Network Error",
        error: { message: isTimeout ? `Outbound request timed out after ${OUTBOUND_TIMEOUT_MS}ms` : err.message },
        isTimeout,
        isTransient: !isTimeout // Network errors may be transient, timeouts may have reached Meta
      };
    }
  };

  let result = await executeSend();

  // Retry at most once only for transient server errors (HTTP 5xx), NOT on timeouts or 4xx client errors
  if (!result.ok && result.isTransient && !result.isTimeout) {
    console.warn(`[WhatsApp API] Transient server failure (HTTP ${result.status}). Retrying once after 1s...`);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    result = await executeSend();
  }

  return result;
}

// ============================================================================
// ASYNC WEBHOOK PAYLOAD PROCESSOR
// ============================================================================
async function processSingleIncomingMessage(message, containerValue, customFetch) {
  const messageType = message?.type || (message?.text ? "text" : "unknown");

  if (!message || !isValidIncomingMessage(message)) {
    console.warn(`[Webhook Warning] Rejected incoming message of type "${messageType}": does not contain valid text, interactive payload, or supported media.`);
    return { status: "rejected_invalid_message", type: messageType };
  }

  const messageId = message.id || null;

  // Deduplicate message ID to prevent duplicate replies from network retries
  if (messageId && !acquireMessageLock(messageId)) {
    console.log(`[Duplicate Webhook] Skipping duplicate or currently processing message ID: ${messageId}`);
    return { status: "duplicate_skipped", messageId };
  }

  let from = null;
  let phoneNumberId = null;
  let accessToken = null;
  const apiVersion = (process.env.GRAPH_API_VERSION || "v21.0").trim().replace(/^["']|["']$/g, "");

  try {
    const rawFrom = message.from || containerValue?.contacts?.[0]?.wa_id || containerValue?.from;
    from = rawFrom ? String(rawFrom).replace(/[^0-9]/g, "") : null;

    const messageText =
      message.text?.body ||
      message.interactive?.button_reply?.title ||
      message.interactive?.list_reply?.title ||
      message.button?.text ||
      "";

    console.log(`[Webhook Received] Sender: ${maskPhoneNumber(from)} | Type: ${messageType} | Length: ${messageText.length} chars`);

    if (!from) {
      console.error("❌ Configuration error: Missing sender phone number ('from'). Cannot reply.");
      releaseMessageLock(messageId);
      return { status: "error_missing_from" };
    }

    phoneNumberId = (
      containerValue?.metadata?.phone_number_id ||
      getEnvSafe("PHONE_NUMBER_ID", "WHATSAPP_PHONE_NUMBER_ID", "META_PHONE_NUMBER_ID", "PHONE_ID")
    ).trim().replace(/^["']|["']$/g, "");

    const distinctTokens = getEnvCandidates(ACCESS_TOKEN_KEYS).filter((c) => !c.isDuplicateValue);
    if (preferredAccessTokenKey) {
      const idx = distinctTokens.findIndex((t) => t.key === preferredAccessTokenKey);
      if (idx > 0) {
        const [pref] = distinctTokens.splice(idx, 1);
        distinctTokens.unshift(pref);
      }
    }
    accessToken = distinctTokens[0]?.value || "";

    if (!phoneNumberId || !accessToken) {
      if (!phoneNumberId) {
        console.error("❌ Configuration missing: PHONE_NUMBER_ID is not configured in environment or webhook metadata.");
      }
      if (!accessToken) {
        console.error("❌ Configuration missing: ACCESS_TOKEN is not configured in environment.");
      }
      releaseMessageLock(messageId);
      return { status: "error_missing_credentials" };
    }

    // Process Message through CropCash AI & Decision Pipeline
    const { replyText, lang, type, intent, interactive, followUpInteractive } = await processIncomingMessage(message, from);
    console.log(`[Response Generated] Language: ${lang} | Intent: ${intent || "N/A"} | Length: ${replyText ? replyText.length : 0} chars | Interactive: ${Boolean(interactive || followUpInteractive)}`);

    // Send Reply to WhatsApp Cloud API (if primary alias fails 400/401 and another distinct token alias exists, fail over)
    let sendResult = { ok: true, status: 200, messageId: null };
    const dispatchWithToken = async (tok) => {
      if (interactive) {
        return sendWhatsAppReply({
          phoneNumberId,
          accessToken: tok,
          apiVersion,
          to: from,
          interactive,
          fetchFn: customFetch
        });
      }
      if (replyText) {
        const primary = await sendWhatsAppReply({
          phoneNumberId,
          accessToken: tok,
          apiVersion,
          to: from,
          replyText,
          fetchFn: customFetch
        });
        if (primary.ok && followUpInteractive) {
          console.log(`[WhatsApp API Request] Dispatching follow-up interactive buttons to ${maskPhoneNumber(from)}...`);
          const followUpResult = await sendWhatsAppReply({
            phoneNumberId,
            accessToken: tok,
            apiVersion,
            to: from,
            interactive: followUpInteractive,
            fetchFn: customFetch
          });
          if (!followUpResult.ok) {
            console.warn(`[WhatsApp API Follow-up Warning] HTTP ${followUpResult.status}:`, JSON.stringify(followUpResult.error));
          }
        }
        return primary;
      }
      return { ok: true, status: 200, messageId: null };
    };

    if (interactive || replyText) {
      console.log(`[WhatsApp API Request] Dispatching ${interactive ? "interactive message" : "reply"} to ${maskPhoneNumber(from)} via Phone ID: ${maskIdentifier(phoneNumberId)}...`);
      sendResult = await dispatchWithToken(accessToken);

      if (!sendResult.ok && (sendResult.status === 400 || sendResult.status === 401) && distinctTokens.length > 1) {
        for (let i = 1; i < distinctTokens.length; i++) {
          const alt = distinctTokens[i];
          console.warn(`[WhatsApp Auth Failover] Primary token failed (${sendResult.status}); trying alternate alias ${alt.key}...`);
          const altRes = await dispatchWithToken(alt.value);
          if (altRes.ok) {
            preferredAccessTokenKey = alt.key;
            accessToken = alt.value;
            sendResult = altRes;
            break;
          }
        }
      }
    }

    if (!sendResult.ok) {
      console.error(`[WhatsApp API Error] HTTP ${sendResult.status} ${sendResult.statusText}:`, JSON.stringify(sendResult.error));
      if (sendResult.error?.code === 131047) {
        console.warn("⚠️ Meta Error 131047: 24-hour customer service window is closed.");
      } else if (sendResult.error?.code === 131030) {
        console.warn("⚠️ Meta Error 131030: Recipient phone number is not registered in Meta Developer Dashboard 'To' list.");
      } else if (sendResult.error?.code === 190) {
        console.warn("⚠️ Meta Error 190: Access token is invalid or expired.");
      } else if (sendResult.error?.code === 100 && sendResult.error?.error_subcode === 33) {
        console.warn("⚠️ Meta Error 100/33: PHONE_NUMBER_ID does not exist or System User lacks assigned WhatsApp Business Account (WABA) permission in Meta Business Portfolio.");
      } else if (sendResult.error?.code === 131026) {
        console.warn("⚠️ Meta Error 131026: Recipient WhatsApp account is undeliverable.");
      }

      // Outbound reply failed! Release lock so subsequent valid retry can succeed
      releaseMessageLock(messageId);
      return { status: "outbound_failed", error: sendResult.error, httpStatus: sendResult.status };
    }

    // Outbound reply succeeded! Permanently mark completed
    markMessageCompleted(messageId);
    console.log(`[WhatsApp API Success] HTTP ${sendResult.status} | Sent Message ID: ${sendResult.messageId || "N/A"}`);
    return { status: "success", messageId: sendResult.messageId };

  } catch (error) {
    console.error("❌ Error processing WhatsApp message:", error?.message || error);
    releaseMessageLock(messageId);

    // Attempt graceful fallback notice to user if sender and credentials exist
    const envPhone = getEnvSafe("PHONE_NUMBER_ID", "WHATSAPP_PHONE_NUMBER_ID", "META_PHONE_NUMBER_ID", "PHONE_ID");
    const envToken = getEnvSafe("ACCESS_TOKEN", "WHATSAPP_ACCESS_TOKEN", "META_ACCESS_TOKEN", "GRAPH_API_TOKEN", "WHATSAPP_TOKEN");
    if (from && (phoneNumberId || envPhone) && (accessToken || envToken)) {
      try {
        const fallbackPhoneId = phoneNumberId || envPhone;
        const fallbackToken = accessToken || envToken;
        await sendWhatsAppReply({
          phoneNumberId: fallbackPhoneId,
          accessToken: fallbackToken,
          apiVersion,
          to: from,
          replyText: "🌾 क्षमस्व, तांत्रिक कारणास्तव माहिती मिळण्यात अडचण येत आहे. कृपया थोड्या वेळाने पुन्हा प्रयत्न करा किंवा दुसरे पीक/बाजार समिती विचारा. / We are experiencing a temporary issue retrieving data. Please try again shortly.",
          fetchFn: customFetch
        });
      } catch (fallbackErr) {
        console.error("❌ Failed to dispatch fallback error notice to user:", fallbackErr?.message || fallbackErr);
      }
    }
    return { status: "exception_caught", error: error?.message || error };
  }
}

async function handleIncomingWebhookPayload(body, options = {}) {
  const customFetch = options.fetchFn || fetch;
  const entries = Array.isArray(body?.entry) ? body.entry : body?.entry ? [body.entry] : [];

  if (entries.length === 0 && !body?.type && !body?.text && !body?.messages) {
    console.warn("[Webhook Warning] Empty webhook payload received with no entries.");
    return { status: "empty_payload" };
  }

  let lastResult = { status: "no_messages_or_statuses" };

  for (const entry of entries) {
    const changes = Array.isArray(entry?.changes) ? entry.changes : entry?.changes ? [entry.changes] : [];

    for (const change of changes) {
      const value = change?.value;
      if (!value) continue;

      // 1. Process Messages FIRST
      const messages = Array.isArray(value.messages) ? value.messages : value.messages ? [value.messages] : [];
      if (messages.length > 0) {
        for (const message of messages) {
          lastResult = await processSingleIncomingMessage(message, value, customFetch);
        }
        continue;
      }

      // 2. Process Status Updates
      if (value.statuses && value.statuses.length > 0) {
        const statusObj = value.statuses[0];
        const statusRecipient = maskPhoneNumber(statusObj.recipient_id || statusObj.wa_id);
        console.log(`[WhatsApp Status Update] ${statusObj.status?.toUpperCase()} | Recipient: ${statusRecipient}`);
        if (statusObj.status === "failed" && statusObj.errors) {
          console.error(`[WhatsApp Status Error]:`, JSON.stringify(sanitizeMetaError(statusObj.errors[0] || statusObj.errors)));
        }
        lastResult = { status: "status_update_handled" };
      }
    }
  }

  // Fallback for flat simulated testing payloads (e.g. { type: 'text', text: { body: '...' }, from: '...' })
  if (lastResult.status === "no_messages_or_statuses" && (body?.type || body?.text || body?.messages)) {
    const rawMsg = body?.messages?.[0] || body;
    lastResult = await processSingleIncomingMessage(rawMsg, body, customFetch);
  }

  return lastResult;
}

// ============================================================================
// WHATSAPP WEBHOOK ROUTE
// ============================================================================
app.post("/webhook", async (req, res) => {
  const timestamp = new Date().toISOString();
  const hasSignature = Boolean(req.headers["x-hub-signature-256"]);
  console.log(`[Webhook Inbound] Received POST /webhook at ${timestamp} | Has Signature: ${hasSignature}`);

  if (!verifyMetaSignature(req)) {
    console.error(`[Webhook Security] Invalid Meta webhook signature at ${timestamp}`);
    if (process.env.NODE_ENV === "production") {
      return res.sendStatus(403);
    }
    console.warn(`[Webhook Security Warning] Non-fatal signature mismatch in development mode.`);
  }

  // 1. Acknowledge webhook immediately to Meta (prevents webhook timeouts & retry storms)
  res.sendStatus(200);

  // 2. Process message asynchronously in background
  handleIncomingWebhookPayload(req.body).catch((err) => {
    console.error("❌ Unexpected background processing failure:", err?.message || err);
  });
});

/**
 * Evaluates active crop price alerts and dispatches WhatsApp notifications via Meta Cloud API
 * @param {object} [options]
 * @returns {Promise<{ evaluated: number, triggered: number, notifications: Array<object> }>}
 */
async function triggerPriceAlertCycle(options = {}) {
  const phoneNumberId = getEnvSafe("PHONE_NUMBER_ID", "WHATSAPP_PHONE_NUMBER_ID", "META_PHONE_NUMBER_ID", "PHONE_ID");
  const accessToken = getEnvSafe("ACCESS_TOKEN", "WHATSAPP_ACCESS_TOKEN", "META_ACCESS_TOKEN", "GRAPH_API_TOKEN", "WHATSAPP_TOKEN");
  const apiVersion = (process.env.GRAPH_API_VERSION || "v21.0").trim().replace(/^["']|["']$/g, "");
  const customFetch = options.fetchFn || fetch;

  const canSend = Boolean(phoneNumberId && accessToken);
  const sendNotificationFn = canSend
    ? async ({ to, message }) =>
        sendWhatsAppReply({
          phoneNumberId,
          accessToken,
          apiVersion,
          to,
          replyText: message,
          fetchFn: customFetch
        })
    : null;

  return evaluatePriceAlerts({
    fetchFn: options.priceFetchFn,
    sendNotificationFn: options.sendNotificationFn || sendNotificationFn,
    now: options.now
  });
}

const PORT = process.env.PORT || 5000;
const PRICE_ALERT_INTERVAL_MS = 30 * 60 * 1000;

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`CropCash server running on port ${PORT}`);
  });

  const alertTimer = setInterval(() => {
    triggerPriceAlertCycle().catch((err) => {
      console.error("[PriceAlert Scheduler] Evaluation failed:", err?.message || err);
    });
  }, PRICE_ALERT_INTERVAL_MS);
  if (typeof alertTimer.unref === "function") {
    alertTimer.unref();
  }
}

module.exports = {
  app,
  verifyMetaSignature,
  sanitizeTokenString,
  handleIncomingWebhookPayload,
  sendWhatsAppReply,
  triggerPriceAlertCycle,
  acquireMessageLock,
  markMessageCompleted,
  releaseMessageLock,
  isDuplicateMessage: (id) => !acquireMessageLock(id),
  processedMessageIds,
  maskPhoneNumber,
  sanitizeMetaError
};