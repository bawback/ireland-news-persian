import { NextResponse, type NextRequest } from "next/server";
import { CATEGORIES } from "@/lib/categories";
import { GUIDES } from "@/content/guides";
import { PER_PAGE, articleExists, publishedCount } from "@/lib/page-exists";

/**
 * Answers missing article, topic, guide and archive pages with a real 404 before the page starts
 * streaming. Without this, notFound() inside a streamed page leaves the status at 200 and Next.js
 * adds <meta name="robots" content="noindex">, which Search Console reports as
 * "Excluded by 'noindex' tag" for every deleted, hidden or merged article.
 */
export const config = {
  matcher: ["/news/:path+", "/category/:path+", "/guides/:path+"],
};

const categories = new Set(CATEGORIES.map((c) => c.slug));
const guides = new Set(GUIDES.map((g) => g.slug));

function decode(part: string): string | null {
  try {
    return decodeURIComponent(part);
  } catch {
    return null;
  }
}

/** True when /page/<n> is a page number that has articles on it. */
async function archivePageExists(n: string, category?: string): Promise<boolean> {
  if (!/^[0-9]+$/.test(n)) return false;
  const page = Number(n);
  if (page < 2 || page > 1000) return false;
  return (page - 1) * PER_PAGE < (await publishedCount(category));
}

async function exists(parts: string[]): Promise<boolean> {
  const [section, slug, sub, n, ...rest] = parts;
  if (rest.length || slug == null) return true; // Not a route this proxy knows; let Next.js decide.
  if (section === "news") {
    if (slug === "page") return sub != null && n == null && archivePageExists(sub);
    return sub != null ? true : articleExists(slug);
  }
  if (section === "category") {
    if (!categories.has(slug)) return false;
    if (sub == null) return true;
    return sub === "page" && n != null && archivePageExists(n, slug);
  }
  if (section === "guides") return sub != null ? true : guides.has(slug);
  return true;
}

export async function proxy(request: NextRequest) {
  const parts = request.nextUrl.pathname.split("/").filter(Boolean).map(decode);
  if (parts.some((p) => p == null)) return;
  if (await exists(parts as string[])) return;
  // Any path with no route renders the site's not-found page; the status makes it a real 404.
  return NextResponse.rewrite(new URL("/_missing", request.url), { status: 404 });
}
