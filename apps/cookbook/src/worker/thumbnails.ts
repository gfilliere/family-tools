import { decodeHtmlEntities } from "./text";

const MAX_THUMBNAIL_BYTES = 900 * 1024;
const MAX_POST_BYTES = 3_000_000;
const MAX_POST_REDIRECTS = 3;
const IMPORTER_USER_AGENT = "Sous-Chef Recipe Importer/1.0";

export interface Thumbnail {
  contentType: string;
  image: Uint8Array;
}

function httpsUrl(value: string | null | undefined): URL | null {
  if (!value) return null;
  const url = URL.parse(value);
  return url?.protocol === "https:" && !url.username && !url.password && !url.port ? url : null;
}

export function instagramPostUrl(value: string | null | undefined): URL | null {
  const url = httpsUrl(value);
  if (!url || !["instagram.com", "www.instagram.com", "m.instagram.com"].includes(url.hostname)) return null;
  const match = /^\/(?:[\w.]+\/)?(p|reels?|tv)\/([\w-]+)\/?$/.exec(url.pathname);
  if (!match) return null;
  const kind = match[1] === "reels" ? "reel" : match[1];
  return new URL(`/${kind}/${match[2]}/`, "https://www.instagram.com");
}

export function instagramImageUrl(value: string | null | undefined): URL | null {
  const url = httpsUrl(value);
  if (!url || url.href.length > 2_000) return null;
  return url.hostname.endsWith(".cdninstagram.com") ||
    ((url.hostname.startsWith("scontent-") || url.hostname.startsWith("scontent.")) && url.hostname.endsWith(".fbcdn.net"))
    ? url
    : null;
}

export async function instagramMetaImage(html: string): Promise<string | null> {
  const images = new Map<string, string>();
  const document = new HTMLRewriter()
    .on('meta[property="og:image"], meta[property="og:image:secure_url"], meta[name="twitter:image"]', {
      element(element) {
        const key = element.getAttribute("property") ?? element.getAttribute("name") ?? "";
        const content = element.getAttribute("content");
        const image = content && instagramImageUrl(decodeHtmlEntities(content));
        if (image && !images.has(key)) images.set(key, image.href);
      },
    })
    .transform(new Response(html));
  await document.arrayBuffer(); // Consume the bounded document to run the handlers.
  return images.get("og:image") ?? images.get("og:image:secure_url") ?? images.get("twitter:image") ?? null;
}

interface DownloadOptions {
  accept: string;
  limit: number;
  timeoutMs?: number;
  userAgent?: string;
  allowRedirect?: (target: URL) => URL | null;
}

async function readDownload(url: URL, options: DownloadOptions): Promise<Uint8Array | null> {
  const { accept, limit, timeoutMs = 5_000, userAgent, allowRedirect } = options;
  const headers: Record<string, string> = { accept };
  if (userAgent) headers["user-agent"] = userAgent;
  try {
    let current = url;
    let response: Response | null = null;
    for (let hop = 0; hop <= (allowRedirect ? MAX_POST_REDIRECTS : 0); hop += 1) {
      response = await fetch(current, {
        headers,
        redirect: allowRedirect ? "manual" : "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (allowRedirect && response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        await response.body?.cancel();
        if (!location || hop === MAX_POST_REDIRECTS) return null;
        const resolved = URL.parse(location, current);
        const next = resolved ? allowRedirect(resolved) : null;
        if (!next) return null;
        current = next;
        continue;
      }
      break;
    }
    if (!response || !response.ok || Number(response.headers.get("content-length")) > limit) {
      await response?.body?.cancel();
      return null;
    }
    if (!response.body) return null;
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) {
          await reader.cancel();
          return null;
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  } catch {
    return null;
  }
}

export async function downloadInstagramThumbnail(value: string | null | undefined): Promise<Thumbnail | null> {
  const url = instagramImageUrl(value);
  if (!url) return null;
  const image = await readDownload(url, {
    accept: "image/jpeg,image/png,image/webp",
    limit: MAX_THUMBNAIL_BYTES,
  });
  if (!image) return null;
  // Identify raster bytes before serving them from the app's origin.
  const startsWith = (signature: number[], offset = 0) =>
    signature.every((byte, index) => image[index + offset] === byte);
  if (startsWith([0xff, 0xd8, 0xff])) return { contentType: "image/jpeg", image };
  if (startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { contentType: "image/png", image };
  if (startsWith([0x52, 0x49, 0x46, 0x46]) && startsWith([0x57, 0x45, 0x42, 0x50], 8)) return { contentType: "image/webp", image };
  return null;
}

export async function refreshInstagramThumbnail(post: URL): Promise<Thumbnail | null> {
  const html = await readDownload(post, {
    accept: "text/html",
    limit: MAX_POST_BYTES,
    timeoutMs: 8_000,
    userAgent: IMPORTER_USER_AGENT,
    allowRedirect: (target) => instagramPostUrl(target.href),
  });
  if (!html) return null;
  const imageUrl = await instagramMetaImage(new TextDecoder().decode(html)).catch(() => null);
  return downloadInstagramThumbnail(imageUrl);
}
