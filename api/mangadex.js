/**
 * AMBANIMESQD Multi-Source Serverless Relay & Anti-Hotlink Image Proxy (/api/mangadex.js)
 * Kompatibel dengan Vercel Serverless Functions & Cloudflare Pages Functions.
 *
 * 1. Mode JSON Relay:
 *    - source=mangadex (default): https://api.mangadex.org
 *    - source=comick: https://api.comick.io / https://api.comick.fun (lang=id)
 *    - source=idmirror: Parser ringan mirror scanlation Indonesia (Kiryuu / Komikcast, timeout 6000ms)
 *
 * 2. Mode Binary Image Proxy (/api/mangadex?img=...):
 *    - Whitelist: *.mangadex.network, uploads.mangadex.org, *.comick.pictures,
 *      *.kiryuu.*, *.komikcast.*, *.wp.com, *.googleusercontent.com, *.b-cdn.net
 *    - Smart Referer Spoofing agar bebas HTTP 403 Hotlink Protection
 *    - Cache-Control: public, max-age=86400
 */

const MANGADEX_API_BASE = "https://api.mangadex.org";
const COMICK_BASES = ["https://api.comick.io", "https://api.comick.fun"];
const ID_MIRROR_BASES = [
  { name: "Kiryuu", base: "https://kiryuu.id" },
  { name: "Komikcast", base: "https://komikcast.bz" },
  { name: "Komikcast Alt", base: "https://komikcast.li" }
];

const READER_USER_AGENT = "AMBANIMESQD-Reader/2.0";
const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

const MAX_RETRIES = 3;
const REQUEST_TIMEOUT_MS = 11000;
const MIRROR_TIMEOUT_MS = 6000;
const IMAGE_TIMEOUT_MS = 14000;

const ALLOWED_MD_PREFIXES = [
  "/manga",
  "/at-home/server",
  "/chapter",
  "/cover",
  "/author",
  "/scanlation_group"
];

const ALLOWED_COMICK_PREFIXES = ["/v1.0/search", "/comic/", "/chapter/"];

function getCorsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Accept",
    "X-Content-Type-Options": "nosniff"
  };
}

function isAllowedPrefix(path, prefixes) {
  if (!path || typeof path !== "string" || !path.startsWith("/")) return false;
  if (path.includes("..") || path.includes("://")) return false;
  return prefixes.some(
    (prefix) => path === prefix || path.startsWith(prefix) || path.startsWith(`${prefix}?`)
  );
}

function isAtHomePath(path) {
  return typeof path === "string" && path.startsWith("/at-home/server");
}

function isAllowedMirrorHost(hostname) {
  const h = String(hostname || "").toLowerCase();
  return (
    /(^|\.)kiryuu\.[a-z.]+$/i.test(h) ||
    /(^|\.)komikcast\.[a-z.]+$/i.test(h)
  );
}

