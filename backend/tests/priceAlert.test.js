/**
 * Test Suite: Price Alerts, Notifications & Interactive Scheme ID Routing
 */

const assert = require("assert");
const crypto = require("crypto");
require("dotenv").config({ path: require("path").join(__dirname, "../.env") });

const {
  PRICE_ALERTS,
  isPriceAlertIntent,
  extractAlertPrice,
  findBestRecordForAlert,
  evaluatePriceAlerts,
  clearUserAlerts,
  getUserAlerts
} = require("../services/priceAlertService");
const { processIncomingMessage, detectIntent } = require("../services/responseHandler");
const { resetSession } = require("../services/conversationStateService");
const { triggerPriceAlertCycle, handleIncomingWebhookPayload, verifyMetaSignature, sanitizeTokenString, app } = require("../server");
const { isValidIncomingMessage } = require("../services/safetyValidator");

let passed = 0;
let total = 0;

async function test(name, fn) {
  total++;
  try {
    await fn();
    console.log(` PASS  ${name}`);
    passed++;
  } catch (err) {
    console.error(` FAIL  ${name}`);
    console.error(err);
  }
}

async function runTests() {
  console.log("=== SUITE 1: PRICE ALERT INTENT & ENTITY PARSING ===");

  await test("Detects price alert intent across English, Marathi, Hindi", async () => {
    assert.strictEqual(isPriceAlertIntent("Set price alert for Soybean 4800 in Khamgaon"), true);
    assert.strictEqual(isPriceAlertIntent("सोयाबीन ४८०० खामगाव अलर्ट लावा"), true);
    assert.strictEqual(isPriceAlertIntent("Check my alerts"), true);
  });

  await test("Does NOT hijack government scheme alerts or regular price checks", async () => {
    assert.strictEqual(isPriceAlertIntent("sarkari yojana alert"), false);
    assert.strictEqual(isPriceAlertIntent("government scheme alerts"), false);
    assert.strictEqual(isPriceAlertIntent("What is the soybean price in Khamgaon?"), false);
    assert.strictEqual(detectIntent("sarkari yojana alert"), "scheme");
    assert.strictEqual(detectIntent("How to apply for Pik Vima?"), "scheme");
  });

  await test("Extracts ASCII and Devanagari target prices", async () => {
    assert.strictEqual(extractAlertPrice("Soybean 4800 Khamgaon alert"), 4800);
    assert.strictEqual(extractAlertPrice("सोयाबीन ₹५१०० भाव अलर्ट"), 5100);
    assert.strictEqual(extractAlertPrice("my alerts"), null);
  });

  console.log("\n=== SUITE 2: WHATSAPP CONVERSATIONAL ALERT FLOW & TRIGGERING ===");

  const testUser = "919800001122";
  clearUserAlerts(testUser);
  resetSession(testUser);

  await test("Creates active alert when target price is above current market rate", async () => {
    const res = await processIncomingMessage(
      { type: "text", text: { body: "Set price alert for Soybean 5200 in Khamgaon" } },
      testUser
    );
    assert.strictEqual(res.intent, "price_alert");
    assert.ok(res.replyText.includes("Price Alert Activated"));
    assert.ok(res.replyText.includes("5200"));
    assert.ok(res.followUpInteractive?.type === "button");
    assert.strictEqual(getUserAlerts(testUser).length, 1);
  });

  await test("Lists active alerts cleanly for farmer", async () => {
    const res = await processIncomingMessage(
      { type: "text", text: { body: "Show my alerts" } },
      testUser
    );
    assert.strictEqual(res.intent, "price_alert");
    assert.ok(res.replyText.includes("Active Price Alerts (1)"));
    assert.ok(res.replyText.includes("5200"));
  });

  await test("Triggers WhatsApp notification via mocked Meta API when price meets target", async () => {
    const dispatched = [];
    const mockPriceFetch = async () => [
      {
        state: "Maharashtra",
        district: "Buldhana",
        market: "Khamgaon",
        commodity: "Soyabean",
        modal_price: "5350",
        min_price: "5000",
        max_price: "5450",
        arrival_date: "09/12/2026"
      }
    ];
    const mockWhatsAppFetch = async (url, opts) => {
      dispatched.push({ url, body: JSON.parse(opts.body) });
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => ({ messages: [{ id: "wamid.ALERT_SENT_1" }] })
      };
    };

    process.env.PHONE_NUMBER_ID = process.env.PHONE_NUMBER_ID || "1293831230486528";
    process.env.ACCESS_TOKEN = process.env.ACCESS_TOKEN || "TEST_TOKEN";

    const cycle1 = await triggerPriceAlertCycle({
      priceFetchFn: mockPriceFetch,
      fetchFn: mockWhatsAppFetch,
      now: Date.now()
    });

    assert.strictEqual(cycle1.triggered, 1, "Alert must trigger when modal price 5350 >= 5200");
    assert.strictEqual(dispatched.length, 1, "Outbound WhatsApp notification must be dispatched");
    assert.strictEqual(dispatched[0].body.to, testUser);
    assert.ok(dispatched[0].body.text.body.includes("Price Alert Triggered"));
    assert.ok(dispatched[0].body.text.body.includes("5350"));

    // Immediate re-evaluation respects cooldown and avoids duplicate spam
    const cycle2 = await evaluatePriceAlerts({
      fetchFn: mockPriceFetch,
      now: Date.now() + 1000
    });
    assert.strictEqual(cycle2.triggered, 0, "Cooldown must prevent duplicate alert spam");
  });

  await test("Cancels active alerts in Marathi/English cleanly", async () => {
    const res = await processIncomingMessage(
      { type: "text", text: { body: "Cancel alerts" } },
      testUser
    );
    assert.strictEqual(res.intent, "price_alert");
    assert.ok(res.replyText.includes("Cancelled"));
    assert.strictEqual(getUserAlerts(testUser).length, 0);
  });

  console.log("\n=== SUITE 3: INTERACTIVE SCHEME LIST IDS & DIAGNOSTIC ROUTES ===");

  await test("Interactive scheme row IDs route cleanly even outside activeFeature", async () => {
    const schemeUser = "919800001199";
    resetSession(schemeUser);
    const res = await processIncomingMessage({
      from: schemeUser,
      type: "interactive",
      interactive: { list_reply: { id: "scheme_pmfby", title: "PM Fasal Bima (PMFBY)" } }
    });
    assert.strictEqual(res.intent, "scheme");
    assert.ok(res.replyText.includes("Fasal Bima") || res.replyText.includes("PMFBY"));
    assert.ok(res.followUpInteractive?.type === "button");
  });

  await test("New /health/meta, /api/alerts, and /api/alerts/trigger routes registered", async () => {
    const router = app.router || app._router;
    const routes = router.stack.filter((l) => l.route).map((l) => l.route.path);
    assert.ok(routes.includes("/health/meta"));
    assert.ok(routes.includes("/api/alerts"));
    assert.ok(routes.includes("/api/alerts/trigger"));
  });

  await test("District mismatch & historical snapshot do not falsely trigger alerts", async () => {
    const nagpurOnly = [{ market: "Nagpur", district: "Nagpur", modal_price: "5500" }];
    const khamgaonMatch = findBestRecordForAlert(nagpurOnly, { district: "Khamgaon" });
    assert.strictEqual(khamgaonMatch, null, "Khamgaon alert must not match Nagpur record");

    const histUser = "919800001177";
    clearUserAlerts(histUser);
    await processIncomingMessage({ type: "text", text: { body: "Set price alert for Soybean 4700 in Khamgaon" } }, histUser);
    const histEval = await evaluatePriceAlerts({
      fetchFn: async () => [{ market: "Khamgaon", district: "Buldhana", modal_price: "4900", isHistorical: true }]
    });
    assert.strictEqual(histEval.triggered, 0, "Historical snapshot record must not trigger live alert");
    clearUserAlerts(histUser);
  });

  await test("Switching language syncs active price alert notification language", async () => {
    const prefUser = "919800001188";
    clearUserAlerts(prefUser);
    resetSession(prefUser);
    await processIncomingMessage({ type: "text", text: { body: "Set price alert for Soybean 5000 in Khamgaon" } }, prefUser);
    await processIncomingMessage({
      from: prefUser,
      type: "interactive",
      interactive: { list_reply: { id: "lang_mr", title: "मराठी" } }
    });
    const alerts = getUserAlerts(prefUser);
    assert.strictEqual(alerts.length, 1);
    assert.strictEqual(alerts[0].lang, "mr", "Alert language must sync when user selects Marathi");
    clearUserAlerts(prefUser);
  });

  await test("Scheme webhook pipeline dispatches reply + follow-up buttons cleanly", async () => {
    const sent = [];
    const mockFetch = async (url, opts) => {
      sent.push(JSON.parse(opts.body));
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => ({ messages: [{ id: "wamid.SCHEME_OK" }] })
      };
    };

    const payload = {
      entry: [{
        changes: [{
          value: {
            metadata: { phone_number_id: "1293831230486528" },
            contacts: [{ wa_id: "919800001155" }],
            messages: [{
              id: "wamid.SCHEME_TEST_" + Date.now(),
              from: "919800001155",
              type: "text",
              text: { body: "Tell me about Pik Vima scheme" }
            }]
          }
        }]
      }]
    };
    process.env.ACCESS_TOKEN = process.env.ACCESS_TOKEN || "TEST_TOKEN";
    const res = await handleIncomingWebhookPayload(payload, { fetchFn: mockFetch });
    assert.strictEqual(res.status, "success");
    assert.strictEqual(sent.length, 2, "Must dispatch scheme text + follow-up interactive buttons");
    assert.ok(sent[0].text.body.includes("PMFBY") || sent[0].text.body.includes("Fasal Bima"));
    assert.strictEqual(sent[1].type, "interactive");
  });

  await test("verifyMetaSignature validates genuine HMAC and rejects tampered signature", async () => {
    const origSecret = process.env.APP_SECRET;
    process.env.APP_SECRET = "test_secret_12345";
    const rawBody = Buffer.from(JSON.stringify({ test: true }));
    const validSig = "sha256=" + crypto.createHmac("sha256", "test_secret_12345").update(rawBody).digest("hex");
    assert.strictEqual(verifyMetaSignature({ headers: { "x-hub-signature-256": validSig }, rawBody }), true);
    assert.strictEqual(verifyMetaSignature({ headers: { "x-hub-signature-256": "sha256=" + "0".repeat(64) }, rawBody }), false);
    if (origSecret === undefined) delete process.env.APP_SECRET;
    else process.env.APP_SECRET = origSecret;
  });

  await test("isValidIncomingMessage ignores non-actionable reaction/system payloads", async () => {
    assert.strictEqual(isValidIncomingMessage({ from: "919800001155", type: "reaction", reaction: { emoji: "👍" } }), false);
    assert.strictEqual(isValidIncomingMessage({ from: "919800001155", type: "unsupported" }), false);
    assert.strictEqual(isValidIncomingMessage({ from: "919800001155", type: "text", text: { body: "Hi" } }), true);
  });

  await test("sanitizeTokenString strips quotes, newlines, and Bearer prefix", async () => {
    assert.strictEqual(sanitizeTokenString(' "Bearer ABC_123\r\n" '), "ABC_123");
  });

  PRICE_ALERTS.clear();

  console.log(`\n========================================`);
  console.log(`TEST SUMMARY: ${passed} / ${total} passed (${Math.round((passed / total) * 100)}%)`);
  console.log(`========================================`);

  if (passed !== total) {
    process.exit(1);
  }
}

runTests();
