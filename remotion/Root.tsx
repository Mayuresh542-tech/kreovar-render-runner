import React, { useEffect, useState } from "react";
import { Composition, continueRender, delayRender } from "remotion";
import GeneratedScene from "./GeneratedScene";

const GOOGLE_FONTS_HREF =
  "https://fonts.googleapis.com/css2?family=Anton&family=Bangers&family=Bebas+Neue&family=Caveat:wght@600;700&family=Cormorant+Garamond:ital,wght@0,600;1,600&family=Instrument+Serif:ital@0;1&family=Inter:wght@400;600;700;800;900&family=JetBrains+Mono:wght@500;700;800&family=Montserrat:wght@600;700;800;900&family=Noto+Sans+Devanagari:wght@500;700;900&family=Oswald:wght@600;700&family=Outfit:wght@500;700;800;900&family=Playfair+Display:ital,wght@0,600;0,700;1,600;1,700&family=Plus+Jakarta+Sans:wght@500;700;800&family=Poppins:wght@600;700;800;900&family=Space+Grotesk:wght@500;700&family=Syne:wght@700;800&display=swap";

export const RemotionRoot: React.FC = () => {
  const [handle] = useState(() => delayRender("Loading studio typography"));

  useEffect(() => {
    let settled = false;
    const finish = () => {
      if (!settled) {
        settled = true;
        continueRender(handle);
      }
    };
    const timer = setTimeout(finish, 2500);
    if (typeof document !== "undefined") {
      if (!document.querySelector('link[data-kreovar-fonts="1"]')) {
        const link = document.createElement("link");
        link.rel = "stylesheet";
        link.href = GOOGLE_FONTS_HREF;
        link.dataset.kreovarFonts = "1";
        link.onload = () => {
          document.fonts?.ready?.then(finish).catch(finish);
        };
        link.onerror = finish;
        document.head.appendChild(link);
      }
      document.fonts?.ready?.then(finish).catch(finish);
    } else {
      finish();
    }
    return () => clearTimeout(timer);
  }, [handle]);

  return (
    <Composition
      id="OptionAScene"
      component={GeneratedScene as React.ComponentType<Record<string, unknown>>}
      durationInFrames={90}
      fps={30}
      width={1080}
      height={1920}
      calculateMetadata={({ props }) => {
        const fps = Number(props?.fps || 30);
        const durationInFrames = Math.max(15, Number(props?.durationInFrames || 90));
        const width = Math.max(320, Number(props?.width || 1080));
        const height = Math.max(320, Number(props?.height || 1920));
        return { fps, durationInFrames, width, height };
      }}
      defaultProps={{
        fps: 30,
        durationInFrames: 90,
        width: 1080,
        height: 1920,
      }}
    />
  );
};