function validateAllowedImageUrl(rawImgUrl) {
  if (!rawImgUrl || typeof rawImgUrl !== "string") return null;
  try {
    const parsed = new URL(rawImgUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    const host = parsed.hostname.toLowerCase();
    const allowed =
      host === "uploads.mangadex.org" ||
      host.endsWith(".mangadex.network") ||
      host === "meo.comick.pictures" ||
      host.endsWith(".comick.pictures") ||
      host.endsWith(".wp.com") ||
      host.endsWith(".googleusercontent.com") ||
      host.endsWith(".b-cdn.net") ||
      isAllowedMirrorHost(host);
    if (!allowed) return null;
    return parsed;
  } catch {
    return null;
  }
}

function getSmartImageHeaders(parsedUrl) {
  const host = parsedUrl.hostname.toLowerCase();
  if (host === "uploads.mangadex.org" || host.endsWith(".mangadex.network")) {
    return {
      "User-Agent": READER_USER_AGENT,
      "Accept": "image/avif,image/webp,image/apng,image/*,*/*;q=0.8"
    };
  }
  if (host === "meo.comick.pictures" || host.endsWith(".comick.pictures")) {
    return {
      "User-Agent": BROWSER_USER_AGENT,
      "Referer": "https://comick.io/",
      "Accept": "image/avif,image/webp,image/apng,image/*,*/*;q=0.8"
    };
  }
  return {
    "User-Agent": BROWSER_USER_AGENT,
    "Referer": `${parsedUrl.protocol}//${parsedUrl.hostname}/`,
    "Accept": "image/avif,image/webp,image/apng,image/*,*/*;q=0.8"
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchJsonWithRetry(targetUrl, customHeaders = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  let lastError = null;

  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(targetUrl, {
        method: "GET",
        headers: {
          "User-Agent": READER_USER_AGENT,
          "Accept": "application/json",
          ...customHeaders
        },
        signal: controller.signal
      });

      clearTimeout(timer);

      if (response.status === 429 || response.status >= 500) {
        const retryAfterRaw = response.headers.get("retry-after");
        const retryAfterSec = retryAfterRaw ? parseFloat(retryAfterRaw) : NaN;
        const backoffMs = Number.isFinite(retryAfterSec)
          ? Math.min(Math.max(retryAfterSec * 1000, 400), 4000)
          : 500 * Math.pow(2, attempt);

        if (attempt < MAX_RETRIES - 1) {
          await sleep(backoffMs);
          continue;
        }
      }

      const bodyText = await response.text();
      return {
        status: response.status,
        contentType: response.headers.get("content-type") || "application/json; charset=utf-8",
        bodyText
      };
    } catch (err) {
      clearTimeout(timer);
      lastError = err;
      if (attempt < MAX_RETRIES - 1) {
        await sleep(450 * Math.pow(2, attempt));
      }
    }
  }

  throw lastError || new Error("Gagal menghubungi server upstream setelah beberapa percobaan.");
}

async function fetchTextWithTimeout(targetUrl, headers = {}, timeoutMs = MIRROR_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(targetUrl, {
      method: "GET",
      headers: {
        "User-Agent": BROWSER_USER_AGENT,
        "Accept": "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
        "Accept-Language": "id-ID,id;q=0.9,en;q=0.8",
        ...headers
      },
      signal: controller.signal
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchImageWithRetry(parsedImgUrl) {
  let lastError = null;
  const headers = getSmartImageHeaders(parsedImgUrl);

  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), IMAGE_TIMEOUT_MS);

    try {
      const response = await fetch(parsedImgUrl.toString(), {
        method: "GET",
        headers,
        signal: controller.signal
      });

      clearTimeout(timer);

      if ((response.status === 429 || response.status >= 500) && attempt < 1) {
        await sleep(500);
        continue;
      }

      if (!response.ok) {
        return {
          ok: false,
          status: response.status,
          contentType: "application/json; charset=utf-8",
          arrayBuffer: null
        };
      }

      const arrayBuffer = await response.arrayBuffer();
      const contentType = response.headers.get("content-type") || "image/jpeg";
      return {
        ok: true,
        status: response.status,
        contentType,
        arrayBuffer
      };
    } catch (err) {
      clearTimeout(timer);
      lastError = err;
      if (attempt < 1) {
        await sleep(450);
      }
    }
  }

  throw lastError || new Error("Gagal mengunduh gambar dari CDN.");
}

/* -------------------- PARSER RINGAN MIRROR INDONESIA (KIRYUU / KOMIKCAST) -------------------- */
function decodeHtmlEntities(str) {
  return String(str || "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/<[^>]+>/g, "")
    .trim();
}

function parseMirrorSearchHtml(html, baseOrigin) {
  const results = [];
  const seen = new Set();
  const blockRegex = /<div[^>]*class="[^"]*(?:bsx|list-update_item)[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<\/div>/gi;
  let match;

  while ((match = blockRegex.exec(html)) !== null && results.length < 10) {
    const chunk = match[1];
    const hrefMatch = chunk.match(/<a[^>]+href="([^"]+)"/i);
    if (!hrefMatch) continue;
    const rawHref = hrefMatch[1];
    const fullUrl = rawHref.startsWith("http") ? rawHref : `${baseOrigin}${rawHref.startsWith("/") ? "" : "/"}${rawHref}`;
    if (seen.has(fullUrl)) continue;
    seen.add(fullUrl);

    const titleMatch =
      chunk.match(/title="([^"]+)"/i) ||
      chunk.match(/<div[^>]*class="[^"]*tt[^"]*"[^>]*>([\s\S]*?)<\/div>/i) ||
      chunk.match(/<h3[^>]*>([\s\S]*?)<\/h3>/i);
    const imgMatch = chunk.match(/<img[^>]+(?:data-src|src)="([^"]+)"/i);

    const title = decodeHtmlEntities(titleMatch ? titleMatch[1] : "");
    if (!title) continue;

    results.push({
      title,
      url: fullUrl,
      cover: imgMatch ? imgMatch[1] : ""
    });
  }

  // Fallback regex generik untuk link seri /manga/ atau /komik/
  if (results.length === 0) {
    const linkRegex = /<a[^>]+href="(https?:\/\/[^"]+\/(?:manga|komik)\/[^"]+)"[^>]*title="([^"]+)"/gi;
    while ((match = linkRegex.exec(html)) !== null && results.length < 10) {
      const url = match[1];
      if (seen.has(url)) continue;
      seen.add(url);
      results.push({ title: decodeHtmlEntities(match[2]), url, cover: "" });
    }
  }

  return results;
}

