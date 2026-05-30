const MIME_BY_EXT = new Map([
  ["avif", "image/avif"],
  ["bmp", "image/bmp"],
  ["css", "text/css"],
  ["gif", "image/gif"],
  ["htm", "text/html"],
  ["html", "text/html"],
  ["ico", "image/x-icon"],
  ["jpeg", "image/jpeg"],
  ["jpg", "image/jpeg"],
  ["js", "text/javascript"],
  ["m4a", "audio/mp4"],
  ["mp3", "audio/mpeg"],
  ["mp4", "video/mp4"],
  ["ogg", "audio/ogg"],
  ["otf", "font/otf"],
  ["png", "image/png"],
  ["svg", "image/svg+xml"],
  ["ttf", "font/ttf"],
  ["txt", "text/plain"],
  ["webm", "video/webm"],
  ["webp", "image/webp"],
  ["woff", "font/woff"],
  ["woff2", "font/woff2"]
]);

const CSS_URL_RE = /url\(\s*(['"]?)(?!data:|blob:|about:|#)([^'")]+)\1\s*\)/gi;
const IMPORT_RE = /@import\s+(?:url\(\s*)?(['"]?)(?!data:|blob:|about:)([^'")\s]+)\1\s*\)?/gi;

function sendProgress(title, detail, progress, warning = false) {
  try {
    const result = chrome.runtime.sendMessage({ type: "CAPTURE_PROGRESS", title, detail, progress, warning });
    if (result?.catch) result.catch(() => {});
  } catch {
    // The popup may have closed while a capture is still finishing.
  }
}

function safeFileName(value, extension) {
  const stem = (value || "saved-page")
    .replace(/[\\/:*?"<>|]+/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 90) || "saved-page";
  return `${stem}.${extension}`;
}

function extensionFromUrl(url) {
  try {
    const path = new URL(url).pathname;
    const match = path.match(/\.([a-z0-9]{1,8})$/i);
    return match?.[1]?.toLowerCase() || "";
  } catch {
    return "";
  }
}

function mimeFromResponse(url, response) {
  const fromHeader = response.headers.get("content-type")?.split(";")[0]?.trim();
  if (fromHeader) return fromHeader;
  return MIME_BY_EXT.get(extensionFromUrl(url)) || "application/octet-stream";
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";

  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }

  return btoa(binary);
}

function dataUrlFor(url, response, buffer) {
  return `data:${mimeFromResponse(url, response)};base64,${arrayBufferToBase64(buffer)}`;
}

async function downloadDataUrl(url, filename) {
  await new Promise((resolve, reject) => {
    chrome.downloads.download({
      url,
      filename,
      saveAs: true,
      conflictAction: "uniquify"
    }, (downloadId) => {
      const error = chrome.runtime.lastError;
      if (error) {
        reject(new Error(error.message));
        return;
      }
      resolve(downloadId);
    });
  });
}

async function saveMhtml(tabId, title) {
  sendProgress("Capturing MHTML", "Using the browser's native page archive API.", 32);

  const blob = await new Promise((resolve, reject) => {
    chrome.pageCapture.saveAsMHTML({ tabId }, (archive) => {
      const error = chrome.runtime.lastError;
      if (error) {
        reject(new Error(error.message));
        return;
      }
      resolve(archive);
    });
  });
  if (!blob || blob.size === 0) {
    throw new Error("Chrome did not return an MHTML archive for this tab.");
  }

  const buffer = await blob.arrayBuffer();
  const archiveUrl = `data:multipart/related;base64,${arrayBufferToBase64(buffer)}`;
  await downloadDataUrl(archiveUrl, safeFileName(title, "mhtml"));

  return "Downloaded a native MHTML archive. Open it in Chrome or Edge for the best offline result.";
}

async function collectPage(tabId, options) {
  try {
    return await chrome.tabs.sendMessage(tabId, { type: "COLLECT_PAGE", options });
  } catch {
    await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
    return chrome.tabs.sendMessage(tabId, { type: "COLLECT_PAGE", options });
  }
}

function absoluteUrl(value, base) {
  try {
    return new URL(value, base).href;
  } catch {
    return value;
  }
}

function replaceAllLiteral(text, from, to) {
  return text.split(from).join(to);
}

async function fetchResource(url) {
  const response = await fetch(url, {
    credentials: "include",
    cache: "force-cache",
    redirect: "follow"
  });

  if (!response.ok) {
    throw new Error(`${response.status} ${response.statusText}`);
  }

  const buffer = await response.arrayBuffer();
  return { response, buffer };
}

async function inlineCss(cssText, cssUrl, resourceMap, missing) {
  const base = cssUrl;
  const nestedUrls = new Set();

  let rewritten = cssText.replace(CSS_URL_RE, (_match, _quote, url) => {
    const absolute = absoluteUrl(url, base);
    nestedUrls.add(absolute);
    return `url("${absolute}")`;
  });

  rewritten = rewritten.replace(IMPORT_RE, (_match, _quote, url) => {
    const absolute = absoluteUrl(url, base);
    nestedUrls.add(absolute);
    return `@import url("${absolute}")`;
  });

  for (const nestedUrl of nestedUrls) {
    if (!resourceMap.has(nestedUrl)) {
      try {
        const fetched = await fetchResource(nestedUrl);
        resourceMap.set(nestedUrl, dataUrlFor(nestedUrl, fetched.response, fetched.buffer));
      } catch (error) {
        missing.push(`${nestedUrl}: ${error.message}`);
      }
    }
    if (resourceMap.has(nestedUrl)) {
      rewritten = replaceAllLiteral(rewritten, nestedUrl, resourceMap.get(nestedUrl));
    }
  }

  return rewritten;
}

function replaceStylesheetLinks(html, stylesheetMap) {
  for (const [url, cssText] of stylesheetMap) {
    const escaped = cssText.replace(/<\/style/gi, "<\\/style");
    const pattern = new RegExp(`<link\\b(?=[^>]*\\bhref=["']${escapeRegExp(url)}["'])(?=[^>]*(?:\\brel=["'][^"']*stylesheet[^"']*["']|\\bas=["']style["']))[^>]*>`, "gi");
    html = html.replace(pattern, `<style data-saved-from="${url.replace(/"/g, "&quot;")}">\n${escaped}\n</style>`);
  }
  return html;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function saveSingleHtml(tabId, options) {
  sendProgress("Reading page", "Collecting DOM, cache hits, images, CSS, fonts, scripts, and media references.", 18);
  const snapshot = await collectPage(tabId, options);
  if (snapshot.error) {
    throw new Error(snapshot.error);
  }

  const uniqueResources = [...new Set(snapshot.resources)]
    .filter((url) => /^https?:|^file:/.test(url))
    .slice(0, 900);

  const resourceMap = new Map();
  const stylesheetMap = new Map();
  const missing = [];
  let cacheHitCount = 0;

  for (const asset of snapshot.cachedAssets || []) {
    if (!asset?.url) continue;

    if ((asset.mime || "").includes("text/css") && typeof asset.text === "string") {
      stylesheetMap.set(asset.url, await inlineCss(asset.text, asset.url, resourceMap, missing));
      cacheHitCount += 1;
      continue;
    }

    if (asset.dataUrl) {
      resourceMap.set(asset.url, asset.dataUrl);
      cacheHitCount += 1;
    }
  }

  for (let index = 0; index < uniqueResources.length; index += 1) {
    const url = uniqueResources[index];
    if (resourceMap.has(url) || stylesheetMap.has(url)) continue;

    const currentProgress = 24 + Math.round((index / Math.max(uniqueResources.length, 1)) * 58);
    const cachePrefix = cacheHitCount ? `${cacheHitCount} cached, ` : "";
    sendProgress("Embedding resources", `${cachePrefix}${index + 1} of ${uniqueResources.length}: ${url.slice(0, 90)}`, currentProgress);

    try {
      const fetched = await fetchResource(url);
      const mime = mimeFromResponse(url, fetched.response);

      if (mime.includes("text/css") || extensionFromUrl(url) === "css") {
        const cssText = new TextDecoder().decode(fetched.buffer);
        stylesheetMap.set(url, await inlineCss(cssText, url, resourceMap, missing));
      } else {
        resourceMap.set(url, dataUrlFor(url, fetched.response, fetched.buffer));
      }
    } catch (error) {
      missing.push(`${url}: ${error.message}`);
    }
  }

  sendProgress("Writing file", "Replacing page URLs with embedded data.", 88);
  let html = replaceStylesheetLinks(snapshot.html, stylesheetMap);

  for (const [url, dataUrl] of resourceMap) {
    html = replaceAllLiteral(html, url, dataUrl);
  }

  const warning = missing.length
    ? ` ${missing.length} resource(s) could not be embedded, usually because of authentication, CORS, DRM, or server blocking.`
    : "";
  const cacheNote = cacheHitCount
    ? ` Used ${cacheHitCount} cached resource(s) before network fallback.`
    : "";

  const note = [
    "<!--",
    `Saved from: ${snapshot.url}`,
    `Saved at: ${new Date().toISOString()}`,
    cacheNote.trim(),
    warning.trim(),
    "-->"
  ].filter(Boolean).join("\n");

  const htmlUrl = `data:text/html;charset=utf-8;base64,${arrayBufferToBase64(new TextEncoder().encode(`${note}\n${html}`).buffer)}`;
  await downloadDataUrl(htmlUrl, safeFileName(snapshot.title, "html"));

  return `Downloaded a self-contained HTML snapshot.${cacheNote}${warning}`;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== "SAVE_PAGE") return false;

  (async () => {
    const tabId = message.tabId;
    const tab = await chrome.tabs.get(tabId);
    const title = tab.title || "saved-page";

    if (!/^https?:|^file:/.test(tab.url || "")) {
      throw new Error("This extension can save normal web pages only, not browser settings or extension pages.");
    }

    const result = message.mode === "mhtml"
      ? await saveMhtml(tabId, title)
      : await saveSingleHtml(tabId, message.options || {});

    sendResponse({ ok: true, message: result });
  })().catch((error) => {
    sendProgress("Capture failed", error.message, 0, true);
    sendResponse({ ok: false, error: error.message });
  });

  return true;
});
