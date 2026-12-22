import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { apiGet } from '../services/api';

type SitePage = { slug?: string; title?: string; body?: string; published?: boolean };

export default function PublicPage() {
  const { slug } = useParams<{ slug: string }>();
  // The fetched page is stored together with the slug it belongs to, so
  // "loading" is derived: it is true whenever the stored result is for a
  // different slug (or nothing has loaded yet). No setState in the effect
  // body is needed for the loading/error reset.
  const [result, setResult] = useState<{ slug: string; page: SitePage | null; err: string | null } | null>(null);

  const currentSlug = slug ?? '';
  const loading = result == null || result.slug !== currentSlug;
  const page = loading ? null : result.page;
  const err = loading ? null : result.err;

  useEffect(() => {
    let cancelled = false;
    const requested = slug ?? '';
    apiGet<SitePage>(`/api/site-pages/${encodeURIComponent(requested)}`)
      .then((p) => { if (!cancelled) setResult({ slug: requested, page: p, err: null }); })
      .catch(() => { if (!cancelled) setResult({ slug: requested, page: null, err: 'Page not found.' }); });
    return () => { cancelled = true; };
  }, [slug]);

  if (loading) return <div className="max-w-3xl mx-auto px-4 py-12 text-sm text-zinc-500">Loading…</div>;
  if (err || !page) return <div className="max-w-3xl mx-auto px-4 py-12 text-sm text-zinc-500">{err ?? 'Page not found.'}</div>;
  if (page.published === false) return <div className="max-w-3xl mx-auto px-4 py-12 text-sm text-zinc-500">Page not found.</div>;

  return (
    <article className="max-w-3xl mx-auto px-4 py-12 prose prose-zinc">
      <h1 className="text-2xl font-bold">{page.title ?? page.slug ?? ''}</h1>
      <div className="mt-4 whitespace-pre-wrap text-zinc-700">{page.body ?? ''}</div>
    </article>
  );
}
