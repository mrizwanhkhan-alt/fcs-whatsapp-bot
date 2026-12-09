"use strict";

const crypto = require("node:crypto");
const { Readable } = require("node:stream");
const MAX_BYTES = 20 * 1024 * 1024;
const inflight = new Map();

function isFranchisePdf(message) {
  if (message?.type !== "document" || !message.document?.id || !message.id) return false;
  const d = message.document;
  const filename = String(d.filename || "");
  if (!/\.pdf$/i.test(filename) || !["application/pdf", "application/octet-stream", ""].includes(String(d.mime_type || ""))) return false;
  const caption = String(d.caption || "").trim();
  // Restrict intake to explicitly identified application PDFs, not CVs,
  // personal documents, or unrelated attachments.
  return /(?:fcs[\s_-]*)?(?:free[\s_-]*)?franchise[\s_-]*(?:app(?:lication)?[\s_-]*)?form/i.test(filename) ||
    /(?:city[\s_-]*business[\s_-]*center|fcs[\s_-]*cbc)[\s_-]*(?:app(?:lication)?[\s_-]*)?form/i.test(filename) ||
    /^(?:FCS[- ]FF|FCS[- ]CBC|FCS FRANCHISE APPLICATION|FCS CITY BUSINESS CENTER APPLICATION)$/i.test(caption);
}

function validatePdf(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 8 || buffer.length > MAX_BYTES ||
      !buffer.subarray(0, 5).equals(Buffer.from("%PDF-"))) {
    throw new Error("Invalid or oversized application PDF");
  }
  return crypto.createHash("sha256").update(buffer).digest("hex");
}
function eventKey(message) {
  return crypto.createHash("sha256").update(String(message.id)).digest("hex");
}
function normalizePhone(value) {
  let n = String(value || "").trim().replace(/[\s()+-]/g, "");
  if (n.startsWith("0092")) n = n.slice(2);
  if (/^03\d{9}$/.test(n)) n = "92" + n.slice(1);
  if (/^3\d{9}$/.test(n)) n = "92" + n;
  return /^923\d{9}$/.test(n) ? n : "";
}
function senderProof(number, secret) {
  const n = normalizePhone(number);
  if (!n || !secret) return "";
  return crypto.createHmac("sha256", secret).update("fcs-franchise-sender-v1:" + n).digest("hex");
}
function receiptProperties(message, secret) {
  const proof = senderProof(message.from, secret);
  const epoch = Number(message.timestamp);
  if (!proof || !Number.isSafeInteger(epoch) || epoch <= 0 || epoch > Math.floor(Date.now()/1000) + 60) return {};
  return { fcs_sender_hmac: proof, fcs_received_epoch: String(epoch) };
}
function safeName(name) {
  return String(name || "application.pdf").replace(/[^a-zA-Z0-9._-]/g, "_").slice(-100);
}

async function boundedFetch(url, token, maxBytes, fetchImpl = fetch) {
  const u = new URL(url);
  if (u.protocol !== "https:" || u.username || u.password ||
      !["graph.facebook.com", "lookaside.fbsbx.com"].includes(u.hostname)) {
    throw new Error("Unexpected Meta media host");
  }
  const response = await fetchImpl(u, {
    headers: { Authorization: "Bearer " + token },
    redirect: "error",
    signal: AbortSignal.timeout(20000)
  });
  if (!response.ok || !response.body) throw new Error("Meta media unavailable: " + response.status);
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new Error("Meta media size limit exceeded");
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function makeDrive() {
  const { google } = require("googleapis");
  const oauth = process.env.FRANCHISE_DRIVE_OAUTH_JSON;
  let auth;
  if (oauth) {
    const c = JSON.parse(oauth);
    auth = new google.auth.OAuth2(c.client_id, c.client_secret);
    auth.setCredentials({ refresh_token: c.refresh_token });
  } else {
    auth = new google.auth.GoogleAuth({
      credentials: JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT),
      scopes: ["https://www.googleapis.com/auth/drive"]
    });
  }
  return google.drive({ version: "v3", auth });
}

