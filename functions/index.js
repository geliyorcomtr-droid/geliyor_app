const crypto = require("crypto");
const dns = require("dns").promises;
const nodemailer = require("nodemailer");
const {initializeApp} = require("firebase-admin/app");
const {getAuth} = require("firebase-admin/auth");
const {getFirestore, FieldValue, Timestamp, FieldPath} = require("firebase-admin/firestore");
const {getMessaging} = require("firebase-admin/messaging");
const {defineSecret} = require("firebase-functions/params");
const {onDocumentCreated, onDocumentUpdated, onDocumentDeleted} =
  require("firebase-functions/v2/firestore");
const {onCall, onRequest, HttpsError} = require("firebase-functions/v2/https");
const {onSchedule} = require("firebase-functions/v2/scheduler");
const {setGlobalOptions} = require("firebase-functions/v2");
const logger = require("firebase-functions/logger");

const {handleBirfaturaRequest, ensureBirfaturaSettings} = require("./birfatura");
const softtr = require("./softtr");
const {backfillStorageCacheControl} = require("./storage_cache");

initializeApp();
setGlobalOptions({region: "europe-west1"});

const netgsmUser = defineSecret("NETGSM_USERCODE");
const netgsmPass = defineSecret("NETGSM_PASSWORD");
const netgsmHeader = defineSecret("NETGSM_MSGHEADER");
const smtpPassword = defineSecret("SMTP_PASSWORD");

const MAIL_HOST = "mail.geliyor.com.tr";
const MAIL_USER = "fatih@geliyor.com.tr";
const MAIL_FROM_NOREPLY = '"geliyor.tr" <noreply@geliyor.com.tr>';
const MAIL_FROM_ACTIVE = '"geliyor.tr" <fatih@geliyor.com.tr>';
/** Yeni sipariş admin maili bu adrese gider. */
const ADMIN_NOTIFY_EMAIL = "geliyorcomtr@gmail.com";

/** Yeni sipariş SMS’i; kurye/iptal/teslim müşteriye gider. */
const ADMIN_ORDER_SMS_PHONE = "05402990000";

const DEFAULT_TEMPLATES = {
  welcome:
    "Sn. {{name}}, geliyor.tr uyeliginiz olusturulmustur. " +
    "Alisverise hemen baslayabilirsiniz.",
  orderCreated:
    "Sn. {{name}}, siparisiniz alinmistir. Siparis no: {{orderNo}}. " +
    "Toplam: {{total}} TL. geliyor.tr",
  orderShipping:
    "Sn. {{name}}, {{orderNo}} nolu siparisiniz kuryeye verilmistir. geliyor.tr",
  orderCancelled:
    "Sn. {{name}}, {{orderNo}} nolu siparisiniz iptal edilmistir. geliyor.tr",
  orderDelivered:
    "Sn. {{name}}, {{orderNo}} nolu siparisiniz teslim edilmistir. " +
    "Bizi tercih ettiginiz icin tesekkurler. geliyor.tr",
  otp: "geliyor.tr dogrulama kodunuz: {{code}}",
  emailOtp: "geliyor.tr e-posta dogrulama kodunuz: {{code}}",
};

function db() {
  return getFirestore();
}

function triggerOpts(document) {
  return {
    document,
    region: "europe-west1",
    secrets: [netgsmUser, netgsmPass, netgsmHeader, smtpPassword],
    // SMTP yavaşsa 60sn yetmiyordu; admin mail log yazılmadan kesiliyordu.
    timeoutSeconds: 120,
  };
}

function withTimeout(promise, ms, label = "timeout") {
  let timer;
  return new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(label)), ms);
    Promise.resolve(promise).then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        },
    );
  });
}

