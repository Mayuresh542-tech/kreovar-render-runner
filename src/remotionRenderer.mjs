import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { bundle } from "@remotion/bundler";
import { renderMedia, renderStill, selectComposition } from "@remotion/renderer";

const require = createRequire(import.meta.url);
let tsMod = null;
try {
  tsMod = require("typescript");
} catch {
  tsMod = null;
}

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

const ALLOWED_IMPORTS = new Set([
  "react",
  "react/jsx-runtime",
  "remotion",
  "@remotion/shapes",
  "@remotion/paths",
  "@remotion/noise",
  "d3-shape",
  "d3-scale",
]);

export function validateRemotionTsxSafety(tsxCode) {
  const code = String(tsxCode || "");
  if (!code.trim() || code.length > 40_000) {
    throw new Error("TSX code must be between 1 and 40,000 characters.");
  }
  if (/@remotion\/google-fonts/.test(code)) {
    throw new Error(
      "Do not import '@remotion/google-fonts'. All 16 studio Google Fonts are already preloaded globally in Root.tsx — simply use fontFamily CSS strings directly (e.g. fontFamily: \"'Syne', sans-serif\")."
    );
  }
  if (/\bstaticFile\s*\(|<Audio\b|<Video\b|<OffthreadVideo\b/.test(code)) {
    throw new Error(
      "Do not reference staticFile(), <Audio>, or <Video> inside GeneratedScene TSX. Audio and base video are mixed separately on the Kreovar timeline; compute purely visual bars/shapes deterministically from useCurrentFrame()."
    );
  }
  const importRegex = /(?:import|from)\s+['"]([^'"]+)['"]/g;
  let match;
  while ((match = importRegex.exec(code)) !== null) {
    const spec = match[1];
    if (!ALLOWED_IMPORTS.has(spec)) {
      throw new Error(
        `Unsupported module '${spec}'. Allowed imports ONLY: react, remotion, @remotion/shapes, @remotion/paths, @remotion/noise, d3-shape, d3-scale.`
      );
    }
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
  if (tsMod) {
    const transpiled = tsMod.transpileModule(code, {
      fileName: "GeneratedScene.tsx",
      reportDiagnostics: true,
      compilerOptions: {
        jsx: tsMod.JsxEmit.ReactJSX,
        target: tsMod.ScriptTarget.ES2022,
        module: tsMod.ModuleKind.ESNext,
      },
    });
    const syntaxErr = (transpiled.diagnostics || []).find(
      (d) => d.category === tsMod.DiagnosticCategory.Error
    );
    if (syntaxErr) {
      const msg = tsMod.flattenDiagnosticMessageText(syntaxErr.messageText, " ");
      let loc = "";
      if (syntaxErr.file && typeof syntaxErr.start === "number") {
        const pos = syntaxErr.file.getLineAndCharacterOfPosition(syntaxErr.start);
        loc = ` at line ${pos.line + 1}:${pos.character + 1}`;
      }
      throw new Error(
        `TSX syntax error${loc}: ${msg}. (Check camelCase React style keys like justifyContent instead of justify-content, and balanced JSX tags/braces.)`
      );
    }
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
