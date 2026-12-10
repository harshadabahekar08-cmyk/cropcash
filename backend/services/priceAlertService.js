/**
 * CropCash Price Alert & Notification Service
 * Lets farmers subscribe to crop mandi price alerts in English, Hindi, Marathi, or Hinglish,
 * evaluates active alerts against official Agmarknet rates (live / 1h cached / verified snapshot),
 * and dispatches WhatsApp notifications when target thresholds are met.
 */

const {
  extractMandiEntities,
  fetchOfficialMandiPrices,
  getHistoricalSnapshotMatches,
  getLocalizedLocationName,
  DISTRICT_MAP
} = require("./mandiPriceService");

const PRICE_ALERTS = new Map();
const ALERT_COOLDOWN_MS = 6 * 60 * 60 * 1000; // Prevent duplicate triggers within 6 hours
let alertSeq = 0;

/**
 * Converts Devanagari digits to ASCII digits for reliable numeric parsing
 * @param {string} str
 * @returns {string}
 */
function normalizeDigits(str) {
  if (!str || typeof str !== "string") return "";
  const devDigits = "०१२३४५६७८९";
  return str.replace(/[०-९]/g, (d) => String(devDigits.indexOf(d)));
}

/**
 * Detects whether an incoming text intends to manage or set a mandi price alert
 * Explicitly avoids hijacking government scheme alert queries.
 * @param {string} text
 * @returns {boolean}
 */
function isPriceAlertIntent(text) {
  if (!text || typeof text !== "string") return false;
  const clean = text.trim().toLowerCase();

  const schemeGuardWords = [
    "scheme", "schemes", "yojana", "yojna", "pm kisan", "pm-kisan", "pmkisan",
    "mahadbt", "pmfby", "fasal bima", "kcc", "subsidy", "anudan", "योजना", "सब्सिडी", "विमा", "बीमा"
  ];
  if (schemeGuardWords.some((kw) => clean.includes(kw))) {
    return false;
  }

  const alertPhrases = [
    "price alerts?", "rate alerts?", "bhav alerts?", "mandi alerts?", "alert me",
    "notify me", "price notifications?", "target price", "set alerts?",
    "my alerts?", "check alerts?", "show alerts?",
    "stop alerts?", "cancel alerts?", "delete alerts?", "clear alerts?",
    "भाव अलर्ट", "दर अलर्ट", "अलर्ट सेट", "अलर्ट लावा", "अलर्ट पाठवा",
    "अलर्ट दें", "अलर्ट दो", "अलर्ट बताओ", "अलर्ट बंद", "अलर्ट रद्द", "अलर्ट"
  ];

  for (const phrase of alertPhrases) {
    if (/[\u0900-\u097F]/.test(phrase)) {
      if (clean.includes(phrase)) return true;
    } else {
      const regex = new RegExp(`\\b${phrase}\\b`, "i");
      if (regex.test(clean)) return true;
    }
  }

  return false;
}

/**
 * Extracts target price (in ₹/quintal) from text
 * @param {string} text
 * @returns {number|null}
 */
function extractAlertPrice(text) {
  if (!text || typeof text !== "string") return null;
  const normalized = normalizeDigits(text).replace(/,/g, "");

  // Prefer explicit currency/target markers first, otherwise match realistic quintal rate (>= 500)
  const explicitMatch = normalized.match(/(?:₹|rs\.?|inr|at|above|below|target|reach(?:es)?|rate|price|bhav|@)\s*[:=-]?\s*(\d{3,6})/i);
  if (explicitMatch) {
    const val = parseInt(explicitMatch[1], 10);
    if (val >= 200 && val <= 100000) return val;
  }

  const numbers = normalized.match(/\b(\d{3,6})\b/g) || [];
  for (const n of numbers) {
    const val = parseInt(n, 10);
    if (val >= 500 && val <= 100000) return val;
  }
  return null;
}

/**
 * Creates or updates a farmer's mandi price alert subscription
 * @param {{ userId: string, crop: object, district?: string|null, targetPrice: number, lang?: string }} params
 * @returns {{ alert: object, isNew: boolean }}
 */
