import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bundle } from "@remotion/bundler";
import { renderMedia, renderStill, selectComposition } from "@remotion/renderer";

const RUNNER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY_POINT = path.join(RUNNER_ROOT, "remotion", "index.ts");
const GENERATED_SCENE_PATH = path.join(RUNNER_ROOT, "remotion", "GeneratedScene.tsx");

const FORBIDDEN_PATTERNS = [
  /\bchild_process\b/,
  /\brequire\s*\(/,
  /\bprocess\.env\b/,
  /\beval\s*\(/,
  /\bFunction\s*\(/,
  /\bfetch\s*\(/,
  /\bXMLHttpRequest\b/,
  /\bfs\b\.\w+Sync/,
];

export function validateRemotionTsxSafety(tsxCode) {
  const code = String(tsxCode || "");
  if (!code.trim() || code.length > 40_000) {
    throw new Error("TSX code must be between 1 and 40,000 characters.");
  }
  for (const pat of FORBIDDEN_PATTERNS) {
    if (pat.test(code)) {
      throw new Error(`Forbidden token in Remotion scene code: ${pat}`);
    }
  }
  if (!/export\s+(?:default\s+|const\s+GeneratedScene|function\s+GeneratedScene)/.test(code)) {
    throw new Error(
      "Remotion scene must export default React component (or export const GeneratedScene)."
    );
  }
  return code;
}

export async function compileAndRenderRemotionScene({
  sceneId,
  tsxCode,
  width,
  height,
  fps,
  durationSeconds,
  transparentOverlay,
  outDir,
}) {
  const safeCode = validateRemotionTsxSafety(tsxCode);
  fs.mkdirSync(outDir, { recursive: true });

  // Ensure default export exists cleanly if author only exported named GeneratedScene
  const normalizedCode = /export\s+default\b/.test(safeCode)
    ? safeCode
    : `${safeCode}\nexport default GeneratedScene;\n`;

  fs.writeFileSync(GENERATED_SCENE_PATH, normalizedCode, "utf8");

  const durationInFrames = Math.max(15, Math.min(900, Math.round(durationSeconds * fps)));
  const serveUrl = await bundle({
    entryPoint: ENTRY_POINT,
    onProgress: () => {},
  });

  const inputProps = {
    width,
    height,
    fps,
    durationInFrames,
  };

  const composition = await selectComposition({
    serveUrl,
    id: "OptionAScene",
    inputProps,
  });

  // Verify mid-frame still before full video encode (remotion-video/SKILL.md rule)
  const stillPath = path.join(outDir, `${sceneId}-mid.png`);
  await renderStill({
    composition,
    serveUrl,
    output: stillPath,
    frame: Math.floor(durationInFrames / 2),
    inputProps,
  });

  const ext = transparentOverlay ? "webm" : "mp4";
  const mime = transparentOverlay ? "video/webm" : "video/mp4";
  const outputPath = path.join(outDir, `${sceneId}.${ext}`);

  await renderMedia({
    composition,
    serveUrl,
    codec: transparentOverlay ? "vp9" : "h264",
    imageFormat: transparentOverlay ? "png" : "jpeg",
    pixelFormat: transparentOverlay ? "yuva420p" : "yuv420p",
    outputLocation: outputPath,
    inputProps,
  });

  return {
    outputPath,
    stillPath,
    mime,
    ext,
    duration: durationInFrames / fps,
    width,
    height,
  };
}
