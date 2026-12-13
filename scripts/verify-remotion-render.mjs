import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const RUNNER_ROOT = path.resolve(SCRIPT_DIR, "..");
const MAIN_ROOT = path.resolve(RUNNER_ROOT, "..", "kreovar main code");

const envLocalPath = path.join(MAIN_ROOT, ".env.local");
if (fs.existsSync(envLocalPath)) {
  for (const line of fs.readFileSync(envLocalPath, "utf8").split(/\r?\n/)) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m && !process.env[m[1]]) {
      process.env[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
    }
  }
}

const { invokeIartSkill } = await import("../src/skillsTool.mjs");
const { compileAndRenderRemotionScene, validateRemotionTsxSafety } = await import(
  "../src/remotionRenderer.mjs"
);
const { callGeminiAgentTurn } = await import("../src/runOptionA.mjs");

const TARGETS = [
  { skill: "kinetic-typography", w: 720, h: 1280, prompt: "2s 9:16 editorial kinetic typography scene pairing Syne + Instrument Serif italic on dark indigo radial gradient" },
  { skill: "chart-animation", w: 1280, h: 720, prompt: "2s 16:9 animated revenue bar & spline curve using JetBrains Mono + @remotion/paths or SVG" },
  { skill: "manim", w: 1280, h: 720, prompt: "2s 16:9 3Blue1Brown-style animated mathematical sine wave curve on #0c0e17 using SVG + JetBrains Mono" },
  { skill: "audiogram", w: 720, h: 720, prompt: "2s 1:1 podcast waveform equalizer bar animation with Caveat + Outfit labels" },
  { skill: "remotion-video", w: 720, h: 1280, prompt: "2s 9:16 AutoAE 3D tilted hero glass card with volumetric light beams & Plus Jakarta Sans + Anton" },
];

const fnDecls = [
  {
    name: "invoke_skill",
    description: "Invoke skill specs before coding TSX",
    parameters: {
      type: "OBJECT",
      properties: { skillNames: { type: "ARRAY", items: { type: "STRING" } } },
      required: ["skillNames"],
    },
  },
  {
    name: "submit_scene",
    description: "Submit valid React+Remotion TSX",
    parameters: {
      type: "OBJECT",
      properties: {
        typographyUsed: { type: "ARRAY", items: { type: "STRING" } },
        tsxCode: { type: "STRING" },
      },
      required: ["typographyUsed", "tsxCode"],
    },
  },
];

async function generateScene(target) {
  const sys = `You generate valid React+Remotion TSX using ONLY 'react', 'remotion', optionally '@remotion/shapes', '@remotion/paths', '@remotion/noise'. NEVER import '@remotion/google-fonts' (fonts are already preloaded globally — just pass fontFamily CSS directly!). First call invoke_skill(["${target.skill}"]), then call submit_scene exporting default GeneratedScene with clamped interpolate & spring.`;
  const contents = [{ role: "user", parts: [{ text: target.prompt }] }];
  let submitted = null;
  for (let t = 0; t < 6; t++) {
    const assistant = await callGeminiAgentTurn(contents, sys, fnDecls);
    contents.push(assistant);
    const calls = (assistant.parts || []).filter((p) => p.functionCall);
    if (!calls.length) {
      contents.push({ role: "user", parts: [{ text: "Call submit_scene now with tsxCode." }] });
      continue;
    }
    const resps = [];
    for (const c of calls) {
      if (c.functionCall.name === "invoke_skill") {
        const loaded = (c.functionCall.args?.skillNames || []).map((n) => invokeIartSkill(n, false));
        resps.push({ functionResponse: { name: "invoke_skill", response: { loaded } } });
      } else if (c.functionCall.name === "submit_scene") {
        try {
          validateRemotionTsxSafety(c.functionCall.args?.tsxCode || "");
          submitted = c.functionCall.args;
          resps.push({ functionResponse: { name: "submit_scene", response: { ok: true } } });
        } catch (err) {
          resps.push({
            functionResponse: {
              name: "submit_scene",
              response: { ok: false, error: err instanceof Error ? err.message : String(err) },
            },
          });
        }
      }
    }
    contents.push({ role: "user", parts: resps });
    if (submitted) break;
  }
  assert.ok(submitted?.tsxCode, `No valid TSX for ${target.skill}`);
  return { ...target, submitted };
}

const scenes = await Promise.all(TARGETS.map(generateScene));
const outDir = path.join(RUNNER_ROOT, "work", "verify-19-renders");
fs.mkdirSync(outDir, { recursive: true });

for (const s of scenes) {
  const rendered = await compileAndRenderRemotionScene({
    sceneId: `pack-${s.skill}`,
    tsxCode: s.submitted.tsxCode,
    width: s.w,
    height: s.h,
    fps: 30,
    durationSeconds: 1.5,
    transparentOverlay: false,
    outDir,
  });
  const mp4Size = fs.statSync(rendered.outputPath).size;
  assert.ok(fs.existsSync(rendered.stillPath));
  assert.ok(mp4Size > 10_000);
  console.log(`RENDERED ${s.skill} -> ${(mp4Size / 1024).toFixed(1)} KB MP4 | fonts=[${(s.submitted.typographyUsed || []).join(", ")}] | still=${rendered.stillPath}`);
}
console.log("ALL 5 REPRESENTATIVE PACKS COMPILED & RENDERED VIA @remotion/renderer!");
