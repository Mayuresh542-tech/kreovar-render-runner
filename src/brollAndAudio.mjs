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

export async function searchStockStickers({
  query,
  count = 6,
  pixabayApiKey,
}) {
  if (!pixabayApiKey) return [];
  const results = [];
  for (const imageType of ["vector", "illustration"]) {
    if (results.length >= count) break;
    try {
      const url = new URL("https://pixabay.com/api/");
      url.searchParams.set("key", pixabayApiKey);
      url.searchParams.set("q", query);
      url.searchParams.set("image_type", imageType);
      url.searchParams.set("colors", "transparent");
      url.searchParams.set("safesearch", "true");
      url.searchParams.set("per_page", String(Math.max(4, count)));
      const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) continue;
      const data = await res.json();
      for (const h of data.hits || []) {
        const imageUrl = h.webformatURL || h.largeImageURL || h.previewURL;
        if (!imageUrl) continue;
        const id = `pixabay-stk-${h.id}`;
        if (results.some((r) => r.id === id)) continue;
        results.push({
          provider: "pixabay",
          id,
          title: String(h.tags || query).slice(0, 100),
          width: Number(h.webformatWidth || h.imageWidth || 512),
          height: Number(h.webformatHeight || h.imageHeight || 512),
          url: String(imageUrl),
        });
      }
    } catch {}
  }
  return results.slice(0, count);
}
