# Outing Intake – Webmaster Notes (draft, pending legal, photo and web team review)

Files:

1. `form.html` – self-contained landing page and form (HTML/CSS/JS, no libraries). Paste into a scoutlife.org page (e.g., WordPress Custom HTML block). Edit the CONFIG block at the top of the script.
2. `server.js` – small Node 18+ service that verifies the captcha, receives the form, and writes to Box. Host anywhere (Render, Fly, Heroku, a small VPS, or adapt to a serverless function).
3. `Publicity_Waiver_and_Release_fillable.pdf` – the waiver, one page, Roboto 10/12 with the Scout Life logo, with 8 fillable fields (participant and guardian: signature, printed name, address, date; date accepts MM/DD/YYYY). Typed entries use Helvetica 10 pt. Host it on scoutlife.org and set `WAIVER_URL` in `form.html`.

## Setup

### Form page (`form.html`)
- `API_URL`: where `server.js` runs (`https://…/api/submit`).
- `WAIVER_URL`: public URL of the fillable waiver PDF.
- Turnstile site key: replace `YOUR_TURNSTILE_SITE_KEY` in the `data-sitekey` attribute.

### Captcha (Cloudflare Turnstile, free)
Create a Turnstile widget in the Cloudflare dashboard for scoutlife.org. Put the **site key** in `form.html` and the **secret key** in the server's `TURNSTILE_SECRET`. The server rejects submissions without a valid token. (reCAPTCHA or hCaptcha can be swapped in by changing the widget and `captchaOk()`.)

### Box (one time)
1. Box Developer Console → Create Platform App → **Custom App** → Authentication: **Client Credentials Grant (CCG)**. Enable scope "Read and write all files and folders". Have a Box admin authorize the app.
2. Create the root folder (e.g., "Scout Life Outings"). Invite the app's **service account** email (shown in the app's General Settings) as **Co-owner/Editor** on that folder. Add staff who need access.
3. Create a **File Request** (Box web app → folder → ⋯ → "Create file request") and note its ID. This is the template copied for every unit. Without it the form still works but no photo-upload link is returned.
4. Environment variables:

```
BOX_CLIENT_ID=...
BOX_CLIENT_SECRET=...
BOX_ENTERPRISE_ID=...
BOX_ROOT_FOLDER_ID=...
BOX_FILE_REQUEST_TEMPLATE_ID=...   # optional but recommended
TURNSTILE_SECRET=...
ALLOWED_ORIGIN=https://scoutlife.org
```

5. `npm i express multer cors` then `node server.js`. Serve over HTTPS.

## Result in Box

```
Scout Life Outings/
  Troop 123 - Springfield IL - 2026-12-17/
    Portraits/          Smith_Jane - Star.jpg ...
    Waivers/            consent_Smith_Jane.pdf (per-person uploads), bulk_<original name> (bulk uploads)
    Outing Photos/      (unit uploads here via their file-request link)
    captions.csv        File, First, Last, Type, Rank/Position, Caption, Waiver status
    unit-info.txt       unit, outing, contact (with position), missing-waiver list
```

## Waiver handling

- Per-person uploads are renamed `consent_Last_First.<ext>` automatically, so leaders' file names don't matter there.
- Bulk uploads keep their original names (prefixed `bulk_`). The server tries to match each participant to a bulk file whose name contains both their first and last name, and records the result in `captions.csv` and `unit-info.txt`.
- Zip files are stored as-is and not unpacked. If a zip is present, unmatched participants are flagged "zip uploaded, check contents" rather than missing. Unpacking zips server-side is a possible later addition.
- Signatures: the PDF signature fields are plain text fields so a typed name works in any viewer. Drawn signatures work with Adobe Acrobat Fill & Sign or Mac Preview, or the form can be printed, signed and scanned.

## Notes and open items

- Portraits are shrunk to 1600px in the browser. Waivers are uploaded as-is (25 MB limit per file in `server.js`). Check your host's request-size limit for units uploading many waivers at once.
- Outing photos go straight to Box via the file-request link, so originals are not size-limited by this server.
- A honeypot field is included along with the captcha. Consider adding rate limiting.
- Review the leader confirmation wording and the typed-signature approach with legal. Youth names, photos and signed waivers are sensitive; confirm Box folder permissions and retention.
- Verify the Box file-request copy endpoint against current Box documentation during setup.
