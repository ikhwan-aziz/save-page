# Complete Page Saver

A Chrome/Edge Manifest V3 extension for saving a page for offline use.

## Load the extension

1. Open `chrome://extensions` or `edge://extensions`.
2. Enable **Developer mode**.
3. Choose **Load unpacked**.
4. Select this folder: `save-page`.

## Capture modes

- **MHTML archive** uses the browser's native `pageCapture.saveAsMHTML` API. This is the recommended mode because it preserves the page close to how Chrome sees it.
- **Embedded HTML** collects the current DOM and embeds discovered images, stylesheets, fonts, scripts, and media into one HTML file where possible. It tries same-origin browser cache and service-worker Cache Storage first, then falls back to normal fetches.

## Limits

Offline saving is not magic for every site. Pages can still depend on server APIs, logged-in requests, DRM media, cross-origin frames, streaming responses, or code that intentionally refuses offline execution. Browser extensions also cannot directly copy Chrome's full internal HTTP cache. For best results, open the page online, wait until all lazy content has loaded, scroll through important sections, then save.

The cache-first path is intentionally conservative:

- Same-origin HTTP cache is checked with `cache: "only-if-cached"` where the browser allows it.
- Service-worker `CacheStorage` is checked for matching same-origin resources.
- Cross-origin resources still use the normal extension fetch fallback.
- Large cached assets are skipped to avoid making the extension unstable.
