# Nadia Media Library v2

A fast, public, mobile-friendly video bookmarking web app hosted on **GitHub Pages**, backed by your private **Google Sheet** through a thin **Google Apps Script JSON API**.

## Architecture Highlights
* **Clean GitHub Pages Frontend (`docs/`)**: Zero build step, no Google Apps Script iframe or warning banner, fast loads, LINE-friendly shareable URLs (`?q=...&tags=...`), and curated collection links (`?clips=...`).
* **Private Sheet + Admin-Only Drive Links**: The Google Sheet stays **private**. Public API responses strip `Drive Link` and exclude `Hidden = TRUE` rows server-side.
* **Admin Passphrase Login (100% Free, Zero Google Cloud Needed)**: Stores your chosen `ADMIN_PASSCODE` privately in Apps Script Properties, verifies it server-side with brute-force lockout, and issues a temporary 6-hour session token.
* **Instant Bookmarking + AI Enrichment**: Paste a YouTube / TikTok / Facebook link -> fetch metadata -> optionally auto-summarize & auto-tag via Gemini API -> save directly to `Library`, with an optional checkbox to also queue into `Form Responses 1` for your Python/`yt-dlp` archiver.
* **Non-Expiring Thumbnails**: Mirrors TikTok / Facebook thumbnails into a public-read Google Drive `Thumbnails` folder using `https://drive.google.com/thumbnail?id=<FILE_ID>&sz=w640`.
* **Public "Suggest a Link" Queue**: Writes visitor suggestions to a separate `Suggestions` tab (never directly to `Form Responses 1`).
* **Thai + English Smart Search & Thai-Safe PDF Export**: Tone-mark-tolerant Thai search, 1-typo fuzzy matching, and browser Print-to-PDF with loaded `Sarabun` Thai fonts.
* **Zero Deletion**: Soft-hide only (`Hidden` flag in Column `L`), `LockService` on every write, and row-identity (`Clip ID` + `Original Link`) verification before mutating rows.

---

## Quick Local Preview (No Setup Needed)

Open `docs/index.html` directly in Chrome/Edge. Because `GAS_API_URL` is blank by default, the app starts in **Preview Mode** with sample Thai/English clips so you can test search, tags, collections, and PDF export right away.

To verify the core unit tests in your browser, open `tests/test-runner.html` (or run `node tests/core.test.js` if Node.js is installed).

---

## Deployment Setup (2 Steps — 100% Free, No Google Cloud Needed)

> Your public-read `Thumbnails` Drive folder (`1XtsUwTsCuan1ayDCHE9_BXjeVXVa4-ch`) is already configured in `backend/Code.gs`.

### Step 1: Deploy the Apps Script JSON Backend
> **Tip:** To test safely without touching production data first, make a copy of your spreadsheet and put the copy's ID into the `SHEET_ID` Script Property below.

1. Open your **Nadia Media Library** Google Sheet (as `168happymaker@gmail.com`) -> **Extensions -> Apps Script** (or create a standalone Apps Script project).
2. Replace `Code.gs` with the contents of [`backend/Code.gs`](backend/Code.gs).
3. In Apps Script **Project Settings** (gear icon):
   * Check **Show "appsscript.json" manifest file in editor**, then replace it with [`backend/appsscript.json`](backend/appsscript.json).
   * Scroll to **Script Properties -> Add script property** and add:
     * `ADMIN_PASSCODE` = your secret Admin passphrase *(required for Admin login)*
     * `GEMINI_API_KEY` = your Gemini API key *(optional, for AI summaries & auto-tags)*
     * `SHEET_ID` = *(optional override; defaults to `1ES9liTFhW5n0wBXLeWgkJwYXi7om1ol-o7f07MqJzg0`)*
4. In the Apps Script editor toolbar, run these functions once and approve permissions:
   * `setupSchema` — ensures `Hidden` (col L), `Clip ID` (col M + backfills existing rows), and `Suggestions` tab.
   * `checkSetup` — verifies headers, Script Properties, and Drive folder access in the Execution Log.
   * `installThumbnailTrigger` *(optional)* — installs an hourly trigger to mirror raw TikTok/Facebook thumbnails written by your Python/`yt-dlp` script into Drive before they expire.
5. Click **Deploy -> New deployment -> Web app**:
   * Description: `Nadia Media Library API v2`
   * Execute as: **Me (`168happymaker@gmail.com`)**
   * Who has access: **Anyone**
6. Copy the deployed Web App URL (ending in `/exec`).
   *(Test it in your browser by opening `<WEB_APP_URL>?action=health` — you should see `{"ok":true,"version":"2.0.1","hasPasscode":true,...}`.)*

### Step 2: Configure & Publish to GitHub Pages
1. Edit [`docs/config.js`](docs/config.js) and paste your `/exec` URL:
   ```js
   window.NADIA_CONFIG = {
     GAS_API_URL: 'https://script.google.com/macros/s/YOUR_DEPLOYMENT_ID/exec',
     APP_TITLE: 'Nadia Media Library',
     APP_SUBTITLE: 'Curated YouTube, Facebook Reel & TikTok Bookmarks',
     PAGE_SIZE: 24
   };
   ```
2. Push `nadia-library-v2` to a GitHub repository.
3. In your GitHub repo: **Settings -> Pages -> Build and deployment**:
   * Source: **Deploy from a branch**
   * Branch: `main` (or `master`), Folder: **`/docs`** -> **Save**.
4. Open `https://<your-github-username>.github.io/<repo-name>/`:
   * Public visitors see the fast searchable library (no Drive links, no hidden rows).
   * Click **Admin** in the top-right and enter your `ADMIN_PASSCODE` to unlock Instant Bookmarking, Suggestions Inbox, Tag Manager, Edit/Hide controls, and Drive Backup links.

---

## Compatibility with Your Python / `yt-dlp` Archiver
* Columns **`A–K`** of `Library` and all columns of `Form Responses 1` are untouched.
* When your Python script appends a new archived clip to `Library`, the next Admin load or hourly `mirrorPendingThumbnails` trigger automatically assigns its `Clip ID` (Col `M`) and mirrors any expiring external thumbnail URL (Col `J`) into your Drive `Thumbnails` folder.