function parseMirrorChaptersHtml(html, baseOrigin) {
  const chapters = [];
  const seen = new Set();

  // Pattern 1: Theme MangaReader / Kiryuu (<li data-num="...">)
  const liRegex = /<li[^>]*data-num="([^"]*)"[^>]*>([\s\S]*?)<\/li>/gi;
  let m;
  while ((m = liRegex.exec(html)) !== null) {
    const chNumRaw = m[1];
    const block = m[2];
    const hrefM = block.match(/<a[^>]+href="([^"]+)"/i);
    if (!hrefM) continue;
    const url = hrefM[1].startsWith("http") ? hrefM[1] : `${baseOrigin}${hrefM[1]}`;
    if (seen.has(url)) continue;
    seen.add(url);

    const numMatch = chNumRaw.match(/(\d+(?:\.\d+)?)/);
    const chapter = numMatch ? numMatch[1] : "0";
    const dateM = block.match(/<span[^>]*class="[^"]*chapterdate[^"]*"[^>]*>([\s\S]*?)<\/span>/i);

    chapters.push({
      id: `mirror_${Buffer.from(url).toString("base64url").slice(0, 32)}`,
      chapter,
      title: "",
      url,
      publishAt: dateM ? decodeHtmlEntities(dateM[1]) : ""
    });
  }

  // Pattern 2: Komikcast / Link chapter generik
  if (chapters.length === 0) {
    const chLinkRegex = /<a[^>]+href="([^"]+chapter[^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;
    while ((m = chLinkRegex.exec(html)) !== null && chapters.length < 1500) {
      const url = m[1].startsWith("http") ? m[1] : `${baseOrigin}${m[1]}`;
      if (seen.has(url)) continue;
      const text = decodeHtmlEntities(m[2]);
      const numM = text.match(/(?:ch(?:apter)?\.?\s*)(\d+(?:\.\d+)?)/i) || url.match(/chapter-(\d+(?:-\d+)?)/i);
      if (!numM) continue;
      seen.add(url);
      const chNum = numM[1].replace("-", ".");
      chapters.push({
        id: `mirror_${Buffer.from(url).toString("base64url").slice(0, 32)}`,
        chapter: chNum,
        title: "",
        url,
        publishAt: ""
      });
    }
  }

  return chapters;
}

function parseMirrorPagesHtml(html) {
  const pages = [];
  const seen = new Set();

  // Pattern 1: ts_reader.run({ ... "images": [...] })
  const tsMatch = html.match(/ts_reader\.run\(\s*(\{[\s\S]*?\})\s*\)\s*;?/i);
  if (tsMatch) {
    try {
      const parsed = JSON.parse(tsMatch[1]);
      const sources = Array.isArray(parsed.sources) ? parsed.sources : [];
      const firstImgs = sources[0] && Array.isArray(sources[0].images) ? sources[0].images : [];
      for (const imgUrl of firstImgs) {
        if (typeof imgUrl === "string" && /^https?:\/\//i.test(imgUrl) && !seen.has(imgUrl)) {
          seen.add(imgUrl);
          pages.push(imgUrl);
        }
      }
      if (pages.length > 0) return pages;
    } catch {
      // Lanjut ke parser DOM regex
    }
  }

  // Pattern 2: <div id="readerarea"> ... <img src="...">
  const areaMatch = html.match(/<div[^>]*(?:id="readerarea"|class="[^"]*main-reading-area[^"]*")[^>]*>([\s\S]*?)<\/div>/i);
  const targetHtml = areaMatch ? areaMatch[1] : html;
  const imgRegex = /<img[^>]+(?:data-src|data-lazy-src|src)="([^"]+)"/gi;
  let m;
  while ((m = imgRegex.exec(targetHtml)) !== null) {
    const src = m[1].trim();
    if (
      /^https?:\/\//i.test(src) &&
      !/logo|banner|discord|icon|avatar|loading|ads/i.test(src) &&
      !seen.has(src)
    ) {
      seen.add(src);
      pages.push(src);
    }
  }

  return pages;
}

