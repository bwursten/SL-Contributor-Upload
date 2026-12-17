// Outing intake backend: verifies the captcha, receives the form, builds a Box folder per unit,
// uploads portraits, waivers and captions, and returns a Box upload-request link for the outing photos.
// Requires Node 18+.  npm i express multer cors
const express = require("express");
const multer = require("multer");
const cors = require("cors");
const path = require("path");

const {
  BOX_CLIENT_ID, BOX_CLIENT_SECRET, BOX_ENTERPRISE_ID,
  BOX_ROOT_FOLDER_ID,            // parent folder for all unit folders
  BOX_FILE_REQUEST_TEMPLATE_ID,  // ID of a Box File Request (upload link) to copy per unit; optional
  TURNSTILE_SECRET,              // Cloudflare Turnstile secret key; captcha is skipped if unset (dev only)
  ALLOWED_ORIGIN = "https://bwursten.github.io/SL-Contributor-Upload/",
  PORT = 3000,
} = process.env;

const app = express();
app.use(cors({ origin: ALLOWED_ORIGIN }));
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024, files: 400 } });

// ---- Box helpers ----
let tok = { v: null, exp: 0 };
async function token() {
  if (tok.v && Date.now() < tok.exp) return tok.v;
  const r = await fetch("https://api.box.com/oauth2/token", {
    method: "POST",
    body: new URLSearchParams({
      client_id: BOX_CLIENT_ID, client_secret: BOX_CLIENT_SECRET,
      grant_type: "client_credentials", box_subject_type: "enterprise", box_subject_id: BOX_ENTERPRISE_ID,
    }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error("Box auth failed");
  tok = { v: j.access_token, exp: Date.now() + (j.expires_in - 120) * 1000 };
  return tok.v;
}
async function box(p, opts = {}) {
  const r = await fetch("https://api.box.com/2.0" + p, {
    ...opts,
    headers: { Authorization: "Bearer " + (await token()), "Content-Type": "application/json", ...(opts.headers || {}) },
  });
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, j };
}
async function createFolder(name, parentId) {
  let r = await box("/folders", { method: "POST", body: JSON.stringify({ name, parent: { id: parentId } }) });
  if (r.status === 409) // name taken (e.g., second submission same day)
    r = await box("/folders", { method: "POST", body: JSON.stringify({ name: name + " (" + Date.now().toString(36) + ")", parent: { id: parentId } }) });
  if (!r.ok) throw new Error("Could not create Box folder");
  return r.j.id;
}
async function uploadFile(folderId, name, buf) {
  const fd = new FormData();
  fd.append("attributes", JSON.stringify({ name, parent: { id: folderId } }));
  fd.append("file", new Blob([buf]), name);
  const r = await fetch("https://upload.box.com/api/2.0/files/content", {
    method: "POST", headers: { Authorization: "Bearer " + (await token()) }, body: fd,
  });
  if (!r.ok) throw new Error("Box upload failed: " + name);
}
async function inBatches(jobs, size = 3) { // modest concurrency to stay under Box rate limits
  for (let i = 0; i < jobs.length; i += size) await Promise.all(jobs.slice(i, i + size).map((j) => j()));
}

// ---- utils ----
const clean = (s, n = 200) => String(s || "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, n);
const fname = (s) => clean(s, 80).replace(/[\\/:*?"<>|]/g, "").replace(/\s+/g, " ");
const csv = (v) => '"' + String(v).replace(/"/g, '""') + '"';
const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, "");
const ALLOWED_EXT = new Set([".pdf", ".zip", ".jpg", ".jpeg", ".png", ".heic"]);
const extOf = (n, fallback = ".pdf") => { const e = path.extname(String(n)).toLowerCase(); return ALLOWED_EXT.has(e) ? e : fallback; };

async function captchaOk(tokenValue, ip) {
  if (!TURNSTILE_SECRET) return true;
  if (!tokenValue) return false;
  const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
    method: "POST", body: new URLSearchParams({ secret: TURNSTILE_SECRET, response: tokenValue, remoteip: ip || "" }),
  });
  const j = await r.json().catch(() => ({}));
  return !!j.success;
}

app.post("/api/submit", upload.any(), async (req, res) => {
  try {
    const b = req.body;
    if (b.website) return res.json({ ok: true }); // honeypot: pretend success to bots
    if (!(await captchaOk(b.captchaToken, req.ip)))
      return res.status(400).json({ ok: false, error: "Captcha check failed. Please try again." });

    const unit = {
      type: ["Pack", "Troop", "Crew", "Ship"].includes(b.unitType) ? b.unitType : null,
      number: fname(b.unitNumber),
      city: fname(b.city), state: clean(b.state, 2).toUpperCase(),
      desc: clean(b.outingDesc, 1500), loc: clean(b.outingLoc), date: clean(b.outingDate, 60),
      contact: clean(b.contactName, 80), position: clean(b.contactPosition, 80),
      email: clean(b.contactEmail, 120), phone: clean(b.contactPhone, 30),
    };
    if (!unit.type || !unit.number || !unit.city || !/^[A-Z]{2}$/.test(unit.state) || !/^\S+@\S+\.\S+$/.test(unit.email))
      return res.status(400).json({ ok: false, error: "Missing or invalid unit/contact information." });

    const n = Math.min(parseInt(b.count, 10) || 0, 150);
    const files = {}; const bulk = [];
    for (const f of req.files) { if (f.fieldname === "bulk_waivers") bulk.push(f); else files[f.fieldname] = f; }
    const people = [];
    for (let i = 0; i < n; i++) {
      const photo = files["p_photo_" + i];
      const p = {
        first: fname(b["p_first_" + i]), last: fname(b["p_last_" + i]),
        kind: b["p_type_" + i] === "adult" ? "Adult" : "Youth", role: fname(b["p_role_" + i]),
        photo, waiver: files["p_waiver_" + i] || null,
      };
      if (!p.first || !p.last || !p.role || !photo) return res.status(400).json({ ok: false, error: `Participant ${i + 1} is incomplete.` });
      people.push(p);
    }
    if (!people.length) return res.status(400).json({ ok: false, error: "Add at least one participant." });

    // Folder tree:  Root / Troop 123 - Springfield IL - 2026-12-17 / {Portraits, Waivers, Outing Photos}
    const stamp = new Date().toISOString().slice(0, 10);
    const unitFolder = await createFolder(`${unit.type} ${unit.number} - ${unit.city} ${unit.state} - ${stamp}`, BOX_ROOT_FOLDER_ID);
    const portraits = await createFolder("Portraits", unitFolder);
    const waivers = await createFolder("Waivers", unitFolder);
    const outing = await createFolder("Outing Photos", unitFolder);

    const usedP = new Set(), usedW = new Set();
    const unique = (set, base, ext) => { let out = base + ext, k = 2; while (set.has(out.toLowerCase())) out = `${base} (${k++})${ext}`; set.add(out.toLowerCase()); return out; };
    const jobs = [];

    // Portraits: filename carries the caption so it survives even if the CSV is lost
    const rows = [["File", "First", "Last", "Type", "Rank or Position", "Caption", "Waiver"]];
    const bulkNames = bulk.map((f) => norm(f.originalname));
    const hasZip = bulk.some((f) => extOf(f.originalname, "") === ".zip");
    const missing = [];
    for (const p of people) {
      const pfile = unique(usedP, `${p.last}_${p.first} - ${p.role}`.replace(/\s+/g, " "), ".jpg");
      jobs.push(() => uploadFile(portraits, pfile, p.photo.buffer));

      let waiverStatus;
      if (p.waiver) {
        const wfile = unique(usedW, `consent_${p.last}_${p.first}`.replace(/\s+/g, "_"), extOf(p.waiver.originalname));
        jobs.push(() => uploadFile(waivers, wfile, p.waiver.buffer));
        waiverStatus = "attached: " + wfile;
      } else if (bulkNames.some((nm) => nm.includes(norm(`consent${p.last}${p.first}`)) || (nm.includes(norm(p.last)) && nm.includes(norm(p.first))))) {
        waiverStatus = "matched in bulk upload";
      } else {
        waiverStatus = hasZip ? "zip uploaded, check contents" : "NOT FOUND";
        if (!hasZip) missing.push(`${p.first} ${p.last}`);
      }
      rows.push([pfile, p.first, p.last, p.kind, p.role, `${p.first} ${p.last}, ${p.role}`, waiverStatus]);
    }
    // Bulk waivers keep their original names (zips are stored as-is)
    for (const f of bulk) {
      const base = path.basename(fname(f.originalname), path.extname(f.originalname)) || "waiver";
      const name = unique(usedW, "bulk_" + base, extOf(f.originalname));
      jobs.push(() => uploadFile(waivers, name, f.buffer));
    }
    await inBatches(jobs);

    await uploadFile(unitFolder, "captions.csv", Buffer.from(rows.map((r) => r.map(csv).join(",")).join("\r\n")));
    const info = [
      `Unit: ${unit.type} ${unit.number}`, `Home: ${unit.city}, ${unit.state}`,
      `Outing: ${unit.desc}`, `Location: ${unit.loc}`, `Date(s): ${unit.date}`,
      `Contact: ${unit.contact}, ${unit.position} | ${unit.email} | ${unit.phone}`,
      `Participants: ${people.length}`,
      `Waivers missing (no file or name match): ${missing.length ? missing.join("; ") : "none"}`,
      `Submitted: ${new Date().toISOString()}`, `Leader confirmed waivers for all participants: yes`,
    ].join("\r\n");
    await uploadFile(unitFolder, "unit-info.txt", Buffer.from(info));

    // Per-unit upload link for the outing photos: copy a template File Request onto the new folder
    let uploadUrl = null;
    if (BOX_FILE_REQUEST_TEMPLATE_ID) {
      const fr = await box(`/file_requests/${BOX_FILE_REQUEST_TEMPLATE_ID}/copy`, {
        method: "POST",
        body: JSON.stringify({
          folder: { type: "folder", id: outing },
          title: `Outing photos – ${unit.type} ${unit.number}`,
          description: "Upload the photos your unit took on its outing. Full-resolution originals are best.",
        }),
      });
      if (fr.ok && fr.j.url) uploadUrl = fr.j.url.startsWith("http") ? fr.j.url : "https://app.box.com" + fr.j.url;
      else console.error("File request copy failed", fr.status, fr.j);
    }
    res.json({ ok: true, uploadUrl });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "Server error while saving. Please try again." });
  }
});

app.listen(PORT, () => console.log("Intake API on :" + PORT));
