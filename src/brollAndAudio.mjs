export async function searchStockBroll({
  query,
  orientation = "portrait",
  count = 4,
  pexelsApiKey,
  pixabayApiKey,
}) {
  const candidates = [];

  if (pexelsApiKey) {
    try {
      const pUrl = new URL("https://api.pexels.com/videos/search");
      pUrl.searchParams.set("query", query);
      pUrl.searchParams.set("orientation", orientation);
      pUrl.searchParams.set("per_page", String(Math.max(2, count)));
      const res = await fetch(pUrl, {
        headers: { Authorization: pexelsApiKey },
        signal: AbortSignal.timeout(20_000),
      });
      if (res.ok) {
        const data = await res.json();
        for (const v of data.videos || []) {
          const files = Array.isArray(v.video_files) ? v.video_files : [];
          const picked =
            files.find((f) => f.file_type === "video/mp4" && Number(f.width) <= 1920) ||
            files.find((f) => f.file_type === "video/mp4");
          if (picked?.link) {
            candidates.push({
              provider: "pexels",
              id: `pexels-${v.id}`,
              query,
              duration: Number(v.duration || 5),
              width: Number(picked.width || 1080),
              height: Number(picked.height || 1920),
              url: String(picked.link),
            });
          }
        }
      }
    } catch {}
  }

  if (pixabayApiKey) {
    try {
      const pxUrl = new URL("https://pixabay.com/api/videos/");
      pxUrl.searchParams.set("key", pixabayApiKey);
      pxUrl.searchParams.set("q", query);
      pxUrl.searchParams.set("per_page", String(Math.max(2, count)));
      const res = await fetch(pxUrl, { signal: AbortSignal.timeout(20_000) });
      if (res.ok) {
        const data = await res.json();
        for (const h of data.hits || []) {
          const vid = h.videos?.medium || h.videos?.small || h.videos?.large;
          if (vid?.url) {
            candidates.push({
              provider: "pixabay",
              id: `pixabay-${h.id}`,
              query,
              duration: Number(h.duration || 5),
              width: Number(vid.width || 1280),
              height: Number(vid.height || 720),
              url: String(vid.url),
            });
          }
        }
      }
    } catch {}
  }

  return candidates.slice(0, count);
}