function normalizePhone(raw) {
  let digits = String(raw || "").replace(/\D/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (digits.startsWith("90") && digits.length >= 12) digits = digits.slice(2);
  if (digits.startsWith("0") && digits.length === 11) digits = digits.slice(1);
  if (digits.length === 10 && digits.startsWith("5")) return digits;
  return "";
}

function shortOrderNo(orderId) {
  const id = String(orderId || "").trim();
  if (!id) return "";
  return (id.length <= 6 ? id : id.slice(-6)).toUpperCase();
}

function formatTotal(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "0";
  return String(Math.round(n));
}

function fillTemplate(template, vars) {
  return String(template || "").replace(/\{\{(\w+)\}\}/g, (_, key) => {
    return vars[key] != null ? String(vars[key]) : "";
  });
}

async function loadTemplates() {
  try {
    const snap = await db().doc("settings/sms").get();
    if (!snap.exists) return DEFAULT_TEMPLATES;
    const data = snap.data() || {};
    return {
      welcome: data.welcome || DEFAULT_TEMPLATES.welcome,
      orderCreated: data.orderCreated || DEFAULT_TEMPLATES.orderCreated,
      orderShipping: data.orderShipping || DEFAULT_TEMPLATES.orderShipping,
      orderCancelled: data.orderCancelled || DEFAULT_TEMPLATES.orderCancelled,
      orderDelivered: data.orderDelivered || DEFAULT_TEMPLATES.orderDelivered,
      otp: data.otp || DEFAULT_TEMPLATES.otp,
      emailOtp: data.emailOtp || DEFAULT_TEMPLATES.emailOtp,
    };
  } catch (error) {
    logger.warn("SMS templates could not be loaded", error);
    return DEFAULT_TEMPLATES;
  }
}

function isSuccessCode(code) {
  const value = String(code ?? "").trim();
  return value === "00" || value === "0" || value === "01" || value === "02";
}

async function sendNetgsmSms({phone, message, kind, docPath}) {
  const gsmno = normalizePhone(phone);
  if (!gsmno) {
    logger.warn("SMS skipped: invalid phone", {kind, docPath, phone});
    return {ok: false, error: "invalid-phone"};
  }

  let usercode = "";
  let password = "";
  let msgheader = "";
  try {
    usercode = String(netgsmUser.value() || "").trim();
    password = String(netgsmPass.value() || "").trim();
    msgheader = String(netgsmHeader.value() || "").trim();
  } catch (error) {
    logger.error("SMS skipped: NetGSM secret unavailable", {
      kind,
      error: String(error),
    });
    return {ok: false, error: "missing-credentials"};
  }
  if (!usercode || !password || !msgheader) {
    logger.error("SMS skipped: NetGSM secrets missing", {kind});
    return {ok: false, error: "missing-credentials"};
  }

  const payload = JSON.stringify({
    msgheader,
    encoding: "TR",
    iysfilter: "0",
    appname: "geliyor.tr",
    messages: [{msg: message, no: gsmno}],
  });
  const headers = {
    "Content-Type": "application/json",
    Authorization:
      "Basic " + Buffer.from(`${usercode}:${password}`).toString("base64"),
  };

  let response;
  let raw;
  try {
    response = await fetch("https://api.netgsm.com.tr/sms/rest/v2/send", {
      method: "POST",
      headers,
      body: payload,
      signal: AbortSignal.timeout(15000),
    });
    raw = await response.text();
  } catch (error) {
    logger.error("NetGSM fetch failed", {kind, docPath, gsmno, error: String(error)});
    try {
      response = await fetch("https://api.netgsm.com.tr/sms/rest/v2/send", {
        method: "POST",
        headers,
        body: payload,
        signal: AbortSignal.timeout(15000),
      });
      raw = await response.text();
    } catch (retryError) {
      logger.error("NetGSM fetch retry failed", {
        kind,
        docPath,
        gsmno,
        error: String(retryError),
      });
      return {ok: false, error: "netgsm-unreachable"};
    }
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (_) {
    parsed = {code: String(response.status), description: raw};
  }

  const code = parsed.code ?? parsed.status ?? "";
  if (!response.ok || !isSuccessCode(code)) {
    logger.error("NetGSM send failed", {
      kind,
      docPath,
      gsmno,
      code,
      description: parsed.description,
      raw,
    });
    return {
      ok: false,
      error: String(parsed.description || code || "send-failed"),
      code: String(code),
    };
  }

  logger.info("NetGSM SMS sent", {
    kind,
    docPath,
    gsmno,
    jobid: parsed.jobid,
  });
  return {ok: true, jobid: parsed.jobid || "", code: String(code)};
}

async function markSms(docRef, fields) {
  await docRef.set(
      {
        ...fields,
        updatedAt: FieldValue.serverTimestamp(),
      },
      {merge: true},
  );
}

async function resolveOrderPhone(data) {
  const fromOrder = String(data?.phone || "").trim();
  if (normalizePhone(fromOrder)) return fromOrder;
  const uid = String(data?.userId || "").trim();
  if (!uid) return "";
  try {
    const snap = await db().collection("users").doc(uid).get();
    const user = snap.data() || {};
    return String(user.phone_number || user.phone || "").trim();
  } catch (error) {
    logger.warn("Order phone lookup failed", {uid, error: String(error)});
    return "";
  }
}

/** Üye profil adı öncelikli; adres "iletişim adı" (pet vs.) müşteri adı sayılmaz. */
async function resolveOrderCustomerName(data) {
  const fromOrder = String(data?.customerName || "").trim();
  const uid = String(data?.userId || "").trim();
  let fromUser = "";
  if (uid) {
    try {
      const snap = await db().collection("users").doc(uid).get();
      const user = snap.data() || {};
      fromUser = realName(user.display_name, user.fullName);
    } catch (error) {
      logger.warn("Order customer name lookup failed", {
        uid,
        error: String(error),
      });
    }
  }
  return realName(fromUser, fromOrder) || "Üye";
}

async function sendOrderStatusSms(ref, data, {
  orderId,
  kind,
  templateKey,
  stampField,
  jobField,
  force = false,
}) {
  if (!force && data[stampField]) return {ok: true, skipped: true};
  const templates = await loadTemplates();
  const customerName = await resolveOrderCustomerName(data);
  const vars = {
    name: customerName || "Uye",
    orderNo: shortOrderNo(orderId),
    total: formatTotal(data.total),
  };
  const phone = await resolveOrderPhone(data);
  const result = await sendNetgsmSms({
    phone,
    message: fillTemplate(templates[templateKey], vars),
    kind,
    docPath: ref.path,
  });
  const patch = result.ok
    ? {
      [stampField]: FieldValue.serverTimestamp(),
      [jobField]: result.jobid || "",
      smsLastError: FieldValue.delete(),
    }
    : {smsLastError: result.error || `${kind}-failed`};
  if (result.ok && !normalizePhone(data.phone) && normalizePhone(phone)) {
    patch.phone = phone;
  }
  await markSms(ref, patch);
  return result;
}

function adminNewOrderMessage(data, orderId, customerGsm, customerName) {
  const name = String(customerName || data.customerName || "Uye").trim() || "Uye";
  return `Yeni siparis ${shortOrderNo(orderId)}. Musteri: ${name}` +
    (customerGsm ? ` 0${customerGsm}` : "") +
    `. Toplam: ${formatTotal(data.total)} TL. geliyor.tr`;
}

function orderAddressLines(data) {
  const street = String(data.address || "").trim();
  const district = String(data.district || "").trim();
  const city = String(data.city || "").trim();
  const place = [district, city].filter(Boolean).join(" / ");
  return {street, place};
}

function readCoord(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number(value.trim().replace(",", "."));
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function orderLocation(data) {
  let lat = readCoord(data.latitude);
  let lng = readCoord(data.longitude);
  const street = String(data.address || "").trim();
  const missing = lat == null || lng == null || (lat === 0 && lng === 0);
  if (missing && street.startsWith("Konum ·")) {
    const parts = street.slice("Konum ·".length).split(",");
    if (parts.length >= 2) {
      lat = readCoord(parts[0]);
      lng = readCoord(parts[1]);
    }
  }
  if (lat == null || lng == null) return null;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  if (lat === 0 && lng === 0) return null;
  return {lat, lng};
}

function mapsDirectionsUrl(destination) {
  return "https://www.google.com/maps/dir/?api=1&travelmode=driving&destination=" +
    encodeURIComponent(destination);
}

async function resolveAdminNotifyEmails() {
  const found = new Set();
  const add = (raw) => {
    const email = normalizeEmail(raw);
    if (email) found.add(email);
  };
  // Sabit admin alıcı: sipariş maili buraya gelir.
  add(ADMIN_NOTIFY_EMAIL);
  try {
    const settings = await db().doc("settings/sms").get();
    add(settings.get("adminEmail"));
    add(settings.get("notifyEmail"));
  } catch (error) {
    logger.warn("Admin notify email settings could not be loaded", error);
  }
  return [...found];
}

async function sendAdminNewOrderSms(ref, data, orderId) {
  const fresh = await ref.get();
  const current = fresh.data() || data;
  if (current.smsAdminCreatedAt) return {ok: true, skipped: true};
  const customerPhone = await resolveOrderPhone(current);
  const customerGsm = normalizePhone(customerPhone) || normalizePhone(current.phone);
  const customerName = await resolveOrderCustomerName(current);
  const message = adminNewOrderMessage(current, orderId, customerGsm, customerName);
  const result = await sendNetgsmSms({
    phone: ADMIN_ORDER_SMS_PHONE,
    message,
    kind: "order_created_admin",
    docPath: ref.path,
  });
  const patch = result.ok
    ? {
      smsAdminCreatedAt: FieldValue.serverTimestamp(),
      smsAdminCreatedJobId: result.jobid || "",
      smsAdminLastError: FieldValue.delete(),
    }
    : {smsAdminLastError: result.error || "order_created_admin-failed"};
  await markSms(ref, patch);
  logger.info("Admin new-order SMS", {
    orderId,
    ok: result.ok === true,
    skipped: result.skipped === true,
    error: result.error || "",
  });
  return result;
}

function formatMoney(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "0 TL";
  const rounded = Math.round(n * 100) / 100;
  if (Number.isInteger(rounded)) return `${rounded} TL`;
  return `${rounded.toFixed(2).replace(".", ",")} TL`;
}

function orderItems(data) {
  const raw = Array.isArray(data.items) ? data.items : [];
  return raw.map((item) => {
    const title = String(item?.title || "Ürün").trim() || "Ürün";
    const brand = String(item?.brand || "").trim();
    const weight = String(item?.weight || "").trim();
    const barcode = String(item?.barcode || "").trim();
    const qty = Math.max(0, Number(item?.quantity) || 0);
    const unit = Number(item?.unitPrice) || 0;
    const name = brand && !title.toLowerCase().includes(brand.toLowerCase()) ?
      `${brand} ${title}` :
      title;
    return {name, weight, barcode, qty, unit, line: unit * qty};
  });
}

function billingText(data) {
  const billing = data.billing && typeof data.billing === "object" ? data.billing : null;
  if (!billing) return "";
  const street = String(billing.address || "").trim();
  const district = String(billing.district || billing.town || "").trim();
  const city = String(billing.city || "").trim();
  const place = [district, city].filter(Boolean).join(" / ");
  const contact = String(billing.contactName || "").trim();
  const lines = [contact, street, place].filter(Boolean);
  if (String(billing.accountType || "") === "corporate") {
    const office = String(billing.taxOffice || "").trim();
    const taxId = String(billing.taxId || "").trim();
    if (office) lines.push(`Vergi dairesi: ${office}`);
    if (taxId) lines.push(`Vergi no: ${taxId}`);
  } else {
    const nationalId = String(billing.nationalId || "").trim();
    if (nationalId) lines.push(`TCKN: ${nationalId}`);
  }
  const email = String(billing.email || "").trim();
  if (email) lines.push(email);
  return lines.join("\n");
}

function sameAddress(left, right) {
  const norm = (value) => String(value || "").replace(/\s+/g, " ").trim().toLowerCase();
  return norm(left) !== "" && norm(left) === norm(right);
}

function adminOrderMailContent(data, orderId, phoneLine, customerName) {
  const orderNo = shortOrderNo(orderId);
  const name = String(customerName || data.customerName || "Üye").trim() || "Üye";
  const {street, place} = orderAddressLines(data);
  const delivery = [street, place].filter(Boolean).join("\n");
  const fullAddress = [street, place].filter(Boolean).join(", ");
  const pin = orderLocation(data);
  const locationLine = pin ?
    `${pin.lat.toFixed(6)}, ${pin.lng.toFixed(6)}` :
    "";
  const mapsTarget = pin ? `${pin.lat},${pin.lng}` : fullAddress;
  const mapsUrl = mapsTarget ? mapsDirectionsUrl(mapsTarget) : "";
  const billing = billingText(data);
  const showBilling = billing && !sameAddress(delivery, billing);
  const payment = String(data.paymentMethod || "").trim();
  const slot = String(data.deliverySlot || "").trim();
  const items = orderItems(data);
  const gifts = Array.isArray(data.gifts) ? data.gifts : [];
  const itemText = items.length ?
    items.map((item, index) => {
      const meta = [
        item.weight,
        item.qty ? `${item.qty} adet` : "",
        `birim ${formatMoney(item.unit)}`,
        formatMoney(item.line),
      ].filter(Boolean).join(" · ");
      const barcode = item.barcode ? `\nBarkod: ${item.barcode}` : "";
      return `${index + 1}. ${item.name}\n${meta}${barcode}`;
    }).join("\n\n") :
    "Ürün satırı yok.";
  const totals = [];
  if (data.subtotal != null) totals.push(`Ara toplam: ${formatMoney(data.subtotal)}`);
  if (Number(data.courierFee) > 0) totals.push(`Kurye: ${formatMoney(data.courierFee)}`);
  if (Number(data.couponDiscount) > 0) {
    const code = String(data.couponCode || data.couponTitle || "").trim();
    totals.push(`Kupon${code ? ` ${code}` : ""}: −${formatMoney(data.couponDiscount)}`);
  }
  if (Number(data.subscriptionDiscount) > 0) {
    const title = String(data.subscriptionTitle || "Abonelik").trim();
    totals.push(`${title}: −${formatMoney(data.subscriptionDiscount)}`);
  }
  totals.push(`Toplam: ${formatMoney(data.total)}`);
  const giftText = gifts
      .map((gift) => String(gift?.title || "").trim())
      .filter(Boolean)
      .map((title) => `- ${title}`)
      .join("\n");
  const text = [
    `Yeni sipariş ${orderNo}`,
    `Müşteri: ${name}`,
    phoneLine ? `Telefon: ${phoneLine}` : "",
    delivery ? `Tam adres:\n${delivery}` : "Tam adres: —",
    locationLine ? `Konum: ${locationLine}` : "",
    mapsUrl ? `Konuma git: ${mapsUrl}` : "",
    showBilling ? `Fatura adresi:\n${billing}` : "",
    payment ? `Ödeme: ${payment}` : "",
    slot ? `Teslimat dilimi: ${slot}` : "",
    `Ürünler:\n${itemText}`,
    totals.join("\n"),
    giftText ? `Hediyeler:\n${giftText}` : "",
  ].filter(Boolean).join("\n\n");
  const itemRows = items.map((item) => {
    const meta = [item.weight, item.barcode ? `Barkod ${item.barcode}` : ""]
        .filter(Boolean)
        .join(" · ");
    return `<tr>
      <td style="padding:8px 0;border-bottom:1px solid #E5E7EB;vertical-align:top;">
        <strong>${escapeHtml(item.name)}</strong>
        ${meta ? `<br><span style="color:#6B7280;">${escapeHtml(meta)}</span>` : ""}
      </td>
      <td style="padding:8px 8px;border-bottom:1px solid #E5E7EB;white-space:nowrap;vertical-align:top;">${item.qty} adet</td>
      <td style="padding:8px 0;border-bottom:1px solid #E5E7EB;text-align:right;white-space:nowrap;vertical-align:top;">${escapeHtml(formatMoney(item.line))}</td>
    </tr>`;
  }).join("");
  const html = [
    `<div style="font-family:Arial,sans-serif;color:#1F2937;font-size:14px;line-height:1.45;">`,
    `<h2 style="margin:0 0 12px;">Yeni sipariş ${escapeHtml(orderNo)}</h2>`,
    `<p><strong>Müşteri:</strong> ${escapeHtml(name)}` +
      (phoneLine ? `<br><strong>Telefon:</strong> ${escapeHtml(phoneLine)}` : "") +
      `</p>`,
    `<p><strong>Tam adres</strong><br>${escapeHtml(delivery || "—").replace(/\n/g, "<br>")}</p>`,
    mapsUrl ? `<p><strong>Konum</strong>` +
      (locationLine ? `<br>${escapeHtml(locationLine)}` : "") +
      `<br><a href="${escapeHtml(mapsUrl)}" style="display:inline-block;margin-top:8px;background:#1E90FF;color:#ffffff;text-decoration:none;font-weight:700;padding:10px 16px;border-radius:999px;">Konuma git</a></p>` :
      "",
    showBilling ?
      `<p><strong>Fatura adresi</strong><br>${escapeHtml(billing).replace(/\n/g, "<br>")}</p>` :
      "",
    (payment || slot) ?
      `<p>${payment ? `<strong>Ödeme:</strong> ${escapeHtml(payment)}` : ""}` +
      `${payment && slot ? "<br>" : ""}` +
      `${slot ? `<strong>Teslimat dilimi:</strong> ${escapeHtml(slot)}` : ""}</p>` :
      "",
    `<p style="margin-bottom:4px;"><strong>Ürünler</strong></p>`,
    `<table style="width:100%;border-collapse:collapse;">${itemRows || "<tr><td>Ürün satırı yok.</td></tr>"}</table>`,
    `<p>${escapeHtml(totals.join("\n")).replace(/\n/g, "<br>")}</p>`,
    giftText ?
      `<p><strong>Hediyeler</strong><br>${escapeHtml(giftText).replace(/\n/g, "<br>")}</p>` :
      "",
    `</div>`,
  ].filter(Boolean).join("");
  return {
    subject: `Yeni sipariş ${orderNo}`,
    text,
    html,
  };
}

async function enqueueAdminOrderMail({
  orderId,
  emails,
  subject,
  text,
  html,
  lastError = "",
}) {
  const now = Timestamp.now();
  await db().collection("mail_outbox").add({
    kind: "order_created_admin",
    orderId: String(orderId || ""),
    to: emails,
    subject,
    text,
    html,
    status: "pending",
    attempts: 0,
    lastError: String(lastError || "").slice(0, 240),
    createdAt: FieldValue.serverTimestamp(),
    nextAttemptAt: now,
    updatedAt: FieldValue.serverTimestamp(),
  });
}

async function sendAdminNewOrderMail(ref, data, orderId, {force = false} = {}) {
  const fresh = await ref.get();
  const current = fresh.data() || data;
  if (!force && current.mailAdminCreatedAt) return {ok: true, skipped: true};
  logger.info("Admin new-order email start", {orderId, force: force === true});
  try {
    await markSms(ref, {mailAdminLastError: "sending"});
  } catch (_) {}
  const customerPhone = await resolveOrderPhone(current);
  const customerGsm = normalizePhone(customerPhone) || normalizePhone(current.phone);
  const phoneLine = customerGsm ? `0${customerGsm}` : "";
  const customerName = await resolveOrderCustomerName(current);
  const {subject, text, html} = adminOrderMailContent(
      current, orderId, phoneLine, customerName,
  );
  let emails = [];
  try {
    emails = await resolveAdminNotifyEmails();
  } catch (error) {
    const msg = `resolve-emails:${error}`;
    await markSms(ref, {mailAdminLastError: msg});
    logger.error("Admin new-order email recipients failed", {orderId, error: msg});
    return {ok: false, error: msg};
  }
  if (!emails.length) {
    await markSms(ref, {mailAdminLastError: "admin-email-missing"});
    return {ok: false, error: "admin-email-missing"};
  }
  let sent = 0;
  let failed = "";
  for (const email of emails) {
    const result = await sendMail({
      to: email,
      kind: "order_created_admin",
      subject,
      text,
      html,
    });
    if (result.ok) {
      sent += 1;
    } else {
      failed = result.error || "mail-failed";
    }
  }
  if (sent > 0) {
    await markSms(ref, {
      mailAdminCreatedAt: FieldValue.serverTimestamp(),
      mailAdminLastError: failed ? failed : FieldValue.delete(),
    });
    logger.info("Admin new-order email", {
      orderId,
      recipients: emails.length,
      sent,
      ok: true,
      error: failed,
    });
    return {ok: true};
  }

  // SMTP aralıklı timeout oluyor; kuyruğa alıp scheduler tekrar denesin.
  try {
    await enqueueAdminOrderMail({
      orderId,
      emails,
      subject,
      text,
      html,
      lastError: failed,
    });
    await markSms(ref, {
      mailAdminLastError: `queued:${failed || "mail-failed"}`.slice(0, 240),
    });
    logger.warn("Admin new-order email queued for retry", {
      orderId,
      error: failed,
    });
    return {ok: false, queued: true, error: failed || "mail-failed"};
  } catch (queueError) {
    await markSms(ref, {mailAdminLastError: failed || "mail-failed"});
    logger.error("Admin new-order email queue failed", {
      orderId,
      error: String(queueError),
      smtpError: failed,
    });
    return {ok: false, error: failed || "mail-failed"};
  }
}

const STATUS_NOTICES = {
  shipping: {
    title: "Siparişiniz yola çıktı",
    body: (orderNo) => `${orderNo} numaralı siparişiniz kuryeye verildi.`,
    type: "order_shipping",
    noticeField: "noticeShippingAt",
    kind: "order_shipping",
    templateKey: "orderShipping",
    stampField: "smsShippingAt",
    jobField: "smsShippingJobId",
  },
  cancelled: {
    title: "Siparişiniz iptal edildi",
    body: (orderNo) => `${orderNo} numaralı siparişiniz iptal edildi.`,
    type: "order_cancelled",
    noticeField: "noticeCancelledAt",
    kind: "order_cancelled",
    templateKey: "orderCancelled",
    stampField: "smsCancelledAt",
    jobField: "smsCancelledJobId",
  },
  delivered: {
    title: "Siparişiniz teslim edildi",
    body: (orderNo) => `${orderNo} numaralı siparişiniz teslim edildi.`,
    type: "order_delivered",
    noticeField: "noticeDeliveredAt",
    kind: "order_delivered",
    templateKey: "orderDelivered",
    stampField: "smsDeliveredAt",
    jobField: "smsDeliveredJobId",
  },
};

async function dispatchOrderStatusNotice(orderRef, {force = false} = {}) {
  const snap = await orderRef.get();
  if (!snap.exists) return {ok: false, error: "missing-order"};
  const data = snap.data() || {};
  const status = String(data.status || "");
  const cfg = STATUS_NOTICES[status];
  if (!cfg) return {ok: true, skipped: true, reason: "no-template", status};

  const orderId = orderRef.id;
  const orderNo = shortOrderNo(orderId);

  let claimed = force;
  if (!force) {
    claimed = await db().runTransaction(async (tx) => {
      const fresh = await tx.get(orderRef);
      const current = fresh.data() || {};
      if (current[cfg.noticeField]) return false;
      tx.set(orderRef, {
        [cfg.noticeField]: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      }, {merge: true});
      return true;
    });
  } else {
    await orderRef.set({
      [cfg.noticeField]: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    }, {merge: true});
  }

  if (claimed) {
    await notifyUser(data.userId, {
      title: cfg.title,
      body: cfg.body(orderNo),
      category: "order",
      data: {type: cfg.type, orderId},
      includeSms: false,
    });
  }

  const sms = await sendOrderStatusSms(orderRef, data, {
    orderId,
    kind: cfg.kind,
    templateKey: cfg.templateKey,
    stampField: cfg.stampField,
    jobField: cfg.jobField,
    force,
  });

  logger.info("Order status notice dispatched", {
    orderId,
    status,
    notified: claimed,
    smsOk: sms.ok === true,
    smsSkipped: sms.skipped === true,
    smsError: sms.error || "",
  });
  return {
    ok: true,
    status,
    notified: claimed,
    smsOk: sms.ok === true,
    smsError: sms.error || "",
  };
}

function prefKeyForCategory(category) {
  switch (String(category || "")) {
    case "order":
      return "orders";
    case "reminder":
      return "reminders";
    case "campaign":
      return "campaigns";
    default:
      return "";
  }
}

function readNotifyPrefs(userData) {
  const settings = userData?.notification_settings || {};
  const channels = settings.channels || {};
  return {
    allEnabled: settings.allEnabled !== false,
    preferences: settings.preferences || {},
    inApp: channels.inApp !== false,
    email: channels.email !== false,
    sms: channels.sms !== false,
  };
}

/** Sistem tepsisi / kilit ekranı push (FCM). Uygulama içi liste ayrı yazılır. */
async function sendPushToUser(userId, {title, body, data = {}, excludeDeviceId = ""}) {
  const snap = await db()
      .collection("users")
      .doc(userId)
      .collection("fcm_tokens")
      .get();
  const skipDevice = String(excludeDeviceId || "");
  const entries = snap.docs
      .map((doc, index) => ({
        index,
        ref: doc.ref,
        token: String(doc.data()?.token || "").trim(),
        deviceId: String(doc.data()?.deviceId || ""),
        platform: String(doc.data()?.platform || ""),
      }))
      .filter((item) => item.token)
      .filter((item) => !skipDevice || item.deviceId !== skipDevice);

  if (!entries.length) {
    return {attempted: 0, success: 0, failure: 0, codes: []};
  }

  const payloadData = {};
  for (const [key, value] of Object.entries(data || {})) {
    if (value == null) continue;
    payloadData[String(key)] = String(value);
  }

  const response = await getMessaging().sendEachForMulticast({
    tokens: entries.map((item) => item.token),
    notification: {title: String(title), body: String(body)},
    data: payloadData,
    android: {
      priority: "high",
      ttl: 3600 * 1000,
      notification: {
        channelId: "geliyor_default",
        priority: "high",
        defaultSound: true,
        defaultVibrateTimings: true,
        visibility: "public",
        color: "#1E90FF",
      },
    },
    apns: {
      headers: {
        "apns-priority": "10",
        "apns-push-type": "alert",
        "apns-expiration": String(Math.floor(Date.now() / 1000) + 3600),
      },
      payload: {
        aps: {
          alert: {title: String(title), body: String(body)},
          sound: "default",
          badge: 1,
          "content-available": 1,
        },
      },
    },
  });

  const codes = [];
  let success = 0;
  let failure = 0;
  await Promise.all(response.responses.map((item, index) => {
    if (item.success) {
      success += 1;
      return null;
    }
    failure += 1;
    const code = item.error?.code || "unknown";
    codes.push(code);
    if (
      code === "messaging/registration-token-not-registered" ||
      code === "messaging/invalid-registration-token"
    ) {
      return entries[index].ref.delete().catch(() => null);
    }
    logger.warn("FCM token send failed", {
      code,
      userId,
      platform: entries[index].platform,
    });
    return null;
  }));

  return {attempted: entries.length, success, failure, codes};
}

async function notifyUser(
    uid,
    {
      title,
      body,
      category,
      data,
      skipPrefs = false,
      includeSms = true,
      excludeDeviceId = "",
      forceInApp = false,
      // Mama/aşı hatırlatması: özellik açıksa kanallar kapalı olsa da dene.
      forceChannels = false,
    },
) {
  const userId = String(uid || "").trim();
  if (!userId || !title || !body) return false;
  const payloadData = {};
  const extra = data && typeof data === "object" ? data : {};
  for (const [key, value] of Object.entries(extra)) {
    if (value == null) continue;
    payloadData[String(key)] = String(value);
  }
  payloadData.category = String(category || "system");

  let userData = {};
  try {
    const userSnap = await db().collection("users").doc(userId).get();
    userData = userSnap.data() || {};
  } catch (error) {
    logger.warn("notifyUser user lookup failed", {userId, error: String(error)});
  }
  const prefs = readNotifyPrefs(userData);
  if (!skipPrefs) {
    if (!prefs.allEnabled) return false;
    const prefKey = prefKeyForCategory(category);
    if (prefKey && prefs.preferences[prefKey] === false) return false;
  }

  // forceChannels: uygulama içi + FCM + SMS + (kayıtlıysa) mail.
  const sendInApp = skipPrefs || forceChannels || forceInApp || prefs.inApp;
  const sendEmail = skipPrefs || forceChannels || prefs.email;
  const sendSms = includeSms && (skipPrefs || forceChannels || prefs.sms);
  let inAppWritten = false;

  if (sendInApp) {
    try {
      await db().collection("users").doc(userId).collection("notifications").add({
        title,
        body,
        category: category || "system",
        unread: true,
        createdAt: FieldValue.serverTimestamp(),
        data: extra,
      });
      inAppWritten = true;
      logger.info("in-app notification written", {userId, title, forceInApp});
    } catch (error) {
      logger.error("in-app notification write failed", {userId, error: String(error)});
    }

    try {
      const fcmResult = await sendPushToUser(userId, {
        title,
        body,
        data: payloadData,
        excludeDeviceId,
      });
      if (fcmResult.attempted > 0) {
        logger.info("FCM push result", {
          userId,
          attempted: fcmResult.attempted,
          success: fcmResult.success,
          failure: fcmResult.failure,
          codes: fcmResult.codes,
        });
      } else {
        logger.warn("FCM push skipped: no tokens", {userId});
      }
    } catch (error) {
      logger.error("FCM send failed", {
        userId,
        error: String(error && error.message || error),
      });
    }
  }

  if (sendEmail) {
    const email = normalizeEmail(userData.email);
    if (email) {
      try {
        await sendMail({
          to: email,
          kind: "notify",
          subject: String(title),
          text: String(body),
          html: `<p>${escapeHtml(body)}</p>`,
        });
      } catch (error) {
        logger.warn("Notify email skipped", {userId, error: String(error)});
      }
    }
  }

  if (sendSms) {
    const smsBody = `${title}: ${body}`.replace(/\s+/g, " ").trim().slice(0, 300);
    try {
      await sendNetgsmSms({
        phone: userData.phone_number || userData.phone || "",
        message: smsBody,
        kind: "notify",
        docPath: `users/${userId}`,
      });
    } catch (error) {
      logger.warn("Notify SMS skipped", {userId, error: String(error)});
    }
  }
  return true;
}

exports.onUserCreated = onDocumentCreated(
    triggerOpts("users/{userId}"),
    async (event) => {
      const snap = event.data;
      if (!snap) return;
      const data = snap.data() || {};
      if (data.is_guest === true) return;
      if (data.user_role === "admin" || data.role === "admin") return;
      if (data.smsWelcomeAt) return;

      const templates = await loadTemplates();
      const name = String(data.display_name || data.fullName || "Uye").trim();
      const message = fillTemplate(templates.welcome, {name});
      const result = await sendNetgsmSms({
        phone: data.phone_number || data.phone || "",
        message,
        kind: "welcome",
        docPath: snap.ref.path,
      });

      await markSms(snap.ref, result.ok
        ? {
          smsWelcomeAt: FieldValue.serverTimestamp(),
          smsWelcomeJobId: result.jobid || "",
          smsLastError: FieldValue.delete(),
        }
        : {smsLastError: result.error || "welcome-failed"});

      await notifyUser(event.params.userId, {
        title: "Hoş geldiniz",
        body: "geliyor.tr ailesine katıldığınız için teşekkürler.",
        category: "system",
        data: {type: "welcome"},
        includeSms: false,
      });
    },
);

function resolveCatalogProductId(item) {
  const catalog = String(item?.catalogProductId || "").trim();
  if (catalog) return catalog;
  const raw = String(item?.productId || item?.id || "").trim();
  if (!raw) return "";
  const weight = String(item?.weight || "").trim();
  if (weight && raw.endsWith(`-${weight}`)) {
    return raw.slice(0, -(weight.length + 1));
  }
  return raw;
}

function itemQuantitiesByProduct(items) {
  const qtyByProduct = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    const productId = resolveCatalogProductId(item);
    const qty = Math.max(0, Math.floor(Number(item?.quantity) || 0));
    if (!productId || qty <= 0) continue;
    qtyByProduct.set(productId, (qtyByProduct.get(productId) || 0) + qty);
  }
  return qtyByProduct;
}

function qtyMapFromOrderData(data) {
  if (data?.stockDeltas && typeof data.stockDeltas === "object") {
    return new Map(Object.entries(data.stockDeltas).map(([id, qty]) => [
      id,
      Math.max(0, Math.floor(Number(qty) || 0)),
    ]));
  }
  return itemQuantitiesByProduct(data?.items);
}

async function incrementProductStocks(qtyByProduct, {orderId = ""} = {}) {
  const firestore = db();
  await firestore.runTransaction(async (tx) => {
    const productReads = [];
    for (const [productId, qty] of qtyByProduct.entries()) {
      if (!productId || qty <= 0) continue;
      const ref = firestore.collection("products").doc(productId);
      productReads.push({id: productId, qty, ref, snap: await tx.get(ref)});
    }
    for (const row of productReads) {
      if (!row.snap.exists) {
        logger.warn("Stock skipped, product missing", {
          orderId,
          productId: row.id,
        });
        continue;
      }
      const current = Math.floor(Number(row.snap.get("stock")) || 0);
      const next = current + row.qty;
      tx.update(row.ref, {
        stock: next,
        softtrPendingStock: next,
        softtrPendingSource: "order",
        updatedAt: FieldValue.serverTimestamp(),
      });
    }
  });
  await pushSofttrStock(Array.from(qtyByProduct.keys()), {orderId});
}

async function restoreOrderCoupon(data) {
  const userId = String(data?.userId || "").trim();
  const couponId = String(data?.couponId || "").trim();
  if (!userId || !couponId) return;
  const snap = await db().collection("coupons").doc(couponId).get();
  if (snap.exists && snap.get("publicCoupon") !== false) return;
  await db().collection("users").doc(userId).set({
    earned_coupon_ids: FieldValue.arrayUnion([couponId]),
    updatedAt: FieldValue.serverTimestamp(),
  }, {merge: true});
}

async function applyOrderStock(orderRef, {restore = false, force = false} = {}) {
  const firestore = db();
  const productIds = [];
  await firestore.runTransaction(async (tx) => {
    const orderSnap = await tx.get(orderRef);
    if (!orderSnap.exists) return;
    const data = orderSnap.data() || {};
    const cancelled = String(data.status || "") === "cancelled";

    if (restore) {
      if (!data.stockAppliedAt || data.stockRestoredAt) return;
      if (!force && !cancelled) return;
    } else if (data.stockAppliedAt || cancelled) {
      return;
    }

    const qtyByProduct = restore
      ? qtyMapFromOrderData(data)
      : itemQuantitiesByProduct(data.items);

    const productReads = [];
    for (const [productId, qty] of qtyByProduct.entries()) {
      if (!productId || qty <= 0) continue;
      productIds.push(productId);
      const ref = firestore.collection("products").doc(productId);
      productReads.push({id: productId, qty, ref, snap: await tx.get(ref)});
    }

    const deltas = {};
    for (const row of productReads) {
      if (!row.snap.exists) {
        logger.warn("Stock skipped, product missing", {
          orderId: orderRef.id,
          productId: row.id,
        });
        continue;
      }
      const current = Math.floor(Number(row.snap.get("stock")) || 0);
      if (restore) {
        const restored = current + row.qty;
        tx.update(row.ref, {
          stock: restored,
          softtrPendingStock: restored,
          softtrPendingSource: "order",
          updatedAt: FieldValue.serverTimestamp(),
        });
        continue;
      }
      const next = Math.max(0, current - row.qty);
      deltas[row.id] = current - next;
      tx.update(row.ref, {
        stock: next,
        softtrPendingStock: next,
        softtrPendingSource: "order",
        updatedAt: FieldValue.serverTimestamp(),
      });
    }

    if (restore) {
      tx.update(orderRef, {stockRestoredAt: FieldValue.serverTimestamp()});
      return;
    }
    tx.update(orderRef, {
      stockAppliedAt: FieldValue.serverTimestamp(),
      stockDeltas: deltas,
    });
  });
  await pushSofttrStock(productIds, {orderId: orderRef.id});
}

async function pushSofttrStock(productIds, {orderId = ""} = {}) {
  try {
    await softtr.pushProductIds(productIds);
  } catch (error) {
    logger.error("Softtr stock push failed", {
      orderId,
      error: String(error),
    });
  }
}

async function reconcilePendingOrderStock() {
  let applied = 0;
  let restored = 0;
  let skipped = 0;
  let failed = 0;
  let last = null;
  while (true) {
    let query = db().collection("orders").orderBy(FieldPath.documentId()).limit(50);
    if (last) query = query.startAfter(last);
    const page = await query.get();
    if (page.empty) break;
    for (const doc of page.docs) {
      const data = doc.data() || {};
      const cancelled = data.status === "cancelled";
      try {
        if (cancelled) {
          if (data.stockAppliedAt && !data.stockRestoredAt) {
            await applyOrderStock(doc.ref, {restore: true});
            restored += 1;
          } else {
            skipped += 1;
          }
        } else if (!data.stockAppliedAt) {
          await applyOrderStock(doc.ref);
          applied += 1;
        } else {
          skipped += 1;
        }
      } catch (error) {
        failed += 1;
        logger.error("Order stock sync failed", {
          orderId: doc.id,
          error: String(error),
        });
      }
    }
    last = page.docs[page.docs.length - 1];
    if (page.size < 50) break;
  }
  logger.info("Order stock reconcile finished", {applied, restored, skipped, failed});
  return {applied, restored, skipped, failed};
}

exports.onOrderCreated = onDocumentCreated(
    triggerOpts("orders/{orderId}"),
    async (event) => {
      const snap = event.data;
      if (!snap) return;
      const data = snap.data() || {};
      try {
        await applyOrderStock(snap.ref);
      } catch (error) {
        logger.error("Order stock apply failed", {
          orderId: event.params.orderId,
          error: String(error),
        });
      }
      const orderId = event.params.orderId;
      const orderNo = shortOrderNo(orderId);
      const total = formatTotal(data.total);
      if (!data.smsCreatedAt) {
        await sendOrderStatusSms(snap.ref, data, {
          orderId,
          kind: "order_created",
          templateKey: "orderCreated",
          stampField: "smsCreatedAt",
          jobField: "smsCreatedJobId",
        });

        await notifyUser(data.userId, {
          title: "Siparişiniz alındı",
          body: `${orderNo} numaralı siparişiniz alındı. Toplam: ${total} TL.`,
          category: "order",
          data: {type: "order_created", orderId},
          includeSms: false,
        });
      }

      // SMS ve mail paralel; SMTP gecikmesi SMS’i bloklamasın, timeout bütçesi yetsin.
      await Promise.all([
        sendAdminNewOrderSms(snap.ref, data, orderId).catch((error) => {
          logger.error("Admin new-order SMS failed", {
            orderId,
            error: String(error),
          });
        }),
        sendAdminNewOrderMail(snap.ref, data, orderId).catch(async (error) => {
          const msg = String(error || "mail-failed");
          logger.error("Admin new-order email failed", {orderId, error: msg});
          try {
            await markSms(snap.ref, {mailAdminLastError: msg.slice(0, 240)});
          } catch (_) {}
        }),
      ]);
    },
);

exports.onOrderUpdated = onDocumentUpdated(
    triggerOpts("orders/{orderId}"),
    async (event) => {
      const change = event.data;
      if (!change) return;
      const before = change.before.data() || {};
      const after = change.after.data() || {};
      const orderId = event.params.orderId;

      if (before.status !== after.status) {
        try {
          await dispatchOrderStatusNotice(change.after.ref);
        } catch (error) {
          logger.error("Order notice failed", {orderId, error: String(error)});
        }
      }

      try {
        if (after.status === "cancelled" && before.status !== "cancelled") {
          await applyOrderStock(change.after.ref, {restore: true});
        } else if (after.status !== "cancelled" && !after.stockAppliedAt) {
          await applyOrderStock(change.after.ref);
        }
      } catch (error) {
        logger.error("Order stock update sync failed", {orderId, error: String(error)});
      }
    },
);

exports.onOrderDeleted = onDocumentDeleted(
    {
      document: "orders/{orderId}",
      region: "europe-west1",
    },
    async (event) => {
      const snap = event.data;
      if (!snap) return;
      const data = snap.data() || {};
      const orderId = event.params.orderId;
      try {
        if (data.stockAppliedAt && !data.stockRestoredAt) {
          await incrementProductStocks(qtyMapFromOrderData(data), {orderId});
        }
      } catch (error) {
        logger.error("Order delete stock restore failed", {
          orderId,
          error: String(error),
        });
      }
      try {
        await restoreOrderCoupon(data);
      } catch (error) {
        logger.error("Order delete coupon restore failed", {
          orderId,
          error: String(error),
        });
      }
    },
);

exports.backfillOrderStock = onSchedule(
    {
      schedule: "every 1 minutes",
      region: "europe-west1",
      timeZone: "Europe/Istanbul",
      timeoutSeconds: 540,
    },
    async () => {
      const flagRef = db().doc("settings/stock_reconcile");
      const flagSnap = await flagRef.get();
      if (flagSnap.get("legacyApplied") === true) return;
      const result = await reconcilePendingOrderStock();
      if (result.failed > 0) {
        logger.warn("Stock backfill incomplete, will retry", result);
        return;
      }
      await flagRef.set({
        legacyApplied: true,
        applied: result.applied,
        restored: result.restored,
        skipped: result.skipped,
        at: FieldValue.serverTimestamp(),
      }, {merge: true});
    },
);

function callOpts() {
  return {
    region: "europe-west1",
    secrets: [netgsmUser, netgsmPass, netgsmHeader, smtpPassword],
    cors: true,
    invoker: "public",
  };
}

function emailCallOpts() {
  return {
    region: "europe-west1",
    secrets: [smtpPassword],
    cors: true,
    invoker: "public",
  };
}

function inviteCallOpts() {
  return {
    region: "europe-west1",
    secrets: [netgsmUser, netgsmPass, netgsmHeader, smtpPassword],
    cors: true,
    invoker: "public",
  };
}

function e164FromGsm(gsmno) {
  return `+90${gsmno}`;
}

function hashOtp(phone, code) {
  return crypto.createHash("sha256").update(`${phone}:${code}`).digest("hex");
}

function otpRef(gsmno) {
  return db().collection("otp_codes").doc(gsmno);
}

/** App Store Review: SMS almayan inceleme hesabı (telefon + kod). */
const APP_REVIEW_PHONE = "5555550000";
const APP_REVIEW_CODE = "246810";

function isAppReviewPhone(gsmno) {
  return gsmno === APP_REVIEW_PHONE;
}

function ymdPlusDays(days) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + days);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

async function ensureAppReviewAccount(auth) {
  const phoneE164 = e164FromGsm(APP_REVIEW_PHONE);
  let user;
  try {
    user = await auth.getUserByPhoneNumber(phoneE164);
  } catch (error) {
    if (error.code !== "auth/user-not-found") throw error;
    user = await auth.createUser({
      phoneNumber: phoneE164,
      displayName: "Apple Reviewer",
    });
  }

  const ref = db().collection("users").doc(user.uid);
  const snap = await ref.get();
  const data = snap.data() || {};
  const pets = Array.isArray(data.pets) ? data.pets : [];
  if (pets.length > 0) return user;

  await ref.set(
      {
        uid: user.uid,
        display_name: "Apple Reviewer",
        phone_number: phoneE164,
        phone: phoneE164,
        user_role: "customer",
        is_guest: false,
        active: true,
        updatedAt: FieldValue.serverTimestamp(),
        ...(snap.exists ? {} : {created_time: FieldValue.serverTimestamp()}),
        pets: [
          {
            name: "Misket",
            species: "Kedi",
            ageRange: "Genç (1-6 yaş)",
            weight: "2-3 kg",
            bodyType: "Normal",
            neutered: "Kısır",
            activityLevel: "Orta",
            extraFood: "Hayır",
            dailyFoodGrams: 45,
            allergies: [],
          },
        ],
        active_pet_index: 0,
        food_tracking: {
          active: true,
          foodName: "Pro Plan Somonlu Kısır Kedi Maması",
          bagKg: 10,
          purchaseDate: ymdPlusDays(-20),
          petName: "Misket",
          petSpecies: "Kedi",
        },
        health_calendar: {
          enabled: true,
          daysBefore: 7,
          timeHour: 9,
          items: [
            {
              title: "Karma Aşı",
              category: "vaccine",
              frequency: "Yılda bir",
              intervalMonths: 12,
              lastDoneDate: ymdPlusDays(-350),
              nextDueDate: ymdPlusDays(6),
              sentFor: "",
              reminderDate: ymdPlusDays(-1),
            },
            {
              title: "Dış Parazit",
              category: "parasite",
              frequency: "Ayda bir",
              intervalMonths: 1,
              lastDoneDate: ymdPlusDays(-20),
              nextDueDate: ymdPlusDays(16),
              sentFor: "",
              reminderDate: ymdPlusDays(9),
            },
          ],
        },
        addresses: [
          {
            id: "review-home",
            title: "Ev",
            contactName: "Apple Reviewer",
            phone: `0${APP_REVIEW_PHONE}`,
            address: "Atatürk Cad. No:12 Daire:5",
            city: "İstanbul",
            district: "Kadıköy",
            icon: "home",
            isDefault: true,
            accountType: "individual",
            nationalId: "",
            taxId: "",
            taxOffice: "",
            isDelivery: true,
            isInvoice: true,
          },
        ],
      },
      {merge: true},
  );
  return user;
}

function isPlaceholderName(value) {
  const n = String(value || "").trim().toLowerCase();
  return !n || n === "uye" || n === "üye" || n === "member";
}

function realName(...candidates) {
  for (const raw of candidates) {
    const n = String(raw || "").trim();
    if (!isPlaceholderName(n)) return n;
  }
  return "";
}

function phoneLookupValues(phoneE164, gsmno) {
  return Array.from(new Set([
    phoneE164,
    gsmno,
    `0${gsmno}`,
    `90${gsmno}`,
    `+90${gsmno}`,
  ]));
}

async function findAuthUserByPhone(auth, phoneE164, gsmno) {
  try {
    return await auth.getUserByPhoneNumber(phoneE164);
  } catch (error) {
    if (error.code !== "auth/user-not-found") {
      throw error;
    }
  }

  const values = phoneLookupValues(phoneE164, gsmno);
  for (const field of ["phone_number", "phone"]) {
    for (const value of values) {
      const snap = await db().collection("users")
          .where(field, "==", value)
          .limit(5)
          .get();
      for (const doc of snap.docs) {
        try {
          let existing = await auth.getUser(doc.id);
          if (existing.phoneNumber !== phoneE164) {
            try {
              await auth.updateUser(doc.id, {phoneNumber: phoneE164});
              existing = await auth.getUser(doc.id);
            } catch (updateErr) {
              if (updateErr.code === "auth/phone-number-already-exists") {
                return await auth.getUserByPhoneNumber(phoneE164);
              }
              logger.warn("Could not attach phone to auth user", {
                uid: doc.id,
                error: String(updateErr),
              });
            }
          }
          return existing;
        } catch (error) {
          if (error.code !== "auth/user-not-found") {
            logger.warn("Auth lookup for firestore user failed", {
              uid: doc.id,
              error: String(error),
            });
            continue;
          }
          try {
            const name = realName(doc.data()?.display_name, doc.data()?.fullName);
            return await auth.createUser({
              uid: doc.id,
              phoneNumber: phoneE164,
              displayName: name || "Uye",
            });
          } catch (createErr) {
            if (createErr.code === "auth/phone-number-already-exists") {
              return await auth.getUserByPhoneNumber(phoneE164);
            }
            if (createErr.code === "auth/uid-already-exists") {
              return await auth.getUser(doc.id);
            }
            logger.error("createUser with existing firestore uid failed", createErr);
          }
        }
      }
    }
  }
  return null;
}

async function upsertCustomerProfile(user, {phoneE164, fullName}) {
  const ref = db().collection("users").doc(user.uid);
  const snap = await ref.get();
  const existing = snap.data() || {};
  const existingRole = existing.user_role || existing.role || "";
  const keepAdmin = existingRole === "admin";
  const name = realName(
      fullName,
      existing.display_name,
      existing.fullName,
      user.displayName,
  ) || "Uye";
  await ref.set(
      {
        uid: user.uid,
        display_name: name,
        phone_number: phoneE164,
        phone: phoneE164,
        user_role: keepAdmin ? "admin" : "customer",
        is_guest: false,
        active: existing.active !== false,
        updatedAt: FieldValue.serverTimestamp(),
        ...(snap.exists ? {} : {created_time: FieldValue.serverTimestamp()}),
      },
      {merge: true},
  );
  if (!isPlaceholderName(name) && user.displayName !== name) {
    await getAuth().updateUser(user.uid, {displayName: name});
  }
  return name;
}

exports.sendLoginCode = onCall(callOpts(), async (request) => {
  const gsmno = normalizePhone(request.data?.phone);
  if (!gsmno) {
    throw new HttpsError("invalid-argument", "Gecersiz telefon numarasi.");
  }

  const ref = otpRef(gsmno);
  if (isAppReviewPhone(gsmno)) {
    await ensureAppReviewAccount(getAuth());
    await ref.set({
      hash: hashOtp(gsmno, APP_REVIEW_CODE),
      sentAt: FieldValue.serverTimestamp(),
      expiresAt: Timestamp.fromMillis(Date.now() + 24 * 60 * 60 * 1000),
      attempts: 0,
      review: true,
    });
    return {ok: true};
  }
  const existing = await ref.get();
  const prev = existing.data() || {};
  const sentAtMs = typeof prev.sentAt?.toMillis === "function"
    ? prev.sentAt.toMillis()
    : 0;
  if (sentAtMs && Date.now() - sentAtMs < 45000) {
    throw new HttpsError(
        "resource-exhausted",
        "Kodu az once gonderdik. 45 saniye sonra tekrar deneyin.",
    );
  }

  const code = String(Math.floor(100000 + Math.random() * 900000));
  const templates = await loadTemplates();
  const message = fillTemplate(templates.otp, {code});
  // OTP paketi normal SMS kredisinden ayrıdır. Paket boşken NetGSM,
  // koda ek olarak müşteriye "krediniz yetersiz" SMS'i gönderir.
  // Giriş kodu bu yüzden doğrudan mevcut SMS kredisiyle gider.
  const result = await sendNetgsmSms({
    phone: gsmno,
    message,
    kind: "otp",
    docPath: ref.path,
  });
  if (!result.ok) {
    logger.error("OTP SMS failed", result);
    throw new HttpsError(
        "unavailable",
        "SMS gonderilemedi. Biraz sonra tekrar deneyin.",
    );
  }

  await ref.set({
    hash: hashOtp(gsmno, code),
    sentAt: FieldValue.serverTimestamp(),
    expiresAt: Timestamp.fromMillis(Date.now() + 5 * 60 * 1000),
    attempts: 0,
    jobid: result.jobid || "",
  });
  return {ok: true};
});

exports.verifyLoginCode = onCall(callOpts(), async (request) => {
  const gsmno = normalizePhone(request.data?.phone);
  const smsCode = String(request.data?.code || "").trim();
  const fullName = String(request.data?.fullName || "").trim();
  const requireExistingUser = request.data?.requireExistingUser === true;
  if (!gsmno || !/^\d{4,8}$/.test(smsCode)) {
    throw new HttpsError("invalid-argument", "Telefon veya kod gecersiz.");
  }

  const ref = otpRef(gsmno);
  const snap = await ref.get();
  const data = snap.data();
  if (!data?.hash) {
    throw new HttpsError("failed-precondition", "Once SMS kodu gonderin.");
  }
  if (data.expiresAt && data.expiresAt.toMillis() < Date.now()) {
    await ref.delete();
    throw new HttpsError("deadline-exceeded", "Kodun suresi doldu. Tekrar gonderin.");
  }
  const attempts = Number(data.attempts || 0);
  if (attempts >= 5) {
    await ref.delete();
    throw new HttpsError("resource-exhausted", "Cok fazla hatali deneme. Kodu tekrar gonderin.");
  }
  if (data.hash !== hashOtp(gsmno, smsCode)) {
    await ref.update({attempts: attempts + 1});
    throw new HttpsError("permission-denied", "SMS kodu hatali.");
  }

  const phoneE164 = e164FromGsm(gsmno);
  const auth = getAuth();
  let user;
  try {
    user = await findAuthUserByPhone(auth, phoneE164, gsmno);
  } catch (error) {
    logger.error("findAuthUserByPhone failed", error);
    throw new HttpsError("internal", "Giris dogrulanamadi. Daha sonra tekrar deneyin.");
  }

  if (!user && requireExistingUser) {
    throw new HttpsError(
        "not-found",
        "Bu telefon numarasi sistemde kayitli degil. Once kayit olun.",
    );
  }

  try {
    if (!user) {
      user = await auth.createUser({
        phoneNumber: phoneE164,
        displayName: realName(fullName) || "Uye",
      });
    } else {
      const nextName = realName(fullName);
      if (nextName && user.displayName !== nextName) {
        await auth.updateUser(user.uid, {displayName: nextName});
        user = await auth.getUser(user.uid);
      }
    }
  } catch (error) {
    if (error.code === "auth/phone-number-already-exists") {
      user = await auth.getUserByPhoneNumber(phoneE164);
    } else {
      logger.error("create/update auth user failed", error);
      throw new HttpsError("internal", "Hesap olusturulamadi. Daha sonra tekrar deneyin.");
    }
  }

  let token;
  try {
    token = await auth.createCustomToken(user.uid, {phone: phoneE164});
  } catch (error) {
    logger.error("createCustomToken failed", error);
    throw new HttpsError(
        "internal",
        "Giris tamamlanamadi. Lutfen tekrar deneyin.",
    );
  }

  user = await auth.getUser(user.uid);
  let savedName = "Uye";
  try {
    savedName = await upsertCustomerProfile(user, {phoneE164, fullName});
  } catch (error) {
    logger.error("upsertCustomerProfile failed", error);
    throw new HttpsError("internal", "Hesap kaydedilemedi. Tekrar deneyin.");
  }
  await ref.delete();
  return {token, uid: user.uid, phone: phoneE164, displayName: savedName};
});

exports.claimLoginSession = onCall(callOpts(), async (request) => {
  if (!request.auth?.uid) {
    throw new HttpsError("unauthenticated", "Giris gerekli.");
  }
  const uid = request.auth.uid;
  const deviceId = String(request.data?.deviceId || "").trim();
  const remember = request.data?.remember === true;
  if (deviceId.length < 8) {
    throw new HttpsError("invalid-argument", "Cihaz taninamadi.");
  }

  const userRef = db().collection("users").doc(uid);
  const snap = await userRef.get();
  const previous = String(snap.data()?.active_device_id || "").trim();
  const switched = Boolean(previous) && previous !== deviceId;

  if (switched) {
    try {
      await getAuth().revokeRefreshTokens(uid);
    } catch (error) {
      logger.warn("revokeRefreshTokens failed", {uid, error: String(error)});
    }
    await notifyUser(uid, {
      title: "Farklı cihazdan giriş",
      body: "Hesabınıza farklı bir cihazdan giriş yapıldı. Önceki oturum kapatıldı.",
      category: "system",
      skipPrefs: true,
      includeSms: false,
      excludeDeviceId: deviceId,
      data: {kind: "session_replaced"},
    });
  }

  await userRef.set({
    active_device_id: deviceId,
    active_device_at: FieldValue.serverTimestamp(),
    keep_account_open: remember,
    updatedAt: FieldValue.serverTimestamp(),
  }, {merge: true});

  let token = null;
  if (switched) {
    token = await getAuth().createCustomToken(uid);
  }
  return {ok: true, replaced: switched, token};
});

function istanbulYmd(date = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Istanbul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function istanbulHour(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Istanbul",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  return Number(parts.find((part) => part.type === "hour")?.value || "0");
}

function daysUntil(fromYmd, toYmd) {
  const from = new Date(`${fromYmd}T00:00:00+03:00`);
  const to = new Date(`${toYmd}T00:00:00+03:00`);
  return Math.round((to.getTime() - from.getTime()) / 86400000);
}

function ymdAddDays(ymd, days) {
  const base = new Date(`${ymd}T00:00:00+03:00`);
  base.setTime(base.getTime() + Number(days || 0) * 86400000);
  return istanbulYmd(base);
}

function couponDiscountLabel(coupon) {
  const value = Number(coupon?.value || 0);
  if (String(coupon?.type || "") === "percent") return `%${Math.round(value)}`;
  return `${Math.round(value)} TL`;
}

async function grantCouponToUser(uid, couponId) {
  const id = String(couponId || "").trim();
  const userId = String(uid || "").trim();
  if (!id || !userId) return null;
  const snap = await db().collection("coupons").doc(id).get();
  if (!snap.exists) return null;
  const coupon = snap.data() || {};
  if (coupon.active === false) return null;
  await db().collection("users").doc(userId).set({
    earned_coupon_ids: FieldValue.arrayUnion([id]),
    updatedAt: FieldValue.serverTimestamp(),
  }, {merge: true});
  return {
    id,
    code: String(coupon.code || "").toUpperCase(),
    title: String(coupon.title || "Kupon"),
    label: couponDiscountLabel(coupon),
  };
}

async function enqueueFoodCouponJob({
  uid, customerName, phone, petName, foodTitle, remainingDays, reminderDate,
}) {
  const jobId = `${uid}_${reminderDate}`;
  const ref = db().collection("food_coupon_queue").doc(jobId);
  const existing = await ref.get();
  if (existing.exists) return;
  await ref.set({
    userId: uid,
    customerName: customerName || "",
    phone: phone || "",
    petName: petName || "",
    foodTitle: foodTitle || "",
    remainingDays: remainingDays || 0,
    reminderDate,
    status: "pending",
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  });
}

exports.checkFoodReminders = onSchedule(
    {
      region: "europe-west1",
      schedule: "0 * * * *",
      timeZone: "Europe/Istanbul",
      secrets: [netgsmUser, netgsmPass, netgsmHeader, smtpPassword],
    },
    async () => {
      const today = istanbulYmd();
      const hour = istanbulHour();
      const settingsSnap = await db().doc("settings/food_coupon").get();
      const foodCoupon = settingsSnap.data() || {};
      const mode = String(foodCoupon.mode || "manual");
      const couponId = String(foodCoupon.couponId || "mama-25");

      const [foodSnap, autoSnap, healthSnap] = await Promise.all([
        db().collection("users").where("food_reminder.enabled", "==", true).get(),
        db().collection("users")
            .where("food_reminder.autoOrderEnabled", "==", true)
            .get(),
        db().collection("users").where("health_calendar.enabled", "==", true).get(),
      ]);
      const byId = new Map();
      for (const doc of foodSnap.docs) byId.set(doc.id, doc);
      for (const doc of autoSnap.docs) byId.set(doc.id, doc);
      for (const doc of healthSnap.docs) byId.set(doc.id, doc);

      let sent = 0;
      for (const doc of byId.values()) {
        try {
        const data = doc.data() || {};
        let food = {...(data.food_reminder || {})};
        const calendar = data.health_calendar || {};
        const ns = data.notification_settings || {};
        const prefs = readNotifyPrefs(data);
        const petName = String(
            (Array.isArray(data.pets) && data.pets[0]?.name) ||
            food.petName ||
            "Dostunuz",
        ).trim() || "Dostunuz";

        if (hour >= 7 && food.enabled === true) {
          const foodAllowed = prefs.allEnabled && prefs.preferences.reminders !== false;
          const endDate = String(food.estimatedEndDate || "");
          const daysBefore = Math.max(0, Number(food.daysBefore || 0));
          const reminderDate = /^\d{4}-\d{2}-\d{2}$/.test(endDate)
            ? ymdAddDays(endDate, -daysBefore)
            : "";
          const isEndDay = endDate === today;
          // Tam gün kaçtıysa (uygulama kapalı / sync gecikti) bir kez yakala.
          const alreadySentThisWindow = Boolean(
              food.sentFor &&
              /^\d{4}-\d{2}-\d{2}$/.test(String(food.sentFor)) &&
              String(food.sentFor) >= reminderDate &&
              String(food.sentFor) <= endDate,
          );
          const isReminderDay = Boolean(
              reminderDate &&
              reminderDate <= endDate &&
              today >= reminderDate &&
              today <= endDate &&
              !alreadySentThisWindow,
          );
          if (
            foodAllowed &&
            /^\d{4}-\d{2}-\d{2}$/.test(endDate) &&
            endDate >= today &&
            (isEndDay || isReminderDay) &&
            food.sentFor !== today
          ) {
            const remaining = Math.max(0, daysUntil(today, endDate));
            const foodTitle = String(food.foodTitle || "mama").trim() || "mama";
            let body = isEndDay
              ? `${petName} için ${foodTitle} bugün bitiyor.`
              : `${petName} için ${foodTitle} hatırlatması. Mama bitişine ${remaining} gün var.`;
            const notifyData = {
              type: "food_reminder",
              remainingDays: String(remaining),
            };
            if (!isEndDay && mode === "automatic" && couponId) {
              const granted = await grantCouponToUser(doc.id, couponId);
              if (granted) {
                body += ` Size özel ${granted.code} kuponu tanımlandı (${granted.label}).`;
                notifyData.couponId = granted.id;
                notifyData.couponCode = granted.code;
              }
            } else if (!isEndDay && mode === "manual") {
              await enqueueFoodCouponJob({
                uid: doc.id,
                customerName: String(data.display_name || "").trim(),
                phone: String(data.phone_number || "").trim(),
                petName,
                foodTitle,
                remainingDays: remaining,
                reminderDate: today,
              });
            }
            // Önce sentFor kilitle: bir sonraki saatlik koşu / client sync çift SMS atmasın.
            // Sadece skaler alan yaz: bozuk iç içe dizi alanları merge'i düşürmesin.
            await doc.ref.set({
              food_reminder: {
                sentFor: today,
                remainingDays: remaining,
              },
            }, {merge: true});
            food.sentFor = today;
            food.remainingDays = remaining;
            const ok = await notifyUser(doc.id, {
              title: "Mama hatırlatması",
              body,
              category: "reminder",
              data: notifyData,
              forceInApp: true,
              forceChannels: true,
            });
            if (ok) {
              sent += 1;
            } else {
              logger.warn("Food reminder notify returned false", {uid: doc.id});
            }
          }
        }

        if (
          hour >= 7 &&
          food.autoOrderEnabled === true &&
          ns.autoOrderNotifications !== false &&
          String(food.autoOrderDate || "") <= today &&
          food.autoOrderSentFor !== today &&
          prefs.preferences.orders !== false
        ) {
          const ok = await notifyUser(doc.id, {
            title: "Sipariş zamanı",
            body:
              `${petName} için mama bitmeye yaklaşıyor. Kolay Sipariş ile paketi ` +
              `yenileyebilirsiniz.`,
            category: "order",
            data: {type: "auto_order_reminder"},
            forceInApp: true,
            forceChannels: true,
          });
          if (ok) {
            food.autoOrderSentFor = today;
            await doc.ref.set({
              food_reminder: {autoOrderSentFor: today},
            }, {merge: true});
            sent += 1;
          }
        }

        const timeHour = Number(calendar.timeHour || 20);
        const healthAllowed =
          calendar.enabled === true &&
          ns.vaccineCalendarEnabled !== false &&
          ns.healthRemindersEnabled !== false &&
          prefs.preferences.petWorld !== false &&
          prefs.preferences.reminders !== false;
        if (healthAllowed && hour >= timeHour) {
          const rawItems = Array.isArray(calendar.items) ? calendar.items : [];
          // Firestore iç içe dizi kabul etmez; item alanlarını skaler/map ile sınırla.
          const items = rawItems.map((raw) => {
            const item = raw && typeof raw === "object" && !Array.isArray(raw) ?
              raw :
              {};
            const clean = {};
            for (const [key, value] of Object.entries(item)) {
              if (Array.isArray(value) && value.some((v) => Array.isArray(v))) {
                continue;
              }
              clean[key] = value;
            }
            return clean;
          });
          let changed = false;
          for (let i = 0; i < items.length; i++) {
            const item = items[i] || {};
            if (item.itemEnabled === false) continue;
            const due = String(item.nextDueDate || "");
            const reminder = String(item.reminderDate || "");
            if (!/^\d{4}-\d{2}-\d{2}$/.test(due) || due < today) continue;
            const isDueDay = due === today;
            const reminderValid = /^\d{4}-\d{2}-\d{2}$/.test(reminder) &&
              reminder !== "9999-12-31" &&
              reminder <= due;
            // Mama hatırlatması gibi: tam gün kaçtıysa pencerede bir kez yakala.
            const alreadySentThisWindow = Boolean(
                item.sentFor &&
                /^\d{4}-\d{2}-\d{2}$/.test(String(item.sentFor)) &&
                reminderValid &&
                String(item.sentFor) >= reminder &&
                String(item.sentFor) <= due,
            );
            const isReminderDay = reminderValid &&
              today >= reminder &&
              today <= due &&
              !alreadySentThisWindow;
            if (!isDueDay && !isReminderDay) continue;
            if (item.sentFor === today) continue;
            const title = String(item.title || "Sağlık kaydı").trim() || "Sağlık kaydı";
            const daysLeft = Math.max(0, daysUntil(today, due));
            const body = isDueDay
              ? `${petName} için ${title} bugün. Aşı ve kontrol günü.`
              : `${petName} için ${title} hatırlatması. İşlem gününe ${daysLeft} gün var.`;
            items[i] = {...item, sentFor: today};
            changed = true;
            // Kilidi hemen yaz; ardından bildir (çift SMS/mail engeli).
            await doc.ref.set({
              health_calendar: {
                enabled: calendar.enabled === true,
                timeHour: Number(calendar.timeHour || 20),
                items,
              },
            }, {merge: true});
            const ok = await notifyUser(doc.id, {
              title: "Sağlık hatırlatması",
              body,
              category: "reminder",
              data: {
                type: "health_reminder",
                procedure: title,
                nextDueDate: due,
              },
              forceInApp: true,
              forceChannels: true,
            });
            if (!ok) {
              logger.warn("Health reminder notify returned false", {
                uid: doc.id,
                title,
              });
              continue;
            }
            sent += 1;
          }
          if (changed) {
            await doc.ref.set({
              health_calendar: {
                enabled: calendar.enabled === true,
                timeHour: Number(calendar.timeHour || 20),
                items,
              },
            }, {merge: true});
          }
        }
        } catch (userErr) {
          logger.error("Reminder user failed", {
            uid: doc.id,
            error: String(userErr && userErr.message || userErr),
          });
        }
      }
      logger.info("Reminders processed", {
        today,
        hour,
        matched: byId.size,
        sent,
      });
    },
);

async function assertAdmin(uid) {
  const snap = await db().collection("users").doc(uid).get();
  const data = snap.data() || {};
  const role = String(data.user_role || data.role || "").toLowerCase();
  if (role !== "admin") {
    throw new HttpsError("permission-denied", "Bu islem icin yetkiniz yok.");
  }
}


exports.birfaturaApi = onRequest({
  region: "europe-west1",
  cors: true,
  invoker: "public",
  timeoutSeconds: 60,
}, handleBirfaturaRequest);

exports.getBirfaturaConfig = onCall({
  region: "europe-west1",
  cors: true,
  invoker: "public",
}, async (request) => {
  if (!request.auth || !request.auth.uid) {
    throw new HttpsError("unauthenticated", "Giris yapin.");
  }
  await assertAdmin(request.auth.uid);
  return ensureBirfaturaSettings();
});

exports.getSofttrSettings = onCall({
  region: "europe-west1",
  cors: true,
  invoker: "public",
}, async (request) => {
  if (!request.auth || !request.auth.uid) {
    throw new HttpsError("unauthenticated", "Giris yapin.");
  }
  await assertAdmin(request.auth.uid);
  const snap = await db().doc(softtr.SETTINGS_PATH).get();
  return softtr.publicSettings(snap.data() || {});
});

exports.saveSofttrSettings = onCall({
  region: "europe-west1",
  cors: true,
  invoker: "public",
}, async (request) => {
  if (!request.auth || !request.auth.uid) {
    throw new HttpsError("unauthenticated", "Giris yapin.");
  }
  await assertAdmin(request.auth.uid);
  try {
    return await softtr.saveSettings(request.data || {});
  } catch (error) {
    throw new HttpsError("internal", String(error.message || error));
  }
});

exports.syncSofttrStockNow = onCall({
  region: "europe-west1",
  cors: true,
  invoker: "public",
  timeoutSeconds: 120,
}, async (request) => {
  if (!request.auth || !request.auth.uid) {
    throw new HttpsError("unauthenticated", "Giris yapin.");
  }
  await assertAdmin(request.auth.uid);
  try {
    return await softtr.syncFromSofttr();
  } catch (error) {
    logger.error("Softtr manual sync failed", {error: String(error)});
    throw new HttpsError("failed-precondition", String(error.message || error));
  }
});

exports.pushSofttrProductStock = onCall({
  region: "europe-west1",
  cors: true,
  invoker: "public",
}, async (request) => {
  if (!request.auth || !request.auth.uid) {
    throw new HttpsError("unauthenticated", "Giris yapin.");
  }
  await assertAdmin(request.auth.uid);
  try {
    return await softtr.pushProductById(request.data?.productId);
  } catch (error) {
    throw new HttpsError("failed-precondition", String(error.message || error));
  }
});

exports.syncSofttrStock = onSchedule(
    {
      schedule: "every 5 minutes",
      region: "europe-west1",
      timeZone: "Europe/Istanbul",
      timeoutSeconds: 120,
    },
    async () => {
      const settings = await softtr.readSettings();
      if (!settings.enabled) {
        logger.info("Softtr sync skipped (disabled)");
        return;
      }
      try {
        await softtr.syncFromSofttr();
      } catch (error) {
        logger.error("Softtr scheduled sync failed", {error: String(error)});
        await db().doc(softtr.SETTINGS_PATH).set({
          lastError: String(error.message || error).slice(0, 240),
          lastSyncAt: FieldValue.serverTimestamp(),
        }, {merge: true});
      }
    },
);

exports.backfillStorageCacheControl = onSchedule(
    {
      schedule: "every 1 minutes",
      region: "europe-west1",
      timeZone: "Europe/Istanbul",
      timeoutSeconds: 540,
    },
    async () => {
      try {
        await backfillStorageCacheControl();
      } catch (error) {
        logger.error("Storage cache backfill failed", {error: String(error)});
      }
    },
);

exports.assignUserCoupon = onCall(callOpts(), async (request) => {
  if (!request.auth || !request.auth.uid) {
    throw new HttpsError("unauthenticated", "Giris yapin.");
  }
  await assertAdmin(request.auth.uid);
  const userId = String(request.data?.userId || "").trim();
  const couponId = String(request.data?.couponId || "").trim();
  const queueId = String(request.data?.queueId || "").trim();
  const notify = request.data?.notify !== false;
  if (!userId || !couponId) {
    throw new HttpsError("invalid-argument", "Musteri ve kupon gerekli.");
  }
  const granted = await grantCouponToUser(userId, couponId);
  if (!granted) {
    throw new HttpsError("not-found", "Kupon bulunamadi veya pasif.");
  }
  if (queueId) {
    await db().collection("food_coupon_queue").doc(queueId).set({
      status: "assigned",
      couponId: granted.id,
      couponCode: granted.code,
      updatedAt: FieldValue.serverTimestamp(),
    }, {merge: true});
  }
  if (notify) {
    await notifyUser(userId, {
      title: "Kuponunuz tanımlandı",
      body: `${granted.code} kuponu hesabınıza eklendi. ${granted.label} indirim için sipariş onayında kullanabilirsiniz.`,
      category: "campaign",
      data: {
        type: "coupon_assigned",
        couponId: granted.id,
        couponCode: granted.code,
      },
    });
  }
  return {ok: true, code: granted.code, label: granted.label};
});

exports.dispatchOrderNotice = onCall(callOpts(), async (request) => {
  if (!request.auth || !request.auth.uid) {
    throw new HttpsError("unauthenticated", "Giris yapin.");
  }
  await assertAdmin(request.auth.uid);
  const orderId = String(request.data?.orderId || "").trim();
  if (!orderId) {
    throw new HttpsError("invalid-argument", "Siparis no gerekli.");
  }
  const result = await dispatchOrderStatusNotice(
      db().collection("orders").doc(orderId),
      {force: request.data?.force === true},
  );
  if (!result.ok && result.error === "missing-order") {
    throw new HttpsError("not-found", "Siparis bulunamadi.");
  }
  return result;
});

exports.saveMailRelaySettings = onCall(callOpts(), async (request) => {
  if (!request.auth || !request.auth.uid) {
    throw new HttpsError("unauthenticated", "Giris yapin.");
  }
  await assertAdmin(request.auth.uid);
  const relayUrl = String(request.data?.relayUrl || "").trim();
  const relaySecret = String(request.data?.relaySecret || "").trim();
  if (!/^https:\/\//i.test(relayUrl)) {
    throw new HttpsError("invalid-argument", "Gecerli https relayUrl gerekli.");
  }
  if (relaySecret.length < 16) {
    throw new HttpsError("invalid-argument", "relaySecret en az 16 karakter olmali.");
  }
  await db().doc("settings/mail").set({
    provider: "gmail-relay",
    relayUrl,
    relaySecret,
    fromEmail: MAIL_USER,
    notifyEmail: ADMIN_NOTIFY_EMAIL,
    updatedAt: FieldValue.serverTimestamp(),
    updatedBy: request.auth.uid,
  }, {merge: true});
  return {ok: true};
});

/**
 * Bootstrap / ops: set relay + resend admin order mail without client auth.
 * Header: x-relay-secret must match settings secret / RELAY_BOOTSTRAP_SECRET.
 */
const RELAY_BOOTSTRAP_SECRET = "wt7sbR1E8zXkxYQ4g3BWfpHZKIFn9DcPT6daL2ui";
exports.mailRelayAdmin = onRequest({
  region: "europe-west1",
  secrets: [smtpPassword],
  timeoutSeconds: 120,
  cors: true,
}, async (req, res) => {
  try {
    const secret = String(
        req.get("x-relay-secret") ||
        req.query.secret ||
        (req.body && req.body.secret) ||
        "",
    ).trim();
    if (secret !== RELAY_BOOTSTRAP_SECRET) {
      res.status(401).json({ok: false, error: "unauthorized"});
      return;
    }
    if (req.method === "GET") {
      const snap = await db().doc("settings/mail").get();
      const data = snap.data() || {};
      res.json({
        ok: true,
        hasRelay: Boolean(data.relayUrl && data.relaySecret),
        relayUrl: data.relayUrl || "",
        provider: data.provider || "",
        notifyEmail: ADMIN_NOTIFY_EMAIL,
      });
      return;
    }
    if (req.method !== "POST") {
      res.status(405).json({ok: false, error: "method"});
      return;
    }
    const body = typeof req.body === "object" && req.body ? req.body : {};
    const action = String(body.action || "").trim();

    if (action === "setRelay") {
      const relayUrl = String(body.relayUrl || "").trim();
      const relaySecret = String(body.relaySecret || RELAY_BOOTSTRAP_SECRET).trim();
      if (!/^https:\/\//i.test(relayUrl)) {
        res.status(400).json({ok: false, error: "invalid-relayUrl"});
        return;
      }
      if (relaySecret.length < 16) {
        res.status(400).json({ok: false, error: "invalid-relaySecret"});
        return;
      }
      await db().doc("settings/mail").set({
        provider: "https-relay",
        relayUrl,
        relaySecret,
        fromEmail: MAIL_USER,
        notifyEmail: ADMIN_NOTIFY_EMAIL,
        updatedAt: FieldValue.serverTimestamp(),
        updatedBy: "mailRelayAdmin",
      }, {merge: true});
      res.json({ok: true, relayUrl});
      return;
    }

    if (action === "resend") {
      const orderId = String(body.orderId || "").trim();
      if (!orderId) {
        res.status(400).json({ok: false, error: "missing-orderId"});
        return;
      }
      const ref = db().collection("orders").doc(orderId);
      const snap = await ref.get();
      if (!snap.exists) {
        res.status(404).json({ok: false, error: "missing-order"});
        return;
      }
      const result = await sendAdminNewOrderMail(ref, snap.data() || {}, orderId, {
        force: true,
      });
      res.json({ok: !!result.ok, queued: !!result.queued, error: result.error || ""});
      return;
    }

    if (action === "test") {
      const to = String(body.to || ADMIN_NOTIFY_EMAIL).trim();
      const result = await sendMail({
        to,
        kind: "mail-relay-test",
        subject: "geliyor.tr mail relay test",
        text: "Mail relay test basarili.",
        html: "<p>Mail relay test basarili.</p>",
      });
      res.json(result);
      return;
    }

    res.status(400).json({ok: false, error: "unknown-action"});
  } catch (error) {
    logger.error("mailRelayAdmin failed", {error: String(error)});
    res.status(500).json({ok: false, error: String(error && error.message ? error.message : error)});
  }
});

exports.resendAdminOrderMail = onCall({
  ...callOpts(),
  timeoutSeconds: 120,
}, async (request) => {
  if (!request.auth || !request.auth.uid) {
    throw new HttpsError("unauthenticated", "Giris yapin.");
  }
  await assertAdmin(request.auth.uid);
  const orderId = String(request.data?.orderId || "").trim();
  if (!orderId) {
    throw new HttpsError("invalid-argument", "Siparis no gerekli.");
  }
  const ref = db().collection("orders").doc(orderId);
  const snap = await ref.get();
  if (!snap.exists) {
    throw new HttpsError("not-found", "Siparis bulunamadi.");
  }
  const result = await sendAdminNewOrderMail(ref, snap.data() || {}, orderId, {
    force: true,
  });
  if (result.ok) return result;
  // Anlık SMTP timeout’ta kuyruklandıysa paneli “başarısız” sayma.
  if (result.queued) {
    return {
      ok: false,
      queued: true,
      error: result.error || "mail-queued",
      message: "SMTP simdilik yanit vermiyor; mail kuyruga alindi, birkac dakika icinde tekrar denenecek.",
    };
  }
  throw new HttpsError("internal", result.error || "Mail gonderilemedi.");
});

/** SMTP aralıklı düşüyor; bekleyen admin sipariş maillerini yeniden dener. */
exports.processMailOutbox = onSchedule({
  schedule: "every 2 minutes",
  region: "europe-west1",
  secrets: [smtpPassword],
  timeoutSeconds: 120,
}, async () => {
  const nowMs = Date.now();
  const snap = await db().collection("mail_outbox")
      .where("status", "==", "pending")
      .limit(20)
      .get();
  if (snap.empty) return;

  const due = snap.docs
      .filter((doc) => {
        const next = doc.get("nextAttemptAt");
        if (!next || typeof next.toMillis !== "function") return true;
        return next.toMillis() <= nowMs;
      })
      .slice(0, 8);
  if (!due.length) return;

  let sent = 0;
  let failed = 0;
  for (const doc of due) {
    const data = doc.data() || {};
    const attempts = Number(data.attempts || 0) + 1;
    const recipients = Array.isArray(data.to) ?
      data.to.map((v) => normalizeEmail(v)).filter(Boolean) :
      [normalizeEmail(data.to)].filter(Boolean);
    if (!recipients.length) {
      await doc.ref.set({
        status: "failed",
        lastError: "missing-to",
        attempts,
        updatedAt: FieldValue.serverTimestamp(),
      }, {merge: true});
      failed += 1;
      continue;
    }

    let okCount = 0;
    let lastError = "";
    for (const email of recipients) {
      const result = await sendMail({
        to: email,
        kind: String(data.kind || "mail_outbox"),
        subject: String(data.subject || "geliyor.tr"),
        text: String(data.text || ""),
        html: String(data.html || `<p>${escapeHtml(data.text || "")}</p>`),
      });
      if (result.ok) okCount += 1;
      else lastError = result.error || "mail-failed";
    }

    if (okCount > 0) {
      await doc.ref.set({
        status: "sent",
        attempts,
        lastError: FieldValue.delete(),
        sentAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      }, {merge: true});
      const orderId = String(data.orderId || "").trim();
      if (orderId && data.kind === "order_created_admin") {
        try {
          await db().collection("orders").doc(orderId).set({
            mailAdminCreatedAt: FieldValue.serverTimestamp(),
            mailAdminLastError: FieldValue.delete(),
            updatedAt: FieldValue.serverTimestamp(),
          }, {merge: true});
        } catch (error) {
          logger.warn("Outbox order stamp failed", {
            orderId,
            error: String(error),
          });
        }
      }
      sent += 1;
      continue;
    }

    const giveUp = attempts >= 12;
    const delayMin = Math.min(30, Math.max(2, attempts * 2));
    const next = Timestamp.fromMillis(Date.now() + delayMin * 60 * 1000);
    await doc.ref.set({
      status: giveUp ? "failed" : "pending",
      attempts,
      lastError: String(lastError || "mail-failed").slice(0, 240),
      nextAttemptAt: giveUp ? FieldValue.delete() : next,
      updatedAt: FieldValue.serverTimestamp(),
    }, {merge: true});
    failed += 1;
  }

  logger.info("Mail outbox processed", {
    scanned: snap.size,
    due: due.length,
    sent,
    failed,
  });
});

exports.deleteOrder = onCall(callOpts(), async (request) => {
  if (!request.auth || !request.auth.uid) {
    throw new HttpsError("unauthenticated", "Giris yapin.");
  }
  await assertAdmin(request.auth.uid);
  const orderId = String(request.data?.orderId || "").trim();
  if (!orderId) {
    throw new HttpsError("invalid-argument", "Siparis no gerekli.");
  }
  const orderRef = db().collection("orders").doc(orderId);
  const snap = await orderRef.get();
  if (!snap.exists) {
    throw new HttpsError("not-found", "Siparis bulunamadi.");
  }
  const data = snap.data() || {};
  try {
    await applyOrderStock(orderRef, {restore: true, force: true});
  } catch (error) {
    logger.error("Order delete stock restore failed", {
      orderId,
      error: String(error),
    });
    throw new HttpsError("internal", "Stok geri yuklenemedi.");
  }
  try {
    await restoreOrderCoupon(data);
  } catch (error) {
    logger.error("Order delete coupon restore failed", {
      orderId,
      error: String(error),
    });
    throw new HttpsError("internal", "Kupon geri yuklenemedi.");
  }
  await orderRef.delete();
  logger.info("Order purged", {orderId, userId: data.userId || ""});
  return {ok: true};
});

exports.saveOrderGifts = onCall(callOpts(), async (request) => {
  if (!request.auth || !request.auth.uid) {
    throw new HttpsError("unauthenticated", "Giris yapin.");
  }
  const orderId = String(request.data?.orderId || "").trim();
  const rawGifts = request.data?.gifts;
  if (!orderId || !Array.isArray(rawGifts) || rawGifts.length === 0) {
    throw new HttpsError("invalid-argument", "Siparis ve hediye gerekli.");
  }
  const gifts = [];
  for (const item of rawGifts) {
    const title = String(item?.title || "").trim();
    if (!title) continue;
    gifts.push({
      productId: String(item?.productId || item?.id || "").trim(),
      title,
      imageUrl: String(item?.imageUrl || item?.imagePath || "").trim(),
      premium: item?.premium === true,
    });
  }
  if (gifts.length === 0) {
    throw new HttpsError("invalid-argument", "Gecerli hediye yok.");
  }
  const orderRef = db().collection("orders").doc(orderId);
  const snap = await orderRef.get();
  if (!snap.exists) {
    throw new HttpsError("not-found", "Siparis bulunamadi.");
  }
  if (String(snap.get("userId") || "") !== request.auth.uid) {
    throw new HttpsError("permission-denied", "Bu siparis size ait degil.");
  }
  const existing = snap.get("gifts");
  if (Array.isArray(existing) && existing.length > 0) {
    throw new HttpsError(
      "failed-precondition",
      "Bu siparis icin hediye secimi tamamlandi.",
    );
  }
  await orderRef.set({
    gifts,
    updatedAt: FieldValue.serverTimestamp(),
  }, {merge: true});
  logger.info("Order gifts saved", {orderId, count: gifts.length});
  return {ok: true, count: gifts.length};
});

function emailOtpRef(uid) {
  return db().collection("email_otp").doc(uid);
}

function normalizeEmail(raw) {
  const email = String(raw || "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return "";
  return email;
}

async function assertEmailAvailable(email, uid) {
  try {
    const other = await getAuth().getUserByEmail(email);
    if (other.uid !== uid) {
      throw new HttpsError(
          "already-exists",
          "Bu e-posta baska bir hesapta kayitli.",
      );
    }
  } catch (error) {
    if (error instanceof HttpsError) throw error;
    if (error.code !== "auth/user-not-found") {
      logger.warn("Email lookup failed", {email, error: String(error)});
    }
  }
}

function escapeHtml(value) {
  return String(value || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
}

async function resolveSmtpIpv4(host) {
  try {
    const {address} = await dns.lookup(host, {family: 4});
    return address || host;
  } catch (error) {
    logger.warn("SMTP IPv4 lookup failed", {host, error: String(error)});
    return host;
  }
}

async function resolveMailRelayConfig() {
  try {
    const snap = await db().doc("settings/mail").get();
    const data = snap.data() || {};
    const relayUrl = String(data.relayUrl || "").trim();
    const relaySecret = String(data.relaySecret || "").trim();
    if (relayUrl && relaySecret) return {relayUrl, relaySecret};
  } catch (error) {
    logger.warn("Mail relay settings lookup failed", {error: String(error)});
  }
  return null;
}

/** GCP → hosting SMTP kapalı; Gmail Apps Script HTTPS rölesi çalışır. */
async function sendMailViaRelay({to, subject, text, html, kind = "email"}) {
  const cfg = await resolveMailRelayConfig();
  if (!cfg) return {ok: false, error: "missing-relay", skipped: true};
  try {
    const response = await withTimeout(
        fetch(cfg.relayUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            // localtunnel interstitial bypass when used as temporary relay
            "Bypass-Tunnel-Reminder": "true",
            "User-Agent": "geliyor-mail-relay/1.0",
          },
          body: JSON.stringify({
            secret: cfg.relaySecret,
            to,
            subject,
            text,
            html,
            kind,
            from: MAIL_USER,
            replyTo: MAIL_USER,
          }),
        }),
        20000,
        "mail-relay-timeout",
    );
    const bodyText = await response.text();
    let body = {};
    try {
      body = bodyText ? JSON.parse(bodyText) : {};
    } catch (_) {
      body = {raw: bodyText};
    }
    if (response.ok && body.ok !== false) {
      logger.info("Email sent via relay", {kind, to});
      return {ok: true, provider: "relay"};
    }
    const err = body.error || `relay-http-${response.status}`;
    logger.warn("Mail relay failed", {kind, error: String(err)});
    return {ok: false, error: String(err)};
  } catch (error) {
    const msg = String(error && error.message ? error.message : error);
    logger.warn("Mail relay exception", {kind, error: msg});
    return {ok: false, error: msg};
  }
}

async function sendMailViaHostingSmtp({to, subject, text, html, kind = "email"}) {
  let pass = "";
  try {
    pass = String(smtpPassword.value() || "").trim();
  } catch (error) {
    return {ok: false, error: "missing-smtp", skipped: true};
  }
  if (!pass) return {ok: false, error: "missing-smtp", skipped: true};

  const ipv4 = await resolveSmtpIpv4(MAIL_HOST);
  const attempts = [
    {authUser: MAIL_USER, port: 587, secure: false},
    {authUser: MAIL_USER, port: 465, secure: true},
  ];
  const payload = {to, subject, text, html};
  const fromList = [MAIL_FROM_ACTIVE, MAIL_FROM_NOREPLY];

  let lastError = "smtp-failed";
  for (const {authUser, port, secure} of attempts) {
    const transporter = nodemailer.createTransport({
      host: ipv4,
      port,
      secure,
      auth: {user: authUser, pass},
      name: MAIL_HOST,
      tls: {
        rejectUnauthorized: false,
        servername: MAIL_HOST,
      },
      family: 4,
      connectionTimeout: 8000,
      greetingTimeout: 8000,
      socketTimeout: 12000,
    });
    for (const from of fromList) {
      try {
        await withTimeout(
            transporter.sendMail({...payload, from}),
            15000,
            "smtp-send-timeout",
        );
        logger.info("Email sent via hosting SMTP", {
          kind, port, authUser, host: ipv4, from,
        });
        return {ok: true, provider: "smtp", from, port, authUser, host: ipv4};
      } catch (error) {
        lastError = String(error && error.message ? error.message : error);
        logger.warn("SMTP attempt failed", {
          error: lastError,
          port,
          authUser,
          from,
          kind,
          host: ipv4,
        });
      }
    }
  }
  return {ok: false, error: lastError};
}

async function sendMail({to, subject, text, html, kind = "email"}) {
  // 1) HTTPS röle (Gmail Apps Script) — GCP’den kesin çalışır
  const viaRelay = await sendMailViaRelay({to, subject, text, html, kind});
  if (viaRelay.ok) return viaRelay;

  // 2) Eski hosting SMTP (çoğu zaman GCP’den timeout)
  const viaSmtp = await sendMailViaHostingSmtp({to, subject, text, html, kind});
  if (viaSmtp.ok) return viaSmtp;

  const error = viaRelay.skipped ?
    (viaSmtp.error || "mail-failed") :
    (viaRelay.error || viaSmtp.error || "mail-failed");
  logger.error("Email send failed", {
    kind,
    error,
    relay: viaRelay.error || "",
    smtp: viaSmtp.error || "",
  });
  return {ok: false, error};
}

async function sendOtpEmail({email, code, message}) {
  return sendMail({
    to: email,
    kind: "email-otp",
    subject: "geliyor.tr e-posta dogrulama kodu",
    text: message,
    html:
      `<p>geliyor.tr e-posta dogrulama kodunuz:</p>` +
      `<p style="font-size:28px;font-weight:700;letter-spacing:4px">${escapeHtml(code)}</p>` +
      `<p>Kod 5 dakika gecerlidir. Bu istegi siz yapmadiysaniz yok sayin.</p>`,
  });
}

exports.sendEmailCode = onCall(emailCallOpts(), async (request) => {
  if (!request.auth || !request.auth.uid) {
    throw new HttpsError("unauthenticated", "Giris yapin.");
  }
  const uid = request.auth.uid;
  const email = normalizeEmail(request.data?.email);
  if (!email) {
    throw new HttpsError("invalid-argument", "Gecerli bir e-posta girin.");
  }
  await assertEmailAvailable(email, uid);

  const ref = emailOtpRef(uid);
  const existing = await ref.get();
  const prev = existing.data() || {};
  const sentAtMs = typeof prev.sentAt?.toMillis === "function"
    ? prev.sentAt.toMillis()
    : 0;
  if (sentAtMs && Date.now() - sentAtMs < 45000) {
    throw new HttpsError(
        "resource-exhausted",
        "Kodu az once gonderdik. 45 saniye sonra tekrar deneyin.",
    );
  }

  const code = String(Math.floor(100000 + Math.random() * 900000));
  const templates = await loadTemplates();
  const message = fillTemplate(templates.emailOtp, {code});
  const result = await sendOtpEmail({email, code, message});
  if (!result.ok) {
    throw new HttpsError(
        "unavailable",
        "Dogrulama kodu e-postaya gonderilemedi. Adresi kontrol edip tekrar deneyin.",
    );
  }

  await ref.set({
    hash: hashOtp(`${uid}:${email}`, code),
    email,
    sentAt: FieldValue.serverTimestamp(),
    expiresAt: Timestamp.fromMillis(Date.now() + 5 * 60 * 1000),
    attempts: 0,
    channel: "email",
  });
  await db().collection("users").doc(uid).set({
    email,
    email_verified: false,
    updatedAt: FieldValue.serverTimestamp(),
  }, {merge: true});
  return {ok: true, channel: "email"};
});

exports.verifyEmailCode = onCall(callOpts(), async (request) => {
  if (!request.auth || !request.auth.uid) {
    throw new HttpsError("unauthenticated", "Giris yapin.");
  }
  const uid = request.auth.uid;
  const email = normalizeEmail(request.data?.email);
  const smsCode = String(request.data?.code || "").trim();
  if (!email || !/^\d{4,8}$/.test(smsCode)) {
    throw new HttpsError("invalid-argument", "E-posta veya kod gecersiz.");
  }

  const ref = emailOtpRef(uid);
  const snap = await ref.get();
  const data = snap.data();
  if (!data?.hash) {
    throw new HttpsError("failed-precondition", "Once dogrulama kodu gonderin.");
  }
  if (data.email && data.email !== email) {
    throw new HttpsError("invalid-argument", "E-posta adresi degismis. Kodu tekrar gonderin.");
  }
  if (data.expiresAt && data.expiresAt.toMillis() < Date.now()) {
    await ref.delete();
    throw new HttpsError("deadline-exceeded", "Kodun suresi doldu. Tekrar gonderin.");
  }
  const attempts = Number(data.attempts || 0);
  if (attempts >= 5) {
    await ref.delete();
    throw new HttpsError("resource-exhausted", "Cok fazla hatali deneme. Kodu tekrar gonderin.");
  }
  if (data.hash !== hashOtp(`${uid}:${email}`, smsCode)) {
    await ref.update({attempts: attempts + 1});
    throw new HttpsError("permission-denied", "Dogrulama kodu hatali.");
  }
  await assertEmailAvailable(email, uid);

  await db().collection("users").doc(uid).set({
    email,
    email_verified: true,
    updatedAt: FieldValue.serverTimestamp(),
  }, {merge: true});
  try {
    await getAuth().updateUser(uid, {email, emailVerified: true});
  } catch (error) {
    if (error.code === "auth/email-already-exists") {
      throw new HttpsError(
          "already-exists",
          "Bu e-posta baska bir hesapta kayitli.",
      );
    }
    logger.warn("Auth email update failed", {uid, error: String(error)});
  }
  await ref.delete();
  return {ok: true, email};
});

exports.setEmailPassword = onCall(callOpts(), async (request) => {
  if (!request.auth || !request.auth.uid) {
    throw new HttpsError("unauthenticated", "Giris yapin.");
  }
  const uid = request.auth.uid;
  const password = String(request.data?.password || "");
  if (password.length < 6) {
    throw new HttpsError("invalid-argument", "Sifre en az 6 karakter olmali.");
  }

  const snap = await db().collection("users").doc(uid).get();
  const data = snap.data() || {};
  const email = normalizeEmail(data.email);
  if (!email || data.email_verified !== true) {
    throw new HttpsError(
        "failed-precondition",
        "Once e-posta adresinizi dogrulayin.",
    );
  }
  await assertEmailAvailable(email, uid);
  try {
    await getAuth().updateUser(uid, {
      email,
      emailVerified: true,
      password,
    });
  } catch (error) {
    if (error.code === "auth/email-already-exists") {
      throw new HttpsError(
          "already-exists",
          "Bu e-posta baska bir hesapta kayitli.",
      );
    }
    logger.error("setEmailPassword failed", {uid, error: String(error)});
    throw new HttpsError("internal", "Sifre kaydedilemedi. Tekrar deneyin.");
  }
  return {ok: true};
});

exports.sendBroadcast = onCall(
    {
      region: "europe-west1",
      cors: true,
      invoker: "public",
      timeoutSeconds: 300,
      memory: "512MiB",
      secrets: [netgsmUser, netgsmPass, netgsmHeader, smtpPassword],
    },
    async (request) => {
      if (!request.auth || !request.auth.uid) {
        throw new HttpsError("unauthenticated", "Giris yapin.");
      }
      await assertAdmin(request.auth.uid);

      const title = String(request.data?.title || "").trim().slice(0, 80);
      const body = String(request.data?.body || "").trim().slice(0, 500);
      const selfOnly = request.data?.target === "self";
      if (!title || !body) {
        throw new HttpsError("invalid-argument", "Baslik ve metin gerekli.");
      }

      const uids = [];
      if (selfOnly) {
        uids.push(request.auth.uid);
      } else {
        const snap = await db().collection("users").get();
        for (const doc of snap.docs) {
          const data = doc.data() || {};
          if (data.is_guest === true) continue;
          if (data.active === false) continue;
          uids.push(doc.id);
        }
      }

      const broadcastRef = db().collection("broadcasts").doc();
      await broadcastRef.set({
        title,
        body,
        category: "campaign",
        target: selfOnly ? "self" : "all",
        sentBy: request.auth.uid,
        sentByEmail: request.auth.token?.email || "",
        recipientCount: uids.length,
        sentCount: 0,
        status: "sending",
        createdAt: FieldValue.serverTimestamp(),
      });

      let sentCount = 0;
      for (let i = 0; i < uids.length; i += 8) {
        const chunk = uids.slice(i, i + 8);
        await Promise.all(chunk.map((uid) => notifyUser(uid, {
          title,
          body,
          category: "campaign",
          data: {type: "broadcast", broadcastId: broadcastRef.id},
        })));
        sentCount += chunk.length;
      }

      await broadcastRef.set({
        sentCount,
        status: "sent",
      }, {merge: true});

      logger.info("Broadcast sent", {
        id: broadcastRef.id,
        sentCount,
        selfOnly,
      });
      return {
        id: broadcastRef.id,
        sentCount,
        recipientCount: uids.length,
        selfOnly,
      };
    },
);

const REFERRAL_INVITE_CODE = "GELIYOR100";
const REFERRAL_INVITE_COOLDOWN_MS = 45 * 1000;
const REFERRAL_INVITE_DAILY_LIMIT = 8;

function istanbulDayKey() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Istanbul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function firstNameOf(value) {
  const name = String(value || "").trim().split(/\s+/)[0] || "";
  return name.slice(0, 24);
}

exports.sendReferralInvite = onCall(inviteCallOpts(), async (request) => {
  if (!request.auth || !request.auth.uid) {
    throw new HttpsError("unauthenticated", "Giris yapin.");
  }
  const uid = request.auth.uid;
  const channel = String(request.data?.channel || "").trim().toLowerCase();
  if (channel !== "phone" && channel !== "email") {
    throw new HttpsError("invalid-argument", "Telefon veya e-posta secin.");
  }

  const userSnap = await db().collection("users").doc(uid).get();
  const user = userSnap.data() || {};
  const inviterName = firstNameOf(
      realName(user.display_name, user.fullName, request.auth.token?.name),
  ) || "Arkadasin";

  const quotaRef = db().collection("referral_invite_quota").doc(uid);
  const quotaSnap = await quotaRef.get();
  const quota = quotaSnap.data() || {};
  const lastMs = typeof quota.lastSentAt?.toMillis === "function"
    ? quota.lastSentAt.toMillis()
    : 0;
  if (lastMs && Date.now() - lastMs < REFERRAL_INVITE_COOLDOWN_MS) {
    throw new HttpsError(
        "resource-exhausted",
        "Daveti az once gonderdik. 45 saniye sonra tekrar deneyin.",
    );
  }
  const dayKey = istanbulDayKey();
  const dayCount = quota.dayKey === dayKey ? Number(quota.dayCount || 0) : 0;
  if (dayCount >= REFERRAL_INVITE_DAILY_LIMIT) {
    throw new HttpsError(
        "resource-exhausted",
        "Gunluk davet limitine ulastiniz. Yarin tekrar deneyin.",
    );
  }

  let destination = "";
  let result;
  if (channel === "phone") {
    const gsmno = normalizePhone(request.data?.to || request.data?.phone);
    if (!gsmno) {
      throw new HttpsError("invalid-argument", "Gecerli bir telefon numarasi girin.");
    }
    const mine = normalizePhone(user.phone_number || user.phone || "");
    if (mine && mine === gsmno) {
      throw new HttpsError("invalid-argument", "Kendinizi davet edemezsiniz.");
    }
    destination = gsmno;
    const message =
      `${inviterName} seni geliyor.tr'ye davet etti. Davet kodun: ` +
      `${REFERRAL_INVITE_CODE}. Ilk alisverisinde kullan, ikiniz de ` +
      `Dost Puan kazanin. geliyor.tr`;
    result = await sendNetgsmSms({
      phone: gsmno,
      message,
      kind: "referral-invite",
      docPath: quotaRef.path,
    });
    if (!result.ok) {
      throw new HttpsError(
          "unavailable",
          "SMS gonderilemedi. Biraz sonra tekrar deneyin.",
      );
    }
  } else {
    const email = normalizeEmail(request.data?.to || request.data?.email);
    if (!email) {
      throw new HttpsError("invalid-argument", "Gecerli bir e-posta girin.");
    }
    const mine = normalizeEmail(user.email || "");
    if (mine && mine === email) {
      throw new HttpsError("invalid-argument", "Kendinizi davet edemezsiniz.");
    }
    destination = email;
    const safeName = escapeHtml(inviterName);
    const safeCode = escapeHtml(REFERRAL_INVITE_CODE);
    result = await sendMail({
      to: email,
      kind: "referral-invite",
      subject: "geliyor.tr davet kodu",
      text:
        `${inviterName} seni geliyor.tr'ye davet etti.\n\n` +
        `Davet kodun: ${REFERRAL_INVITE_CODE}\n\n` +
        `Ilk alisverisinde bu kodu kullan; sen avantajli basla, ` +
        `davet eden Dost Puan kazansin.\n\ngeliyor.tr`,
      html:
        `<p><strong>${safeName}</strong> seni geliyor.tr'ye davet etti.</p>` +
        `<p>Davet kodun:</p>` +
        `<p style="font-size:28px;font-weight:700;letter-spacing:2px">${safeCode}</p>` +
        `<p>Ilk alisverisinde bu kodu kullan; sen avantajli basla, ` +
        `davet eden Dost Puan kazansin.</p>` +
        `<p>geliyor.tr</p>`,
    });
    if (!result.ok) {
      throw new HttpsError(
          "unavailable",
          "E-posta gonderilemedi. Adresi kontrol edip tekrar deneyin.",
      );
    }
  }

  await quotaRef.set({
    lastSentAt: FieldValue.serverTimestamp(),
    dayKey,
    dayCount: dayCount + 1,
    lastChannel: channel,
    updatedAt: FieldValue.serverTimestamp(),
  }, {merge: true});
  await db().collection("referral_invites").add({
    uid,
    inviterName,
    channel,
    destination,
    code: REFERRAL_INVITE_CODE,
    jobid: result.jobid || "",
    createdAt: FieldValue.serverTimestamp(),
  });
  logger.info("Referral invite sent", {uid, channel, destination});
  return {ok: true, channel};
});
