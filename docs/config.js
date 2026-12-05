/**
 * Public frontend configuration for Nadia Media Library v2.
 *
 * SAFE TO COMMIT TO GITHUB: Contains NO secrets.
 * All private secrets (GEMINI_API_KEY, THUMBNAIL_FOLDER_ID, admin email checks)
 * live strictly inside Apps Script Properties on Google's servers.
 */
window.NADIA_CONFIG = {
  // Paste your deployed Google Apps Script Web App URL (ending in /exec)
  GAS_API_URL: 'https://script.google.com/macros/s/AKfycbzKRfdvo0Quz8zcqMukCUSTniX-eFJN3H4bZV2BEC9MSWMX7VCrLyi0ggvMYonT3UiJFg/exec',

  // App branding
  APP_TITLE: 'Nadia Media Library',
  APP_SUBTITLE: 'Curated YouTube, Facebook Reel & TikTok Bookmarks',
  PAGE_SIZE: 24
};
