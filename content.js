(() => {
  const RESOURCE_ATTRS = [
    ["img", "src"],
    ["img", "srcset"],
    ["source", "src"],
    ["source", "srcset"],
    ["script", "src"],
    ["link", "href"],
    ["iframe", "src"],
    ["embed", "src"],
    ["object", "data"],
    ["video", "src"],
    ["video", "poster"],
    ["audio", "src"],
    ["track", "src"],
    ["input", "src"]
  ];

  const CSS_URL_RE = /url\(\s*(['"]?)(?!data:|blob:|about:|#)([^'")]+)\1\s*\)/gi;
  const IMPORT_RE = /@import\s+(?:url\(\s*)?(['"]?)(?!data:|blob:|about:)([^'")\s]+)\1\s*\)?/gi;
  const MAX_CACHED_ASSET_BYTES = 8 * 1024 * 1024;
  const MAX_TOTAL_CACHED_BYTES = 60 * 1024 * 1024;

  function absoluteUrl(value, base = document.baseURI) {
    if (!value || value.startsWith("data:") || value.startsWith("blob:") || value.startsWith("about:")) {
      return value;
    }

    try {
      return new URL(value, base).href;
    } catch {
      return value;
    }
  }

  function rewriteSrcset(value) {
    return value
      .split(",")
      .map((part) => {
        const trimmed = part.trim();
        if (!trimmed) return trimmed;
        const pieces = trimmed.split(/\s+/);
        pieces[0] = absoluteUrl(pieces[0]);
        return pieces.join(" ");
      })
      .join(", ");
  }

  function rewriteCssUrls(cssText, base = document.baseURI, resources = new Set()) {
    let rewritten = cssText.replace(CSS_URL_RE, (_match, _quote, url) => {
      const absolute = absoluteUrl(url, base);
      resources.add(absolute);
      return `url("${absolute}")`;
    });

    rewritten = rewritten.replace(IMPORT_RE, (_match, _quote, url) => {
      const absolute = absoluteUrl(url, base);
      resources.add(absolute);
      return `@import url("${absolute}")`;
    });

    return rewritten;
  }

  function safeFileName(value) {
    return (value || "saved-page")
      .replace(/[\\/:*?"<>|]+/g, "-")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 90) || "saved-page";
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

  function mimeFromResponse(url, response) {
    const fromHeader = response.headers.get("content-type")?.split(";")[0]?.trim();
    if (fromHeader) return fromHeader;

    try {
      const ext = new URL(url).pathname.match(/\.([a-z0-9]{1,8})$/i)?.[1]?.toLowerCase();
      if (ext === "css") return "text/css";
      if (ext === "js") return "text/javascript";
      if (ext === "png") return "image/png";
      if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
      if (ext === "svg") return "image/svg+xml";
      if (ext === "webp") return "image/webp";
      if (ext === "woff2") return "font/woff2";
      if (ext === "woff") return "font/woff";
    } catch {
      // Keep the generic fallback below.
    }

    return "application/octet-stream";
  }

  async function responseToCachedAsset(url, response, source, budget) {
    const clone = response.clone();
    const blob = await clone.blob();

    if (!blob.size || blob.size > MAX_CACHED_ASSET_BYTES || budget.total + blob.size > MAX_TOTAL_CACHED_BYTES) {
      return null;
    }

    const mime = mimeFromResponse(url, response);
    const buffer = await blob.arrayBuffer();
    budget.total += blob.size;

    if (mime.includes("text/css")) {
      return {
        url,
        mime,
        source,
        text: new TextDecoder().decode(buffer)
      };
    }

    return {
      url,
      mime,
      source,
      dataUrl: `data:${mime};base64,${arrayBufferToBase64(buffer)}`
    };
  }

  function isSameOriginHttpUrl(url) {
    try {
      const parsed = new URL(url);
      return parsed.origin === location.origin && /^https?:$/.test(parsed.protocol);
    } catch {
      return false;
    }
  }

  async function collectCachedAssets(resourceUrls) {
    const budget = { total: 0 };
    const cachedAssets = [];
    const seen = new Set();
    const sameOriginResources = resourceUrls.filter(isSameOriginHttpUrl);

    for (const url of sameOriginResources) {
      try {
        const response = await fetch(url, {
          cache: "only-if-cached",
          credentials: "include",
          mode: "same-origin"
        });

        if (!response.ok) continue;

        const asset = await responseToCachedAsset(url, response, "http-cache", budget);
        if (asset) {
          cachedAssets.push(asset);
          seen.add(url);
        }
      } catch {
        // Cache misses and unsupported pages are expected.
      }
    }

    if (!("caches" in window)) {
      return cachedAssets;
    }

    try {
      const cacheNames = await caches.keys();
      for (const cacheName of cacheNames) {
        const cache = await caches.open(cacheName);

        for (const url of sameOriginResources) {
          if (seen.has(url)) continue;

          const response = await cache.match(url, { ignoreSearch: false });
          if (!response || !response.ok) continue;

          const asset = await responseToCachedAsset(url, response, `cache-storage:${cacheName}`, budget);
          if (asset) {
            cachedAssets.push(asset);
            seen.add(url);
          }
        }
      }
    } catch {
      // Some origins disable or restrict Cache Storage access.
    }

    return cachedAssets;
  }

  function preserveDynamicState(clone) {
    const sourceFields = document.querySelectorAll("input, textarea, select");
    const clonedFields = clone.querySelectorAll("input, textarea, select");

    sourceFields.forEach((field, index) => {
      const target = clonedFields[index];
      if (!target) return;

      if (field instanceof HTMLTextAreaElement) {
        target.textContent = field.value;
        return;
      }

      if (field instanceof HTMLSelectElement) {
        [...field.options].forEach((option, optionIndex) => {
          const clonedOption = target.options[optionIndex];
          if (!clonedOption) return;
          clonedOption.toggleAttribute("selected", option.selected);
        });
        return;
      }

      if (field instanceof HTMLInputElement) {
        if (field.type === "checkbox" || field.type === "radio") {
          target.toggleAttribute("checked", field.checked);
        } else {
          target.setAttribute("value", field.value);
        }
      }
    });
  }

  async function collectSnapshot(options = {}) {
    const resources = new Set();
    const clone = document.documentElement.cloneNode(true);

    clone.querySelectorAll("base").forEach((base) => base.remove());
    clone.querySelectorAll("meta[http-equiv]").forEach((meta) => {
      if (meta.getAttribute("http-equiv")?.toLowerCase() === "content-security-policy") {
        meta.remove();
      }
    });
    clone.querySelectorAll("[srcdoc]").forEach((node) => node.removeAttribute("srcdoc"));
    clone.querySelectorAll("[integrity], [nonce], [crossorigin]").forEach((node) => {
      node.removeAttribute("integrity");
      node.removeAttribute("nonce");
      node.removeAttribute("crossorigin");
    });

    if (!options.includeScripts) {
      clone.querySelectorAll("script").forEach((script) => script.remove());
    }

    if (!options.includeMedia) {
      clone.querySelectorAll("audio, video, track").forEach((node) => node.remove());
    }

    if (options.preserveForms) {
      preserveDynamicState(clone);
    }

    const liveNodes = [document.documentElement, ...document.documentElement.querySelectorAll("*")];
    const clonedNodes = [clone, ...clone.querySelectorAll("*")];

    liveNodes.forEach((node, index) => {
      const target = clonedNodes[index];
      if (!target) return;

      if (node instanceof HTMLImageElement && node.currentSrc) {
        target.setAttribute("src", absoluteUrl(node.currentSrc));
      }

      if (node instanceof HTMLSourceElement && node.src) {
        target.setAttribute("src", absoluteUrl(node.src));
      }

      if (node instanceof HTMLLinkElement && node.href) {
        target.setAttribute("href", absoluteUrl(node.href));
      }

      if (node instanceof HTMLScriptElement && node.src) {
        target.setAttribute("src", absoluteUrl(node.src));
      }

      if (node.hasAttribute("style")) {
        target.setAttribute("style", rewriteCssUrls(node.getAttribute("style"), document.baseURI, resources));
      }
    });

    RESOURCE_ATTRS.forEach(([selector, attr]) => {
      clone.querySelectorAll(`${selector}[${attr}]`).forEach((node) => {
        const value = node.getAttribute(attr);
        if (!value) return;

        if (attr === "srcset") {
          const rewritten = rewriteSrcset(value);
          node.setAttribute(attr, rewritten);
          rewritten.split(",").forEach((part) => resources.add(part.trim().split(/\s+/)[0]));
          return;
        }

        const absolute = absoluteUrl(value);
        node.setAttribute(attr, absolute);
        resources.add(absolute);
      });
    });

    clone.querySelectorAll("style").forEach((style) => {
      style.textContent = rewriteCssUrls(style.textContent, document.baseURI, resources);
    });

    clone.querySelectorAll("a[href]").forEach((link) => {
      link.setAttribute("href", absoluteUrl(link.getAttribute("href")));
    });

    const title = safeFileName(document.title || location.hostname || "saved-page");
    const html = `<!doctype html>\n${clone.outerHTML}`;

    const resourceList = [...resources].filter(Boolean);

    return {
      title,
      url: location.href,
      baseUrl: document.baseURI,
      html,
      resources: resourceList,
      cachedAssets: await collectCachedAssets(resourceList)
    };
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type !== "COLLECT_PAGE") return;
    collectSnapshot(message.options)
      .then(sendResponse)
      .catch((error) => sendResponse({ error: error.message }));
    return true;
  });
})();
