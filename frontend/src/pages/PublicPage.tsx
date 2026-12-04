import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { apiGet } from '../services/api';

type SitePage = { slug?: string; title?: string; body?: string; published?: boolean };

export default function PublicPage() {
  const { slug } = useParams<{ slug: string }>();
  const [page, setPage] = useState<SitePage | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setErr(null);
    apiGet<SitePage>(`/api/site-pages/${encodeURIComponent(slug ?? '')}`)
      .then((p) => { if (!cancelled) setPage(p); })
      .catch(() => { if (!cancelled) setErr('Page not found.'); })
      .finally(() => { if (!cancelled) setLoading(false); });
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