async function persistApplication(message, { drive, folderId, token, download = boundedFetch, allowMyDrive = false, senderSecret = '' }) {
  if (!isFranchisePdf(message)) throw new Error("Not an identified franchise PDF");
  if (!folderId || !token) throw new Error("Application intake not configured");
  const key = eventKey(message);
  const folder = (await drive.files.get({
    fileId: folderId, supportsAllDrives: true,
    fields: "id,mimeType,driveId,capabilities(canAddChildren)"
  })).data;
  if (folder.mimeType !== "application/vnd.google-apps.folder" ||
      !folder.capabilities?.canAddChildren || (!folder.driveId && !allowMyDrive)) {
    throw new Error("Private writable intake storage is not configured");
  }

  // Do not restrict lookup to Incoming: a registered original may have moved
  // to the archive. Only a verified stored event is considered complete.
  const list = (await drive.files.list({
    q: "trashed = false and properties has { key='fcs_event_sha256' and value='" + key + "' }",
    fields: "nextPageToken,files(id,properties,size,md5Checksum)",
    pageSize: 100, supportsAllDrives: true, includeItemsFromAllDrives: true,
    ...(folder.driveId ? { corpora: "drive", driveId: folder.driveId } : { corpora: "user" })
  })).data;
  if (list.nextPageToken || (list.files || []).length > 1) throw new Error("Duplicate storage records require review");
  const existing = list.files?.[0];
  if (existing) {
    if (!existing.properties?.fcs_pdf_sha256 || !existing.size || !existing.md5Checksum ||
        existing.properties.fcs_pdf_md5 !== existing.md5Checksum ||
        existing.properties.fcs_pdf_bytes !== String(existing.size)) {
      throw new Error("Existing stored application requires review");
    }
    return { fileId: existing.id, duplicate: true };
  }

  const metadata = JSON.parse((await download(
    "https://graph.facebook.com/v21.0/" + encodeURIComponent(message.document.id),
    token, 1024 * 1024
  )).toString("utf8"));
  if (metadata.mime_type && !["application/pdf", "application/octet-stream"].includes(metadata.mime_type)) {
    throw new Error("Meta media MIME mismatch");
  }
  if (Number(metadata.file_size) > MAX_BYTES) throw new Error("PDF exceeds intake limit");
  const buffer = await download(metadata.url, token, MAX_BYTES);
  const hash = validatePdf(buffer);
  const md5 = crypto.createHash("md5").update(buffer).digest("hex");
  const stored = (await drive.files.create({
    supportsAllDrives: true,
    requestBody: {
      name: key.slice(0, 16) + "_" + safeName(message.document.filename),
      parents: [folderId],
      mimeType: "application/pdf",
      // No phone number, identity document, or applicant name in metadata.
      properties: { fcs_event_sha256: key, fcs_pdf_sha256: hash, fcs_pdf_md5: md5, fcs_pdf_bytes: String(buffer.length), ...receiptProperties(message, senderSecret) }
    },
    media: { mimeType: "application/pdf", body: Readable.from(buffer) },
    fields: "id,size,md5Checksum,properties"
  })).data;
  if (!stored.id || Number(stored.size) !== buffer.length || stored.md5Checksum !== md5 ||
      stored.properties?.fcs_pdf_sha256 !== hash || stored.properties?.fcs_pdf_md5 !== md5 ||
      stored.properties?.fcs_pdf_bytes !== String(buffer.length)) throw new Error("Stored PDF verification failed");
  return { fileId: stored.id, duplicate: false };
}

function intakeEnabled() {
  return process.env.FRANCHISE_PDF_INTAKE_ENABLED === "true";
}
function captureFranchisePdf(message, deps) {
  const key = eventKey(message);
  if (inflight.has(key)) return inflight.get(key);
  const p = Promise.resolve().then(() => persistApplication(message, deps || {
    drive: makeDrive(),
    folderId: process.env.FRANCHISE_INCOMING_FOLDER_ID,
    token: process.env.WHATSAPP_TOKEN,
    allowMyDrive: Boolean(process.env.FRANCHISE_DRIVE_OAUTH_JSON),
    senderSecret: process.env.META_APP_SECRET
  })).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

module.exports = { isFranchisePdf, intakeEnabled, captureFranchisePdf, persistApplication, validatePdf, eventKey, makeDrive, normalizePhone, senderProof };