function createPriceAlert({ userId, crop, district = null, targetPrice, lang = "en" }) {
  const cleanUser = String(userId || "default_user").replace(/[^0-9A-Za-z_]/g, "");
  const commodity = crop?.standardName || "Soyabean";
  const targetLocation = district || null;

  for (const existing of PRICE_ALERTS.values()) {
    if (
      existing.userId === cleanUser &&
      existing.commodity === commodity &&
      (existing.district || "").toLowerCase() === (targetLocation || "").toLowerCase() &&
      existing.targetPrice === targetPrice &&
      existing.active
    ) {
      existing.lang = lang || existing.lang;
      return { alert: existing, isNew: false };
    }
  }

  alertSeq += 1;
  const id = `alert_${cleanUser}_${Date.now()}_${alertSeq}`;
  const alert = {
    id,
    userId: cleanUser,
    crop,
    commodity,
    district: targetLocation,
    state: resolveStateForDistrict(targetLocation),
    targetPrice,
    lang: lang || "en",
    active: true,
    triggeredCount: 0,
    lastNotifiedAt: null,
    createdAt: Date.now()
  };

  PRICE_ALERTS.set(id, alert);
  return { alert, isNew: true };
}

function resolveStateForDistrict(district) {
  if (!district) return "Maharashtra";
  const match = DISTRICT_MAP.find(
    (d) =>
      d.standardName.toLowerCase() === district.toLowerCase() ||
      d.aliases?.some((a) => a.toLowerCase() === district.toLowerCase())
  );
  return match?.state || "Maharashtra";
}

function getUserAlerts(userId) {
  const cleanUser = String(userId || "").replace(/[^0-9A-Za-z_]/g, "");
  return Array.from(PRICE_ALERTS.values()).filter((a) => a.userId === cleanUser && a.active);
}

function clearUserAlerts(userId) {
  const cleanUser = String(userId || "").replace(/[^0-9A-Za-z_]/g, "");
  let removed = 0;
  for (const [id, alert] of PRICE_ALERTS.entries()) {
    if (alert.userId === cleanUser && alert.active) {
      alert.active = false;
      PRICE_ALERTS.delete(id);
      removed++;
    }
  }
  return removed;
}

function updateUserAlertsLanguage(userId, lang) {
  const cleanUser = String(userId || "").replace(/[^0-9A-Za-z_]/g, "");
  if (!lang) return 0;
  let updated = 0;
  for (const alert of PRICE_ALERTS.values()) {
    if (alert.userId === cleanUser && alert.active) {
      alert.lang = lang;
      updated++;
    }
  }
  return updated;
}

/**
 * Formats a WhatsApp notification when an alert target price is reached
 */
function formatAlertNotification({ alert, record, lang = alert.lang || "en" }) {
  const cropLabel = alert.crop?.displayName?.[lang] || alert.crop?.displayName?.en || alert.commodity;
  const mandiName = getLocalizedLocationName(record.market || record.district || alert.district || "Maharashtra", lang);
  const districtName = getLocalizedLocationName(record.district || alert.district || "Maharashtra", lang);
  const dateStr = record.arrival_date || "Today";
  const isHistorical = Boolean(record.isHistorical);

  const templates = {
    en: `🔔 *CropCash Price Alert Triggered!*\n\n📌 *Crop:* ${cropLabel} (${alert.commodity})\n📍 *APMC Mandi:* ${mandiName} (${districtName})\n🎯 *Your Target:* ₹${alert.targetPrice} / Quintal\n💰 *${isHistorical ? "Latest Recorded" : "Current"} Modal Rate:* ₹${record.modal_price} / Quintal\n📊 *Range:* ₹${record.min_price || "N/A"} – ₹${record.max_price || "N/A"}\n📅 *Date:* ${dateStr}\n\n_Source: Agmarknet / Govt of India._`,
    hi: `🔔 *क्रॉपकैश भाव अलर्ट (Price Alert)!*\n\n📌 *फसल:* ${cropLabel} (${alert.commodity})\n📍 *मंडी:* ${mandiName} (${districtName})\n🎯 *आपका लक्ष्य:* ₹${alert.targetPrice} / क्विंटल\n💰 *${isHistorical ? "नवीनतम दर्ज" : "ताज़ा"} मॉडल भाव:* ₹${record.modal_price} / क्विंटल\n📊 *भाव रेंज:* ₹${record.min_price || "N/A"} – ₹${record.max_price || "N/A"}\n📅 *दिनांक:* ${dateStr}\n\n_स्रोत: एग्मार्कनेट (Agmarknet), भारत सरकार_`,
    mr: `🔔 *क्रॉपकॅश बाजारभाव अलर्ट (Price Alert)!*\n\n📌 *पीक:* ${cropLabel} (${alert.commodity})\n📍 *बाजार समिती:* ${mandiName} (${districtName})\n🎯 *तुमचे लक्ष्य:* ₹${alert.targetPrice} / क्विंटल\n💰 *${isHistorical ? "नोंदणीकृत" : "चालू"} सरासरी दर:* ₹${record.modal_price} / क्विंटल\n📊 *दर पातळी:* ₹${record.min_price || "N/A"} – ₹${record.max_price || "N/A"}\n📅 *दिनांक:* ${dateStr}\n\n_स्रोत: ॲगमार्कनेट (Agmarknet), भारत सरकार_`,
    hinglish: `🔔 *CropCash Price Alert Triggered!*\n\n📌 *Fasal:* ${cropLabel} (${alert.commodity})\n📍 *Mandi:* ${mandiName} (${districtName})\n🎯 *Aapka Target:* ₹${alert.targetPrice} / Quintal\n💰 *${isHistorical ? "Latest Verified" : "Current"} Rate:* ₹${record.modal_price} / Quintal\n📊 *Range:* ₹${record.min_price || "N/A"} – ₹${record.max_price || "N/A"}\n📅 *Date:* ${dateStr}\n\n_Source: Agmarknet / Govt of India._`
  };

  return templates[lang] || templates.en;
}

