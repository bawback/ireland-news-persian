import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { SAMPLE_ARTICLES } from "@/data/sample-articles";

/**
 * Light existence checks for Proxy, which runs before a page streams. A page that calls notFound()
 * after streaming starts can only answer 200 with a noindex tag (Search Console reports it as
 * "Excluded by noindex tag"), so missing pages are caught here and answered with a real 404.
 * On a database error the answer is "exists", so a hiccup never hides a real page.
 */

/** Articles on one archive page (/news/page/2, /category/x/page/2). */
export const PER_PAGE = 30;

const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
const isDemo = !url || !anonKey;

let client: SupabaseClient | null = null;
function db(): SupabaseClient {
  if (!client) client = createClient(url!, anonKey!, { auth: { persistSession: false } });
  return client;
}

// Answers are kept for a few minutes so repeat requests for one URL don't each query the database.
const TTL = 5 * 60_000;
const MAX_ENTRIES = 5000;
const memo = new Map<string, { value: number | boolean; at: number }>();

async function remember<T extends number | boolean>(key: string, load: () => Promise<T>): Promise<T> {
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.value as T;
  const value = await load();
  if (memo.size >= MAX_ENTRIES) memo.delete(memo.keys().next().value!);
  memo.set(key, { value, at: Date.now() });
  return value;
}

/** True when a published article has this slug. */
export function articleExists(slug: string): Promise<boolean> {
  if (isDemo) return Promise.resolve(SAMPLE_ARTICLES.some((a) => a.slug === slug));
  return remember(`a:${slug}`, async () => {
    const { count, error } = await db()
      .from("articles")
      .select("slug", { count: "exact", head: true })
      .eq("status", "published")
      .eq("slug", slug);
    if (error) return true;
    return (count ?? 0) > 0;
  });
}

/** Number of published articles, in one category or in all. */
export function publishedCount(category?: string): Promise<number> {
  if (isDemo) {
    return Promise.resolve(SAMPLE_ARTICLES.filter((a) => !category || a.category === category).length);
  }
  return remember(`c:${category ?? "*"}`, async () => {
    let q = db().from("articles").select("slug", { count: "exact", head: true }).eq("status", "published");
    if (category) q = q.eq("category", category);
    const { count, error } = await q;
    if (error || count == null) return Number.MAX_SAFE_INTEGER;
    return count;
  });
}