async function handleIdMirrorRequest(parsedUrl) {
  const action = parsedUrl.searchParams.get("action") || "search";

  if (action === "search") {
    const q = (parsedUrl.searchParams.get("q") || "").trim();
    if (!q) {
      return { status: 200, data: { result: "ok", source: "idmirror", data: [] } };
    }

    for (const mirror of ID_MIRROR_BASES) {
      try {
        const searchUrl = `${mirror.base}/?s=${encodeURIComponent(q)}`;
        const html = await fetchTextWithTimeout(searchUrl, { Referer: `${mirror.base}/` }, MIRROR_TIMEOUT_MS);
        const items = parseMirrorSearchHtml(html, mirror.base);
        if (items.length > 0) {
          return {
            status: 200,
            data: { result: "ok", source: "idmirror", mirrorName: mirror.name, data: items }
          };
        }
      } catch {
        // Coba mirror berikutnya tanpa membuat frontend hang
      }
    }
    return { status: 200, data: { result: "ok", source: "idmirror", data: [] } };
  }

  if (action === "chapters" || action === "pages") {
    const targetRaw = parsedUrl.searchParams.get("url") || "";
    let targetParsed;
    try {
      targetParsed = new URL(targetRaw);
    } catch {
      return { status: 400, data: { result: "error", message: "URL mirror tidak valid." } };
    }

    if (!isAllowedMirrorHost(targetParsed.hostname)) {
      return { status: 403, data: { result: "error", message: "Host mirror tidak diizinkan." } };
    }

    try {
      const origin = `${targetParsed.protocol}//${targetParsed.hostname}`;
      const html = await fetchTextWithTimeout(targetParsed.toString(), { Referer: `${origin}/` }, MIRROR_TIMEOUT_MS);
      if (action === "chapters") {
        const chapters = parseMirrorChaptersHtml(html, origin);
        return { status: 200, data: { result: "ok", source: "idmirror", data: chapters } };
      }
      const pages = parseMirrorPagesHtml(html);
      return { status: 200, data: { result: "ok", source: "idmirror", pages } };
    } catch (err) {
      return {
        status: 200,
        data: {
          result: "ok",
          source: "idmirror",
          data: [],
          pages: [],
          warning: err && err.message ? err.message : "Mirror timeout"
        }
      };
    }
  }

  return { status: 400, data: { result: "error", message: "Action idmirror tidak dikenali." } };
}

async function handleComickRequest(parsedUrl) {
  const rawPath = parsedUrl.searchParams.get("path") || parsedUrl.searchParams.get("endpoint") || "";
  if (!isAllowedPrefix(rawPath, ALLOWED_COMICK_PREFIXES)) {
    return { status: 400, bodyText: JSON.stringify({ result: "error", message: "Path Comick tidak valid." }), contentType: "application/json; charset=utf-8" };
  }

  let lastErr = null;
  for (const base of COMICK_BASES) {
    try {
      const target = new URL(`${base}${rawPath}`);
      for (const [key, value] of parsedUrl.searchParams.entries()) {
        if (key === "path" || key === "endpoint" || key === "source") continue;
        target.searchParams.append(key, value);
      }

      const res = await fetchJsonWithRetry(
        target.toString(),
        {
          "User-Agent": BROWSER_USER_AGENT,
          "Referer": "https://comick.io/"
        },
        8000
      );
      if (res.status >= 200 && res.status < 500) {
        return res;
      }
    } catch (err) {
      lastErr = err;
    }
  }

  return {
    status: 502,
    contentType: "application/json; charset=utf-8",
    bodyText: JSON.stringify({ result: "error", message: (lastErr && lastErr.message) || "Comick API tidak merespons." })
  };
}

function getJsonCacheControl(source, rawPath, status) {
  if (source === "mangadex" && isAtHomePath(rawPath)) {
    return "no-store, no-cache, must-revalidate";
  }
  if (status >= 200 && status < 300) {
    return "s-maxage=300, stale-while-revalidate=600";
  }
  return "no-store";
}