/**
 * Matches the most relevant market record from fetched list for an alert
 */
function findBestRecordForAlert(records, alert) {
  if (!records || records.length === 0) return null;

  let candidates = records;
  if (alert.district) {
    const locLower = alert.district.toLowerCase();
    const locMatches = records.filter(
      (r) =>
        (r.market || "").toLowerCase().includes(locLower) ||
        (r.district || "").toLowerCase().includes(locLower)
    );
    if (locMatches.length === 0) {
      return null;
    }
    candidates = locMatches;
  }

  // Pick record with highest valid modal_price
  const valid = candidates.filter((r) => !isNaN(parseFloat(r.modal_price)) && parseFloat(r.modal_price) > 0);
  if (valid.length === 0) return null;
  valid.sort((a, b) => parseFloat(b.modal_price) - parseFloat(a.modal_price));
  return valid[0];
}

/**
 * Evaluates all active alerts against official mandi prices and optionally dispatches WhatsApp messages
 * @param {object} [options]
 * @param {Function} [options.fetchFn] - Custom price fetcher (defaults to fetchOfficialMandiPrices)
 * @param {Function} [options.sendNotificationFn] - Async fn({ to, message, alert, record })
 * @param {number} [options.now] - Current timestamp override for deterministic tests
 * @returns {Promise<{ evaluated: number, triggered: number, notifications: Array<object> }>}
 */
async function evaluatePriceAlerts({
  fetchFn = fetchOfficialMandiPrices,
  sendNotificationFn = null,
  now = Date.now()
} = {}) {
  const activeAlerts = Array.from(PRICE_ALERTS.values()).filter((a) => a.active);
  if (activeAlerts.length === 0) {
    return { evaluated: 0, triggered: 0, notifications: [] };
  }

  // Deduplicate API calls per (commodity|state) pair
  const recordsCache = new Map();
  const notifications = [];

  for (const alert of activeAlerts) {
    if (alert.lastNotifiedAt && now - alert.lastNotifiedAt < ALERT_COOLDOWN_MS) {
      continue;
    }

    const groupKey = `${alert.commodity}|${alert.state || "Maharashtra"}`;
    let records = recordsCache.get(groupKey);
    if (!records) {
      try {
        records = await fetchFn({
          commodity: alert.commodity,
          state: alert.state || "Maharashtra",
          limit: 100
        });
      } catch (err) {
        console.error(`[PriceAlertService] Fetch failed for ${groupKey}:`, err?.message || err);
        records = [];
      }

      if ((!records || records.length === 0) && fetchFn === fetchOfficialMandiPrices) {
        records = getHistoricalSnapshotMatches(alert.commodity, alert.district, alert.state);
      }
      recordsCache.set(groupKey, records || []);
    }

    const bestRecord = findBestRecordForAlert(records, alert);
    if (!bestRecord || bestRecord.isHistorical) continue;

    const modalPrice = parseFloat(bestRecord.modal_price);
    if (!isNaN(modalPrice) && modalPrice >= alert.targetPrice) {
      const message = formatAlertNotification({ alert, record: bestRecord, lang: alert.lang });
      let dispatchResult = { ok: true, skipped: !sendNotificationFn };

      if (sendNotificationFn) {
        try {
          dispatchResult = await sendNotificationFn({
            to: alert.userId,
            message,
            alert,
            record: bestRecord
          });
        } catch (sendErr) {
          dispatchResult = { ok: false, error: sendErr?.message || String(sendErr) };
        }
      }

      if (dispatchResult.ok) {
        alert.lastNotifiedAt = now;
        alert.triggeredCount += 1;
      }

      notifications.push({
        alertId: alert.id,
        userId: alert.userId,
        commodity: alert.commodity,
        market: bestRecord.market,
        targetPrice: alert.targetPrice,
        currentModalPrice: modalPrice,
        message,
        dispatchResult
      });
    }
  }

  return {
    evaluated: activeAlerts.length,
    triggered: notifications.length,
    notifications
  };
}

