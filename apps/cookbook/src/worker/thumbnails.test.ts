import { afterEach, describe, expect, it, vi } from "vitest";
import {
  downloadInstagramThumbnail,
  instagramImageUrl,
  instagramMetaImage,
  instagramPostUrl,
  refreshInstagramThumbnail,
} from "./thumbnails";

const IMAGE_URL = "https://scontent-example.cdninstagram.com/image.jpg?sig=one&oe=two";
const JPEG_BYTES = Uint8Array.of(0xff, 0xd8, 0xff, 0xe0);
const PNG_BYTES = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
const WEBP_BYTES = Uint8Array.of(0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50);

function stubHtmlRewriter() {
  class StubHTMLRewriter {
    private handler?: { element(el: { getAttribute(name: string): string | null }): void };
    on(_selector: string, handler: { element(el: { getAttribute(name: string): string | null }): void }) {
      this.handler = handler;
      return this;
    }
    transform(response: Response) {
      const handler = this.handler;
      return {
        async arrayBuffer() {
          const html = await response.text();
          for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
            const attrs = new Map<string, string>();
            for (const match of tag.matchAll(/([\w:-]+)="([^"]*)"/g)) {
              const attrName = match[1];
              const attrValue = match[2];
              if (attrName && attrValue !== undefined) attrs.set(attrName.toLowerCase(), attrValue);
            }
            const prop = attrs.get("property");
            const name = attrs.get("name");
            if (prop === "og:image" || prop === "og:image:secure_url" || name === "twitter:image") {
              handler?.element({ getAttribute: (attr) => attrs.get(attr.toLowerCase()) ?? null });
            }
          }
          return new ArrayBuffer(0);
        },
      };
    }
  }
  vi.stubGlobal("HTMLRewriter", StubHTMLRewriter);
}

afterEach(() => vi.unstubAllGlobals());

describe("Instagram thumbnails", () => {
  it("preserves the signed URL and saves raster bytes", async () => {
    const fetchImage = vi.fn().mockResolvedValue(new Response(JPEG_BYTES));
    vi.stubGlobal("fetch", fetchImage);

    await expect(downloadInstagramThumbnail(IMAGE_URL)).resolves.toEqual({ contentType: "image/jpeg", image: JPEG_BYTES });
    expect(fetchImage).toHaveBeenCalledWith(new URL(IMAGE_URL), expect.objectContaining({ redirect: "error" }));
  });

  it.each([
    ["image/png", PNG_BYTES],
    ["image/webp", WEBP_BYTES],
  ])("identifies %s signatures", async (contentType, image) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(image)));
    await expect(downloadInstagramThumbnail(IMAGE_URL)).resolves.toEqual({ contentType, image });
  });

  it("accepts scontent dot- and hyphen-prefixed fbcdn hosts and ignores non-CDN hosts", async () => {
    const fetchImage = vi.fn();
    vi.stubGlobal("fetch", fetchImage);

    await expect(downloadInstagramThumbnail("https://cdninstagram.com.example.org/image.jpg")).resolves.toBeNull();
    expect(fetchImage).not.toHaveBeenCalled();

    expect(instagramImageUrl("https://scontent-lhr6-2.xx.fbcdn.net/v/pic.jpg")?.hostname).toBe("scontent-lhr6-2.xx.fbcdn.net");
    expect(instagramImageUrl("https://scontent.fpar1-1.fna.fbcdn.net/v/pic.jpg")?.hostname).toBe("scontent.fpar1-1.fna.fbcdn.net");
  });

  it("canonicalises direct and username-prefixed Instagram post links", () => {
    expect(instagramPostUrl("https://instagram.com/reel/example?igsh=test")?.href).toBe("https://www.instagram.com/reel/example/");
    expect(instagramPostUrl("https://www.instagram.com/chef.name/reel/abc_123/?igsh=test")?.href).toBe("https://www.instagram.com/reel/abc_123/");
    expect(instagramPostUrl("https://m.instagram.com/chef_name/p/xyz-987")?.href).toBe("https://www.instagram.com/p/xyz-987/");
    expect(instagramPostUrl("https://instagram.com/reels/abc")?.href).toBe("https://www.instagram.com/reel/abc/");
    expect(instagramPostUrl("https://instagram.com/accounts/login/")).toBeNull();
  });

  it.each([
    ["an expired link", () => new Response("Forbidden", { status: 403 })],
    ["an HTML response", () => new Response("<html>Login</html>")],
    ["an oversized body", () => new Response(new Uint8Array(900 * 1024 + 1))],
  ])("skips %s", async (_case, makeResponse) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(makeResponse()));
    await expect(downloadInstagramThumbnail(IMAGE_URL)).resolves.toBeNull();
  });

  it("decodes HTML entities and prefers og:image over twitter:image", async () => {
    stubHtmlRewriter();
    const html = `
      <meta name="twitter:image" content="https://scontent-a.cdninstagram.com/tw.jpg?a=1&amp;b=2">
      <meta property="og:image" content="https://scontent-b.cdninstagram.com/og.jpg?sig=one&amp;oe=two">
    `;
    await expect(instagramMetaImage(html)).resolves.toBe("https://scontent-b.cdninstagram.com/og.jpg?sig=one&oe=two");
  });

  it("follows safe Instagram post redirects when refreshing a thumbnail", async () => {
    stubHtmlRewriter();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 301, headers: { location: "/reel/example/" } }))
      .mockResolvedValueOnce(new Response(`<meta property="og:image" content="${IMAGE_URL.replace(/&/g, "&amp;")}">`))
      .mockResolvedValueOnce(new Response(JPEG_BYTES));
    vi.stubGlobal("fetch", fetchMock);

    const post = instagramPostUrl("https://www.instagram.com/p/example/")!;
    await expect(refreshInstagramThumbnail(post)).resolves.toEqual({ contentType: "image/jpeg", image: JPEG_BYTES });
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      new URL("https://www.instagram.com/p/example/"),
      expect.objectContaining({
        redirect: "manual",
        headers: expect.objectContaining({ "user-agent": "Sous-Chef Recipe Importer/1.0" }),
      }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      new URL("https://www.instagram.com/reel/example/"),
      expect.objectContaining({ redirect: "manual" }),
    );
  });

  it("refuses unsafe or login redirects when refreshing a thumbnail", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "https://www.instagram.com/accounts/login/" } }));
    vi.stubGlobal("fetch", fetchMock);

    const post = instagramPostUrl("https://www.instagram.com/reel/example/")!;
    await expect(refreshInstagramThumbnail(post)).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