async function routeRequest(requestUrlString) {
  const parsed = new URL(requestUrlString, "http://localhost");
  const rawImg = parsed.searchParams.get("img");
  if (rawImg !== null) {
    const validImgUrl = validateAllowedImageUrl(rawImg);
    if (!validImgUrl) {
      return {
        type: "json",
        status: 400,
        cacheControl: "no-store",
        bodyText: JSON.stringify({ result: "error", message: "URL gambar tidak diizinkan oleh whitelist." })
      };
    }

    const imgRes = await fetchImageWithRetry(validImgUrl);
    if (!imgRes.ok || !imgRes.arrayBuffer) {
      return {
        type: "json",
        status: imgRes.status || 502,
        cacheControl: "no-store",
        bodyText: JSON.stringify({ result: "error", message: `Upstream image HTTP ${imgRes.status}` })
      };
    }

    return {
      type: "binary",
      status: 200,
      contentType: imgRes.contentType,
      cacheControl: "public, max-age=86400",
      arrayBuffer: imgRes.arrayBuffer
    };
  }

  const source = (parsed.searchParams.get("source") || "mangadex").toLowerCase();

  if (source === "idmirror") {
    const mirrorRes = await handleIdMirrorRequest(parsed);
    return {
      type: "json",
      status: mirrorRes.status,
      contentType: "application/json; charset=utf-8",
      cacheControl: mirrorRes.status === 200 ? "s-maxage=300, stale-while-revalidate=600" : "no-store",
      bodyText: JSON.stringify(mirrorRes.data)
    };
  }

  if (source === "comick") {
    const comickRes = await handleComickRequest(parsed);
    return {
      type: "json",
      status: comickRes.status,
      contentType: comickRes.contentType || "application/json; charset=utf-8",
      cacheControl: getJsonCacheControl("comick", "", comickRes.status),
      bodyText: comickRes.bodyText
    };
  }

  // Default: MangaDex
  const rawPath = parsed.searchParams.get("path") || parsed.searchParams.get("endpoint") || "";
  if (!isAllowedPrefix(rawPath, ALLOWED_MD_PREFIXES)) {
    return {
      type: "json",
      status: 400,
      cacheControl: "no-store",
      bodyText: JSON.stringify({ result: "error", message: "Parameter 'path' MangaDex tidak valid atau tidak diizinkan." })
    };
  }

  const target = new URL(`${MANGADEX_API_BASE}${rawPath}`);
  for (const [key, value] of parsed.searchParams.entries()) {
    if (key === "path" || key === "endpoint" || key === "img" || key === "source") continue;
    target.searchParams.append(key, value);
  }

  const mdRes = await fetchJsonWithRetry(target.toString(), { "User-Agent": READER_USER_AGENT }, REQUEST_TIMEOUT_MS);
  return {
    type: "json",
    status: mdRes.status,
    contentType: mdRes.contentType,
    cacheControl: getJsonCacheControl("mangadex", rawPath, mdRes.status),
    bodyText: mdRes.bodyText
  };
}

/**
 * Vercel Serverless Function Handler (Node.js)
 */
export default async function handler(req, res) {
  const corsHeaders = getCorsHeaders();
  Object.entries(corsHeaders).forEach(([k, v]) => res.setHeader(k, v));

  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }

  if (req.method !== "GET") {
    res.status(405).json({ result: "error", message: "Method not allowed. Gunakan GET." });
    return;
  }

  try {
    const out = await routeRequest(req.url || "");
    res.setHeader("Cache-Control", out.cacheControl || "no-store");
    if (out.type === "binary") {
      res.setHeader("Content-Type", out.contentType || "image/jpeg");
      res.status(out.status).send(Buffer.from(out.arrayBuffer));
      return;
    }
    res.setHeader("Content-Type", out.contentType || "application/json; charset=utf-8");
    res.status(out.status).send(out.bodyText);
  } catch (err) {
    res.setHeader("Cache-Control", "no-store");
    res.status(502).json({
      result: "error",
      message: err && err.message ? err.message : "Bad Gateway saat menghubungi sumber komik."
    });
  }
}

/**
 * Cloudflare Pages Functions Handler
 */
export async function onRequest(context) {
  const { request } = context;
  const corsHeaders = getCorsHeaders();

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (request.method !== "GET") {
    return new Response(
      JSON.stringify({ result: "error", message: "Method not allowed. Gunakan GET." }),
      {
        status: 405,
        headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
      }
    );
  }

  try {
    const out = await routeRequest(request.url);
    if (out.type === "binary") {
      return new Response(out.arrayBuffer, {
        status: out.status,
        headers: {
          ...corsHeaders,
          "Content-Type": out.contentType || "image/jpeg",
          "Cache-Control": out.cacheControl || "public, max-age=86400"
        }
      });
    }
    return new Response(out.bodyText, {
      status: out.status,
      headers: {
        ...corsHeaders,
        "Content-Type": out.contentType || "application/json; charset=utf-8",
        "Cache-Control": out.cacheControl || "no-store"
      }
    });
  } catch (err) {
    return new Response(
      JSON.stringify({
        result: "error",
        message: err && err.message ? err.message : "Bad Gateway saat menghubungi sumber komik."
      }),
      {
        status: 502,
        headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
      }
    );
  }
}