/**
 * Handles WhatsApp user requests to create, list, or cancel price alerts
 */
async function handlePriceAlertMessage(
  text,
  lang = "en",
  userId = "default_user",
  contextOverrides = {},
  fetchFn = fetchOfficialMandiPrices
) {
  const clean = (text || "").trim().toLowerCase();

  // 1. Cancel / Stop active alerts
  if (
    /\b(cancel|stop|delete|clear|remove)\b/i.test(clean) ||
    clean.includes("बंद") ||
    clean.includes("रद्द")
  ) {
    const count = clearUserAlerts(userId);
    const msgs = {
      en: count > 0
        ? `🔕 Cancelled *${count}* active price alert(s). You can set a new alert anytime (e.g., *'Alert me when Soybean reaches 4800 in Khamgaon'*).`
        : `ℹ️ You have no active price alerts to cancel.`,
      hi: count > 0
        ? `🔕 आपके *${count}* सक्रिय भाव अलर्ट रद्द कर दिए गए हैं। आप कभी भी नया अलर्ट सेट कर सकते हैं (जैसे: *'सोयाबीन 4800 खामगांव अलर्ट'*)।`
        : `ℹ️ आपके पास कोई सक्रिय भाव अलर्ट नहीं है।`,
      mr: count > 0
        ? `🔕 तुमचे *${count}* सक्रिय बाजारभाव अलर्ट बंद केले आहेत. तुम्ही कधीही नवीन अलर्ट लावू शकता (उदा. *'सोयाबीन ४८०० खामगाव अलर्ट'*).`
        : `ℹ️ तुमचा कोणताही सक्रिय बाजारभाव अलर्ट नाही.`,
      hinglish: count > 0
        ? `🔕 Aapke *${count}* active price alert cancel kar diye gaye hain. Naya alert kabhi bhi set kar sakte hain.`
        : `ℹ️ Aapka koi active price alert nahi hai.`
    };
    return { replyText: msgs[lang] || msgs.en, isComplete: true };
  }

  // 2. View active alerts (no price specified)
  const targetPrice = extractAlertPrice(text);
  const { crop: directCrop, district: directDistrict } = extractMandiEntities(text);
  const crop = directCrop || contextOverrides?.crop || null;
  const district = directDistrict || contextOverrides?.district || null;

  const isViewOnly =
    targetPrice === null &&
    (/\b(my|list|show|view|check|status)\b/i.test(clean) ||
      clean.includes("माझे") ||
      clean.includes("मेरे") ||
      clean.includes("दिखाओ") ||
      clean.includes("दाखवा"));

  if (isViewOnly) {
    const alerts = getUserAlerts(userId);
    if (alerts.length === 0) {
      const emptyMsgs = {
        en: `🔔 *CropCash Price Alerts*\n\nYou have no active price alerts right now.\n\nTo set one, reply with your *crop*, *target price (₹/qtl)*, and *mandi/district*.\n_Example: 'Set price alert for Soybean 4800 in Khamgaon'_`,
        hi: `🔔 *क्रॉपकैश भाव अलर्ट*\n\nअभी आपका कोई सक्रिय अलर्ट नहीं है।\n\nअलर्ट सेट करने के लिए *फसल*, *लक्ष्य भाव (₹/क्विंटल)* और *मंडी* लिखें।\n_उदाहरण: 'सोयाबीन 4800 खामगांव अलर्ट सेट करें'_`,
        mr: `🔔 *क्रॉपकॅश बाजारभाव अलर्ट*\n\nसध्या तुमचा कोणताही सक्रिय अलर्ट नाही.\n\nअलर्ट लावण्यासाठी *पीक*, *अपेक्षित दर (₹/क्विंटल)* आणि *बाजार समिती* सांगा.\n_उदा. 'सोयाबीन ४८०० खामगाव अलर्ट लावा'_`,
        hinglish: `🔔 *CropCash Price Alerts*\n\nAbhi aapka koi active price alert nahi hai.\n\nSet karne ke liye *fasal*, *target rate (₹/qtl)* aur *mandi* likhein.\n_Example: 'Soybean 4800 Khamgaon price alert'_`
      };
      return { replyText: emptyMsgs[lang] || emptyMsgs.en, isComplete: false };
    }

    const lines = alerts.map((a, idx) => {
      const cName = a.crop?.displayName?.[lang] || a.crop?.displayName?.en || a.commodity;
      const locName = getLocalizedLocationName(a.district || "Maharashtra", lang);
      return `${idx + 1}. *${cName}* (${locName}) → 🎯 *₹${a.targetPrice}/Qtl*`;
    });
    const listHeader = {
      en: `🔔 *Your Active Price Alerts (${alerts.length}):*\n\n${lines.join("\n")}\n\n_Reply 'Cancel alerts' anytime to stop._`,
      hi: `🔔 *आपके सक्रिय भाव अलर्ट (${alerts.length}):*\n\n${lines.join("\n")}\n\n_बंद करने के लिए 'अलर्ट बंद करें' लिखें।_`,
      mr: `🔔 *तुमचे सक्रिय बाजारभाव अलर्ट (${alerts.length}):*\n\n${lines.join("\n")}\n\n_बंद करण्यासाठी 'अलर्ट बंद करा' लिहा._`,
      hinglish: `🔔 *Aapke Active Price Alerts (${alerts.length}):*\n\n${lines.join("\n")}\n\n_Band karne ke liye 'Cancel alerts' likhein._`
    };
    return { replyText: listHeader[lang] || listHeader.en, isComplete: true };
  }

  // 3. Guide user if crop or target price is missing
  if (!crop || targetPrice === null) {
    const promptMsgs = {
      en: `🔔 *Set a CropCash Mandi Price Alert*\n\nPlease tell me the *crop name*${targetPrice === null ? " and your *target price (₹/quintal)*" : ""} (and optionally your mandi/district).\n\n_Example: 'Alert me when Soybean reaches 4800 in Khamgaon'_`,
      hi: `🔔 *क्रॉपकैश मंडी भाव अलर्ट सेट करें*\n\nकृपया *फसल का नाम*${targetPrice === null ? " और *लक्ष्य भाव (₹/क्विंटल)*" : ""} (व मंडी/जिला) बताएं।\n\n_उदाहरण: 'सोयाबीन 4800 खामगांव भाव अलर्ट'_`,
      mr: `🔔 *क्रॉपकॅश बाजारभाव अलर्ट सेट करा*\n\nकृपया *पिकाचे नाव*${targetPrice === null ? " आणि *अपेक्षित दर (₹/क्विंटल)*" : ""} (आणि बाजार समिती) सांगा.\n\n_उदा. 'सोयाबीन ४८०० खामगाव अलर्ट'_`,
      hinglish: `🔔 *CropCash Mandi Price Alert Set Karein*\n\nKripya *fasal ka naam*${targetPrice === null ? " aur *target rate (₹/quintal)*" : ""} (aur mandi/district) batayein.\n\n_Example: 'Soybean 4800 Khamgaon price alert'_`
    };
    return { replyText: promptMsgs[lang] || promptMsgs.en, isComplete: false };
  }

  // 4. Create alert & check current market rate immediately
  const { alert } = createPriceAlert({ userId, crop, district, targetPrice, lang });
  let records = [];
  try {
    records = await fetchFn({
      commodity: alert.commodity,
      state: alert.state || "Maharashtra",
      limit: 100
    });
  } catch (err) {
    records = [];
  }
  if ((!records || records.length === 0) && fetchFn === fetchOfficialMandiPrices) {
    records = getHistoricalSnapshotMatches(alert.commodity, alert.district, alert.state);
  }

  const bestRecord = findBestRecordForAlert(records, alert);
  const cropDisplay = crop?.displayName?.[lang] || crop?.displayName?.en || alert.commodity;
  const locDisplay = getLocalizedLocationName(district || "Maharashtra", lang);

  if (bestRecord && !bestRecord.isHistorical && parseFloat(bestRecord.modal_price) >= targetPrice) {
    alert.lastNotifiedAt = Date.now();
    alert.triggeredCount += 1;
    return {
      replyText: formatAlertNotification({ alert, record: bestRecord, lang }),
      alert,
      triggeredNow: true,
      isComplete: true
    };
  }

  const currentRateNote = bestRecord
    ? ` (Latest ${bestRecord.isHistorical ? "recorded" : "live"} rate in ${getLocalizedLocationName(bestRecord.market || bestRecord.district, lang)}: *₹${bestRecord.modal_price}/Qtl* on ${bestRecord.arrival_date || "Today"})`
    : "";

  const confirmMsgs = {
    en: `✅ *Price Alert Activated!*\n\n📌 *Crop:* ${cropDisplay}\n📍 *Region / Mandi:* ${locDisplay}\n🎯 *Target Rate:* ₹${targetPrice} / Quintal${currentRateNote}\n\nI will notify you automatically on WhatsApp as soon as official Agmarknet rates meet or exceed ₹${targetPrice}/Quintal.`,
    hi: `✅ *भाव अलर्ट सक्रिय हो गया है!*\n\n📌 *फसल:* ${cropDisplay}\n📍 *स्थान / मंडी:* ${locDisplay}\n🎯 *लक्ष्य भाव:* ₹${targetPrice} / क्विंटल${currentRateNote}\n\nजैसे ही आधिकारिक मंडी भाव ₹${targetPrice}/क्विंटल तक पहुंचेगा, आपको WhatsApp पर तुरंत सूचना भेजी जाएगी।`,
    mr: `✅ *बाजारभाव अलर्ट सक्रिय झाला आहे!*\n\n📌 *पीक:* ${cropDisplay}\n📍 *ठिकाण / बाजार समिती:* ${locDisplay}\n🎯 *अपेक्षित दर:* ₹${targetPrice} / क्विंटल${currentRateNote}\n\nअधिकृत बाजारभाव ₹${targetPrice}/क्विंटल गाठताच तुम्हाला WhatsApp वर तात्काळ सूचना पाठवली जाईल.`,
    hinglish: `✅ *Price Alert Activate Ho Gaya Hai!*\n\n📌 *Fasal:* ${cropDisplay}\n📍 *Location / Mandi:* ${locDisplay}\n🎯 *Target Rate:* ₹${targetPrice} / Quintal${currentRateNote}\n\nJaise hi official Agmarknet rate ₹${targetPrice}/Quintal cross karega, aapko WhatsApp notification mil jayega.`
  };

  return {
    replyText: confirmMsgs[lang] || confirmMsgs.en,
    alert,
    triggeredNow: false,
    isComplete: true
  };
}

function getAllAlertsSummary() {
  return Array.from(PRICE_ALERTS.values()).map((a) => ({
    id: a.id,
    commodity: a.commodity,
    district: a.district,
    state: a.state,
    targetPrice: a.targetPrice,
    lang: a.lang,
    active: a.active,
    triggeredCount: a.triggeredCount,
    lastNotifiedAt: a.lastNotifiedAt
  }));
}

module.exports = {
  PRICE_ALERTS,
  ALERT_COOLDOWN_MS,
  isPriceAlertIntent,
  extractAlertPrice,
  createPriceAlert,
  getUserAlerts,
  clearUserAlerts,
  updateUserAlertsLanguage,
  formatAlertNotification,
  findBestRecordForAlert,
  evaluatePriceAlerts,
  handlePriceAlertMessage,
  getAllAlertsSummary
};
