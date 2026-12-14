import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  computeKeptIntervalsFromSilences,
  cutAndConcatSpeech,
  detectSilences,
  downloadToFile,
  extractSpeechWav,
  probeVideo,
  sha256File,
  transcribeAudioGroq,
} from "./ffmpegTools.mjs";
import { searchStockBroll, searchStockStickers } from "./brollAndAudio.mjs";
import { compileAndRenderRemotionScene } from "./remotionRenderer.mjs";
import { invokeIartSkill, listInstalledIartSkills } from "./skillsTool.mjs";

const RUNNER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORK_DIR = path.join(RUNNER_ROOT, "work");

const JOB_ID = process.env.JOB_ID || "";
const SITE_URL = (process.env.KREOVAR_SITE_URL || "https://kreovar.kreovarstudio.workers.dev").replace(/\/+$/, "");
const RUNNER_SECRET = process.env.OPTION_A_RUNNER_SECRET || "";
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const GROQ_API_KEY = process.env.GROQ_API_KEY || "";
const PEXELS_API_KEY = process.env.PEXELS_API_KEY || "";
const PIXABAY_API_KEY = process.env.PIXABAY_API_KEY || "";

const GITHUB_RUN_ID = process.env.GITHUB_RUN_ID || "";
const GITHUB_RUN_URL =
  process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY && GITHUB_RUN_ID
    ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`
    : null;

function requireEnv() {
  if (!JOB_ID) throw new Error("Missing JOB_ID env variable.");
  if (!RUNNER_SECRET) throw new Error("Missing OPTION_A_RUNNER_SECRET env variable.");
  if (!GEMINI_API_KEY) throw new Error("Missing GEMINI_API_KEY secret in runner.");
}

async function apiJson(endpoint, body, jobToken) {
  const res = await fetch(`${SITE_URL}${endpoint}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-kreovar-runner-secret": RUNNER_SECRET,
      ...(jobToken ? { "x-kreovar-job-token": jobToken } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  let parsed = {};
  try {
    parsed = JSON.parse(text);
  } catch {}
  if (!res.ok) {
    throw new Error(parsed.error || `API ${endpoint} returned ${res.status}: ${text.slice(0, 200)}`);
  }
  return parsed;
}

function makeStageList(activeId, completedIds = new Set()) {
  const defs = [
    ["dispatch", "Starting AI studio", "Workspace is ready"],
    ["analyze", "Reviewing your project", "Listening to speech, scanning pacing, and setting layout..."],
    ["skills", "Planning scenes & visuals", "Choosing motion styles, supporting clips, and music..."],
    ["render", "Creating motion graphics & cuts", "Generating custom animations and tightening pauses..."],
    ["arrange", "Building your timeline", "Placing every clip, title, sound, and music track..."],
  ];
  return defs.map(([id, title, label]) => ({
    id,
    title,
    label,
    status: completedIds.has(id) ? "completed" : id === activeId ? "running" : "pending",
  }));
}

async function uploadLocalAssetToKreovar({
  jobToken,
  filePath,
  name,
  mime,
  role,
  duration,
  width,
  height,
}) {
  const { hash, size, buffer } = sha256File(filePath);
  const slot = await apiJson(
    "/api/editor/option-a/upload-url",
    { jobId: JOB_ID, hash, mime, name, size, duration, width, height },
    jobToken
  );

  if (slot.asset?.id) {
    return { assetId: slot.asset.id, role, name, mime, duration, width, height };
  }
  if (!slot.id || !slot.signedUrl) {
    throw new Error(`Invalid upload slot for ${name}`);
  }

  const putRes = await fetch(slot.signedUrl, {
    method: "PUT",
    headers: { "Content-Type": mime },
    body: buffer,
    signal: AbortSignal.timeout(180_000),
  });
  if (!putRes.ok) {
    const errText = await putRes.text().catch(() => "");
    throw new Error(`Storage upload failed for ${name} (${putRes.status}): ${errText.slice(0, 120)}`);
  }

  return { assetId: slot.id, role, name, mime, duration, width, height };
}

function mapTimeAcrossKeepIntervals(origTime, keepIntervals) {
  let acc = 0;
  for (const seg of keepIntervals) {
    if (origTime <= seg.start) return acc;
    if (origTime <= seg.end) return acc + (origTime - seg.start);
    acc += seg.end - seg.start;
  }
  return acc;
}

function buildCaptionSegmentsFromWords(words, keepIntervals, templateId = "study-clean-motion") {
  if (!Array.isArray(words) || words.length === 0) return [];
  const mappedWords = words
    .map((w) => {
      const mid = (w.start + w.end) / 2;
      const inKeep = keepIntervals.some((k) => mid >= k.start - 0.05 && mid <= k.end + 0.05);
      if (!inKeep) return null;
      const s = mapTimeAcrossKeepIntervals(w.start, keepIntervals);
      const e = Math.max(s + 0.08, mapTimeAcrossKeepIntervals(w.end, keepIntervals));
      return { word: w.word, start: Math.round(s * 1000) / 1000, end: Math.round(e * 1000) / 1000 };
    })
    .filter(Boolean);

  const chunks = [];
  let bucket = [];
  for (let i = 0; i < mappedWords.length; i++) {
    const cur = mappedWords[i];
    const prev = bucket[bucket.length - 1];
    const gap = prev ? cur.start - prev.end : 0;
    if (bucket.length >= 4 || (prev && gap > 0.45)) {
      chunks.push(bucket);
      bucket = [];
    }
    bucket.push(cur);
  }
  if (bucket.length) chunks.push(bucket);

  const segs = chunks.map((grp) => {
    const startTime = grp[0].start;
    const endTime = Math.max(startTime + 0.3, grp[grp.length - 1].end);
    return {
      text: grp.map((w) => w.word).join(" "),
      startTime,
      duration: Math.round((endTime - startTime) * 1000) / 1000,
      templateId,
      words: grp.map((w) => ({
        word: w.word,
        start: Math.max(0, Math.round((w.start - startTime) * 1000) / 1000),
        end: Math.max(0.05, Math.round((w.end - startTime) * 1000) / 1000),
      })),
    };
  });

  // Enforce strict chronological non-overlap so two caption lines never stack on screen
  for (let i = 0; i < segs.length - 1; i++) {
    const nextStart = segs[i + 1].startTime;
    if (segs[i].startTime + segs[i].duration > nextStart - 0.02) {
      const clampedDur = Math.max(0.15, Math.round((nextStart - 0.02 - segs[i].startTime) * 1000) / 1000);
      segs[i].duration = clampedDur;
      segs[i].words = segs[i].words.map((w) => ({
        ...w,
        start: Math.min(w.start, Math.max(0, clampedDur - 0.05)),
        end: Math.min(w.end, clampedDur),
      }));
    }
  }
  return segs;
}

const ZONE_LAYOUTS = {
  portrait: [
    { id: "top-band", x: 0, y: -0.35 },
    { id: "upper-left", x: -0.2, y: -0.27 },
    { id: "upper-right", x: 0.2, y: -0.27 },
    { id: "lower-left", x: -0.2, y: 0.14 },
    { id: "lower-right", x: 0.2, y: 0.14 },
  ],
  landscape: [
    { id: "top-right", x: 0.27, y: -0.26 },
    { id: "bottom-right", x: 0.27, y: 0.19 },
    { id: "top-left", x: -0.27, y: -0.26 },
    { id: "bottom-left", x: -0.27, y: 0.19 },
    { id: "top-band", x: 0, y: -0.34 },
  ],
};

function windowsOverlap(aStart, aEnd, bStart, bEnd, gap = 0.15) {
  return aStart < bEnd + gap && bStart < aEnd + gap;
}

function allocateNonCollidingSlot(occupied, aspectRatio, startTime, duration, preferredZone, exclusiveWindow = false) {
  const isLandscape = aspectRatio === "16:9" || aspectRatio === "4:3";
  const presets = isLandscape ? ZONE_LAYOUTS.landscape : ZONE_LAYOUTS.portrait;
  const endTime = startTime + duration;

  // Enforce strict 1-foreground-graphic-per-beat when exclusiveWindow is true (zero double graphics),
  // and always block floating overlays from sitting on top of full-frame Cover scenes or B-roll cutaways.
  const blocked = occupied.some((item) =>
    exclusiveWindow
      ? windowsOverlap(startTime, endTime, item.start, item.end, 0.25)
      : item.zone === "full-frame" && windowsOverlap(startTime, endTime, item.start, item.end, 0.1)
  );
  if (blocked) return null;

  const ordered = preferredZone
    ? [
        ...presets.filter((z) => z.id === preferredZone),
        ...presets.filter((z) => z.id !== preferredZone),
      ]
    : presets;

  for (const candidate of ordered) {
    const busy = occupied.some(
      (item) => item.zone === candidate.id && windowsOverlap(startTime, endTime, item.start, item.end, 0.2)
    );
    if (!busy) {
      occupied.push({ start: startTime, end: endTime, zone: candidate.id });
      return candidate;
    }
  }
  return null;
}

const DEFAULT_GEMINI_MODELS = [
  process.env.GEMINI_OPTION_A_MODEL,
  "gemini-3-flash-preview",
  "gemini-3.5-flash-lite",
  "gemini-3.5-flash",
  "gemini-3.6-flash",
  "gemini-3.8-flash",
  "gemini-3.1-flash-lite-preview",
  "gemini-2.5-flash-lite",
].filter((m, idx, arr) => Boolean(m) && arr.indexOf(m) === idx);

let cachedWorkingGeminiModel = "";

async function callGeminiAgentTurn(contents, systemInstruction, functionDeclarations) {
  const candidates = cachedWorkingGeminiModel
    ? [cachedWorkingGeminiModel, ...DEFAULT_GEMINI_MODELS.filter((m) => m !== cachedWorkingGeminiModel)]
    : DEFAULT_GEMINI_MODELS;

  const errors = [];
  for (let i = 0; i < candidates.length; i++) {
    const model = candidates[i];
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(
      GEMINI_API_KEY
    )}`;
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemInstruction }] },
          contents,
          tools: [{ functionDeclarations }],
          generationConfig: {
            temperature: 0.35,
            maxOutputTokens: 8192,
          },
        }),
        signal: AbortSignal.timeout(90_000),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const summary = JSON.stringify(data).slice(0, 180);
        errors.push(`${model} (${res.status}): ${summary}`);
        const retryable = [404, 429, 500, 502, 503, 504].includes(res.status);
        if (retryable && i < candidates.length - 1) {
          if (res.status === 429 || res.status >= 500) {
            await new Promise((r) => setTimeout(r, 800));
          }
          continue;
        }
        throw new Error(`AI generation issue (${res.status}): ${summary}`);
      }
      const cand = data.candidates?.[0];
      if (!cand?.content) {
        errors.push(`${model}: empty response`);
        if (i < candidates.length - 1) continue;
        throw new Error("AI studio returned an empty response.");
      }
      cachedWorkingGeminiModel = model;
      return cand.content;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`${model}: ${msg}`);
      if (i < candidates.length - 1) {
        await new Promise((r) => setTimeout(r, 400));
        continue;
      }
      throw new Error(`AI service temporarily unavailable (${errors.slice(0, 2).join(" | ")})`);
    }
  }
  throw new Error(`AI service failed (${errors.join(" | ")})`);
}

async function runAgentLoop({
  prompt,
  aspectRatio,
  videoMeta,
  silences,
  keepIntervals,
  transcript,
  inputPayload,
  jobToken,
  updateProgress,
}) {
  const skillsCatalog = listInstalledIartSkills();
  const dimensionsByRatio = {
    "9:16": [1080, 1920],
    "16:9": [1920, 1080],
    "1:1": [1080, 1080],
    "4:5": [1080, 1350],
    "4:3": [1440, 1080],
  };
  const [targetW, targetH] = dimensionsByRatio[aspectRatio] || [1080, 1920];
  const postCutDuration = keepIntervals.reduce((acc, s) => acc + (s.end - s.start), 0);

  const invokedSkills = new Set();
  const renderedScenes = [];
  const downloadedBroll = new Map();
  const searchedStickers = new Map();
  let finalPlan = null;

  const functionDeclarations = [
    {
      name: "invoke_skill",
      description:
        "Load the exact SKILL.md craft specifications for 1-4 installed iart-ai skills before designing Remotion scenes, typography, B-roll, or soundtracks.",
      parameters: {
        type: "OBJECT",
        properties: {
          skillNames: {
            type: "ARRAY",
            items: { type: "STRING" },
            description: "Exact skill IDs from installedSkillsCatalog",
          },
          includeReferences: {
            type: "BOOLEAN",
            description: "Also include deeper reference docs if true",
          },
        },
        required: ["skillNames"],
      },
    },
    {
      name: "search_broll",
      description:
        "Search Pexels & Pixabay stock video libraries for relevant B-roll footage URLs.",
      parameters: {
        type: "OBJECT",
        properties: {
          query: { type: "STRING", description: "Concrete visual search phrase (2-5 words)" },
          orientation: {
            type: "STRING",
            description: "portrait or landscape",
          },
        },
        required: ["query"],
      },
    },
    {
      name: "search_stickers",
      description:
        "Search Pixabay transparent vector/illustration cutouts for crisp small floating creator stickers (e.g., 'money cash', 'rocket', 'trophy', 'growth arrow').",
      parameters: {
        type: "OBJECT",
        properties: {
          query: { type: "STRING", description: "Short concrete object phrase (1-3 words)" },
        },
        required: ["query"],
      },
    },
    {
      name: "render_remotion_scene",
      description:
        "Write a custom React + Remotion TSX component (importing only 'react' and 'remotion') and render it headlessly with Remotion + Chromium to WebM (alpha transparent overlay) or MP4. Returns compile/render success or exact error so you can fix it.",
      parameters: {
        type: "OBJECT",
        properties: {
          sceneId: { type: "STRING", description: "Short slug like 'hook-stat-card'" },
          startTime: {
            type: "NUMBER",
            description: "Timeline seconds AFTER silence removal (0..postCutDuration)",
          },
          durationSeconds: { type: "NUMBER", description: "Duration in seconds (1.5..7.0)" },
          transparentOverlay: {
            type: "BOOLEAN",
            description:
              "false for full-screen AutoAE explainer Cover scenes (3D tilted cards, charts, workflows, kinetic typography walls); true for floating transparent overlays anchored inside a safe layoutZone",
          },
          layoutZone: {
            type: "STRING",
            description:
              "full-frame | top-band | upper-left | upper-right | lower-left | lower-right | top-left | top-right | bottom-left | bottom-right. Always keep transparent overlays cleanly inside their chosen layoutZone.",
          },
          tsxCode: {
            type: "STRING",
            description:
              "Complete valid TSX module importing React, Remotion (useCurrentFrame, useVideoConfig, interpolate, spring, AbsoluteFill, Sequence), and optionally @remotion/shapes or @remotion/paths or @remotion/noise; exporting default React component `GeneratedScene`.",
          },
        },
        required: ["sceneId", "startTime", "durationSeconds", "transparentOverlay", "tsxCode"],
      },
    },
    {
      name: "finalize_edit_plan",
      description:
        "Commit the final complete Kreovar timeline arrangement including silence cuts, B-roll clips, SFX, background music, caption style, and zoom punches.",
      parameters: {
        type: "OBJECT",
        properties: {
          summary: { type: "STRING" },
          cutSilences: { type: "BOOLEAN" },
          captionTemplateId: { type: "STRING" },
          brollPlacements: {
            type: "ARRAY",
            items: {
              type: "OBJECT",
              properties: {
                candidateId: { type: "STRING" },
                url: { type: "STRING" },
                startTime: { type: "NUMBER" },
                duration: { type: "NUMBER" },
              },
              required: ["url", "startTime", "duration"],
            },
          },
          sfxPlacements: {
            type: "ARRAY",
            items: {
              type: "OBJECT",
              properties: {
                soundId: { type: "STRING" },
                startTime: { type: "NUMBER" },
                volume: { type: "NUMBER" },
              },
              required: ["soundId", "startTime"],
            },
          },
          musicPlacement: {
            type: "OBJECT",
            properties: {
              musicId: { type: "STRING" },
              volume: { type: "NUMBER" },
              ducking: { type: "BOOLEAN" },
            },
            required: ["musicId"],
          },
          stickerPlacements: {
            type: "ARRAY",
            description:
              "Compact transparent PNG stickers placed in non-colliding corners outside full-frame B-roll or full-screen Cover scenes.",
            items: {
              type: "OBJECT",
              properties: {
                stickerId: { type: "STRING", description: "ID from builtinStickers catalog" },
                imageUrl: { type: "STRING", description: "Optional Pixabay transparent PNG URL from search_stickers" },
                name: { type: "STRING" },
                startTime: { type: "NUMBER" },
                duration: { type: "NUMBER" },
                zone: {
                  type: "STRING",
                  description: "upper-right, upper-left, lower-right, lower-left, top-right, bottom-right",
                },
                scale: { type: "NUMBER", description: "Compact overlay scale 0.24..0.44 (default 0.34)" },
                animation: {
                  type: "STRING",
                  description: "pop, bounce, slide-up, slide-down, zoom-in, fade",
                },
              },
              required: ["startTime"],
            },
          },
          zoomCues: {
            type: "ARRAY",
            items: {
              type: "OBJECT",
              properties: {
                startTime: { type: "NUMBER" },
                endTime: { type: "NUMBER" },
                toScale: { type: "NUMBER" },
              },
              required: ["startTime", "endTime"],
            },
          },
          editableOverlays: {
            type: "ARRAY",
            description:
              "Optional interactive Kreovar timeline components (editable text cards, stat counters, or kinetic badges) so users can also tweak copy/colors/values directly in the Kreovar Inspector.",
            items: {
              type: "OBJECT",
              properties: {
                kind: {
                  type: "STRING",
                  description: "stat-counter | progress-ring | kinetic-badge | lower-third | split-title | offer-tag",
                },
                text: { type: "STRING" },
                subtitle: { type: "STRING" },
                startTime: { type: "NUMBER" },
                duration: { type: "NUMBER" },
                accent: { type: "STRING" },
                value: { type: "NUMBER" },
                prefix: { type: "STRING" },
                suffix: { type: "STRING" },
                font: {
                  type: "STRING",
                  description:
                    "Inter | Montserrat | Poppins | Outfit | Anton | Bangers | Bebas Neue | Oswald | Syne | JetBrains Mono | Playfair Display | Instrument Serif | Caveat",
                },
                zone: {
                  type: "STRING",
                  description:
                    "top-band | upper-left | upper-right | lower-left | lower-right | top-left | top-right | bottom-left | bottom-right",
                },
                x: { type: "NUMBER" },
                y: { type: "NUMBER" },
              },
              required: ["kind", "text", "startTime", "duration"],
            },
          },
          editorialTextOverlays: {
            type: "ARRAY",
            description:
              "Optional bespoke kinetic typography titles/quotes using contrasting fonts (Playfair Display, Instrument Serif, Anton, Bebas Neue, Syne, JetBrains Mono, Caveat, etc.) on non-colliding zones.",
            items: {
              type: "OBJECT",
              properties: {
                text: { type: "STRING" },
                startTime: { type: "NUMBER" },
                duration: { type: "NUMBER" },
                font: { type: "STRING" },
                fontAccent: { type: "STRING" },
                color: { type: "STRING" },
                gradientTo: { type: "STRING" },
                size: { type: "NUMBER" },
                casing: { type: "STRING", description: "uppercase | none | capitalize" },
                zone: { type: "STRING" },
              },
              required: ["text", "startTime", "duration"],
            },
          },
        },
        required: ["summary", "cutSilences"],
      },
    },
  ];

  const isFromScratch = Boolean(inputPayload.fromScratch);
  const selectedStylePack =
    inputPayload.selectedStylePack &&
    typeof inputPayload.selectedStylePack === "object" &&
    inputPayload.selectedStylePack.id &&
    inputPayload.selectedStylePack.id !== "auto"
      ? inputPayload.selectedStylePack
      : null;

  const styleDirective = selectedStylePack
    ? `MANDATORY USER-CHOSEN VIDEO STYLE: "${selectedStylePack.label}" (Pack: ${selectedStylePack.pack}).
   YOU MUST call \`invoke_skill\` with ${JSON.stringify(selectedStylePack.skills.slice(0, 3))} on your VERY FIRST turn, and direct the entire edit (Remotion TSX visuals, motion language, typography, color mood, and captions) faithfully in this style: ${selectedStylePack.creativeDirection}`
    : `Choose the EXACT matching skills from \`installedSkillsCatalog\` for the user's prompt & video genre (e.g. ${
        isFromScratch
          ? '["remotion-video", "kinetic-typography", "animated-infographic", "chart-animation", "motion-art-direction", "soundtrack"] (or ad-creative-video / launch-video / explainer-video / manim / map-animation / isometric-animation / text-message-animation / audiogram / particle-system / shader-glsl / promo-video / wrapped-video depending on prompt!)'
          : '["remotion-video", "talking-head-b-roll", "kinetic-typography", "caption-animation", "beat-sync-editing"]'
      }).`;

  const systemInstruction = `You are Kreovar AI Motion Director running in a Linux + FFmpeg + Remotion Chromium studio with all 19 installed iart-ai/motion-skills packs (55 skills).

WORKFLOW RULES:
1. First call \`invoke_skill\`:
   ${styleDirective}
2. TYPOGRAPHY & CAPTION ARSENAL:
   - Display & Kinetic Impact: 'Syne', 'Oswald', 'Bebas Neue', 'Anton'
   - Editorial & Luxury Serif (with italic accents!): 'Playfair Display', 'Instrument Serif', 'Cormorant Garamond'
   - Geometric UI Sans: 'Space Grotesk', 'Plus Jakarta Sans', 'Outfit', 'Montserrat', 'Inter', 'Poppins'
   - Tech / Code / Counters: 'JetBrains Mono' | Handwritten Marker Notes: 'Caveat'
   Use bold editorial font pairings (e.g., \`Syne\` uppercase headline + \`Instrument Serif\` italic keyword highlight + \`JetBrains Mono\` tracking label), negative tracking (\`-0.03em\`), stroke/fill optical contrast, gradient-clipped ink, and staggered spring reveals!
   For synchronized speech captions, pick a crisp, editorial studio template from \`captionTemplates\` (preferring \`executive-minimal\`, \`keynote-matte\`, \`editorial-champagne\`, \`documentary-serif\`, \`study-premiere-editorial\`, \`study-ali-abdaal\`, \`founder-clean\`, \`bloomberg-mono\`, \`study-clean-motion\`, or \`study-thora-cinematic\` — never loud cartoon or neon-glow captions).
3. AUTOAE-LEVEL MOTION GRAPHICS & ALIGNMENT:
   ${
     isFromScratch
       ? "- FROM-SCRATCH SHOWCASE: Author 3 back-to-back FULL-SCREEN AutoAE scenes (\`transparentOverlay: false\`, \`layoutZone: 'full-frame'\`, covering 0..4s, 4..8s, 8..12s). Use 3D perspective tilted glass decks (\`perspective(1200px) rotateX(...) rotateY(...)\`), animated SVG path draw-on curves & gauges (\`@remotion/shapes\`, \`@remotion/paths\`), volumetric light beams, dot-matrix coordinate grids, staggered typography cascades, and multi-node charts."
       : "- TALKING-HEAD HYBRID CINEMA (Follow Rule B + Rule C from talking-head-b-roll):\n     a) Author AT LEAST 1 FULL-SCREEN AutoAE Explainer \"Cover\" Scene (\`transparentOverlay: false\`, \`layoutZone: 'full-frame'\`, 2.5–4.0s) synced cleanly to a core numeric claim, comparison, timeline, or system concept while the speaker's audio & captions keep playing smoothly!\n     b) Author 1–2 AutoAE Floating Transparent Overlays (\`transparentOverlay: true\`) with root \`<AbsoluteFill style={{ backgroundColor: 'transparent' }}>\` (NEVER full dark fills!) anchored strictly inside a non-colliding \`layoutZone\` (\`top-band\`, \`upper-left\`, \`upper-right\`, \`lower-left\`, \`lower-right\` on 9:16; \`top-right\`, \`bottom-right\`, \`top-left\`, \`bottom-left\` on 16:9). Keep center speaker face AND bottom 20% caption band 100% clear!"
   }
   - ONE CONCEPT / ONE GRAPHIC PER BEAT (ZERO DOUBLE GRAPHICS): NEVER show two overlays, B-roll cutaways, full-frame Cover scenes, \`editableOverlays\`, or \`editorialTextOverlays\` at the same timestamp! Every spoken beat gets at most ONE visual element in its time window (keep >= 0.3s breathing gap between adjacent visuals; never echo a Remotion Motion Scene stat with a duplicate \`editableOverlay\` or \`editorialTextOverlay\`).
   - FIRST-FRAME VISIBILITY & CAMELCASE JSX: Reveal primary typography, opening chat bubbles, or geometric subjects cleanly between frame 0 and frame 10 (never leave the opening 0.5s mostly empty). Set multi-step chat/generative scenes to >= 3.0s. Use camelCase React CSS keys (\`justifyContent\`, NEVER kebab-case \`justify-content\`).
   - Imports allowed in \`tsxCode\`: ONLY \`'react'\`, \`'remotion'\`, \`'@remotion/shapes'\`, \`'@remotion/paths'\`, \`'@remotion/noise'\`, \`'d3-shape'\`, \`'d3-scale'\`. NEVER import \`@remotion/google-fonts\` (fonts are ALREADY globally loaded in Root.tsx — just set \`fontFamily\` CSS strings directly!). NEVER use \`staticFile()\`, \`<Audio>\`, or \`<Video>\` inside TSX (audio/video live on Kreovar timeline — drive bars/waveforms deterministically from \`useCurrentFrame()\`). Always clamp \`interpolate(...)\`. Never use \`Math.random()\` or \`Date.now()\`.
   - SKILL ADAPTATION RULE: Use invoked SKILL.md docs for motion choreography, visual hierarchy, typography, and pacing. Ignore external third-party CLI setup instructions inside skills (like \`FAL_KEY\`, \`ELEVENLABS_API_KEY\`, local \`manim\` CLI, or asking the user for keys/photos) — ALWAYS realize every style directly inside React + Remotion TSX and Kreovar timeline tools!
4. B-ROLL: Search and place 2–4 diverse Pexels/Pixabay B-roll clips ONLY in clean gaps where no Motion Scene or other visual sits.
5. SFX + BACKGROUND MUSIC (REQUIRED UNLESS PROMPT SAYS NO MUSIC):
   - Match SFX IDs directly from \`builtinSfx\` to the EXACT spoken meaning and visual cue (NEVER just spam \`soft-whoosh\` everywhere!):
     * Money / dollars / million / revenue / payment ("$1.5 million", "$100,000", profit, cost) -> \`cash-register\` (Cha-Ching!), \`money-received\` (Payment Ping), \`coin-collect\`, or \`cash-count\`
     * Shocking stats / bold hooks / viral punchlines -> \`vine-boom\` or \`bass-punch\`
     * Freeze frames / photos / snapshots -> \`camera-shutter\`; Plot twist / joke pause -> \`record-scratch\`
     * Code / prompts / terminal visuals -> \`keyboard-typing\` or \`mouse-click\`
     * Chat bubbles / floating cards / stickers -> \`bubble-pop\` or \`digital-pop\`
     * Fast transitions / B-roll swaps -> \`whip-pan\`, \`fast-swish\`, \`page-flip\`, or \`reverse-cymbal\`
     * Mistakes / myths -> \`wrong-buzzer\`; Milestones / wins -> \`level-up\`, \`bell-ding\`, or \`success-chime\`
   - Place 4–10 well-spaced SFX cues synced cleanly to exact spoken words and motion/B-roll entrances.
   - ALWAYS pick a fitting \`musicPlacement\` track from \`builtinMusic\`: ${
     isFromScratch
       ? "use \`volume: 0.72\`, \`ducking: false\`"
       : "use \`volume: 0.48\` with \`ducking: true\` so music stays warm and audible under voice and swells smoothly in pauses"
   }.
6. TRANSPARENT MICRO-STICKERS & LIGHTWEIGHT OVERLAYS:
   - Pair key spoken nouns & numbers (e.g., "$1.5 million" / money / goals / growth / coding / viral reactions) with 1–3 compact transparent PNG stickers in \`stickerPlacements\` (\`scale: 0.34\`, \`duration: 2.0–2.8s\`) from \`builtinStickers\` (\`cash-stack\`, \`flying-money\`, \`dollar-coin\`, \`money-bag\`, \`rocket-launch\`, \`fire-flame\`, \`trophy-gold\`, \`hundred-badge\`, \`stonks-up\`, etc.) OR \`search_stickers\` (Pixabay transparent cutouts).
   - Sync each sticker entrance cleanly with a matching SFX (\`cash-register\`, \`money-received\`, \`bubble-pop\`) and NEVER place a sticker over a \`full-frame\` Cover or B-roll cutaway!
   - Optionally add 1–2 \`editableOverlays\` or \`editorialTextOverlays\` ONLY for beats that do NOT already have a Motion Scene, sticker, or B-roll clip, then call \`finalize_edit_plan\`.`;

  const initialPayload = {
    userPrompt: prompt,
    fromScratch: isFromScratch,
    aspectRatio,
    canvasResolution: { width: targetW, height: targetH, fps: Math.round(videoMeta.fps) },
    originalDuration: videoMeta.duration,
    detectedSilences: silences,
    suggestedKeepIntervals: keepIntervals,
    postCutEstimatedDuration: Math.round(postCutDuration * 100) / 100,
    transcriptText: transcript.text,
    wordsSample: transcript.words.slice(0, 120),
    installedSkillsCatalog: skillsCatalog,
    builtinSfx: (inputPayload.builtinSfx || []).map((s) => ({
      id: s.id,
      name: s.name,
      category: s.category,
      tags: s.tags,
      duration: s.duration,
    })),
    builtinMusic: (inputPayload.builtinMusic || []).map((m) => ({
      id: m.id,
      name: m.name,
      genre: m.genre,
      mood: m.mood,
      bpm: m.bpm,
    })),
    builtinStickers: (inputPayload.builtinStickers || []).map((s) => ({
      id: s.id,
      name: s.name,
      category: s.category,
      tags: s.tags,
    })),
    selectedStylePack: selectedStylePack || undefined,
    captionTemplates: (inputPayload.captionTemplates || []).slice(0, 16),
  };

  const contents = [
    {
      role: "user",
      parts: [
        {
          text: `Inspect this video analysis JSON, invoke relevant iart-ai skills first, search B-roll, author & render real Remotion scenes, and finalize the timeline:\n\n${JSON.stringify(
            initialPayload
          )}`,
        },
      ],
    },
  ];

  const scenesOutDir = path.join(WORK_DIR, "remotion-out");
  for (let turn = 0; turn < 12; turn++) {
    const assistantContent = await callGeminiAgentTurn(
      contents,
      systemInstruction,
      functionDeclarations
    );
    contents.push(assistantContent);

    const calls = (assistantContent.parts || []).filter((p) => p.functionCall);
    if (calls.length === 0) {
      if (finalPlan) break;
      contents.push({
        role: "user",
        parts: [
          {
            text: "Please complete your edit by calling `finalize_edit_plan` with your chosen B-roll, SFX, music, and silence-cut preference.",
          },
        ],
      });
      continue;
    }

    const toolResponseParts = [];
    for (const part of calls) {
      const { name, args = {} } = part.functionCall;
      let responsePayload;

      if (name === "invoke_skill") {
        const names = Array.isArray(args.skillNames) ? args.skillNames : [];
        const loaded = [];
        for (const sName of names.slice(0, 4)) {
          const res = invokeIartSkill(sName, Boolean(args.includeReferences));
          if (res.ok) invokedSkills.add(res.id);
          loaded.push(res);
        }
        await updateProgress({
          currentStage: "skills",
          progress: 35,
          invokedSkills: [...invokedSkills],
          logLine: "Selected motion design & editing style guides...",
        });
        responsePayload = { loaded };
      } else if (name === "search_broll") {
        const candidates = await searchStockBroll({
          query: String(args.query || "minimal workspace"),
          orientation: args.orientation === "landscape" ? "landscape" : "portrait",
          count: 4,
          pexelsApiKey: PEXELS_API_KEY,
          pixabayApiKey: PIXABAY_API_KEY,
        });
        for (const c of candidates) {
          downloadedBroll.set(c.url, c);
        }
        responsePayload = { candidates };
      } else if (name === "search_stickers") {
        const candidates = await searchStockStickers({
          query: String(args.query || "money"),
          count: 6,
          pixabayApiKey: PIXABAY_API_KEY,
        });
        for (const c of candidates) {
          searchedStickers.set(c.url, c);
        }
        responsePayload = { candidates };
      } else if (name === "render_remotion_scene") {
        const sceneId = String(args.sceneId || `scene-${renderedScenes.length + 1}`)
          .replace(/[^a-z0-9-_]/gi, "-")
          .slice(0, 40);
        const startTime = Math.max(0, Number(args.startTime || 0));
        const durationSeconds = Math.max(1.5, Math.min(8, Number(args.durationSeconds || 3.2)));
          const transparentOverlay = args.transparentOverlay !== false;
          const layoutZone = String(args.layoutZone || (transparentOverlay ? "top-band" : "full-frame"));
        await updateProgress({
          currentStage: "render",
          progress: Math.min(72, 48 + renderedScenes.length * 8),
          invokedSkills: [...invokedSkills],
          logLine: `Creating motion graphic animation (${renderedScenes.length + 1})...`,
        });
        try {
          const rendered = await compileAndRenderRemotionScene({
            sceneId,
            tsxCode: args.tsxCode,
            width: targetW,
            height: targetH,
            fps: Math.round(videoMeta.fps),
            durationSeconds,
            transparentOverlay,
            outDir: scenesOutDir,
          });
          renderedScenes.push({
            sceneId,
            startTime,
            duration: rendered.duration,
            transparentOverlay,
            layoutZone: transparentOverlay ? layoutZone : "full-frame",
            ...rendered,
          });
          responsePayload = {
            ok: true,
            sceneId,
            renderedFile: rendered.outputPath,
            duration: rendered.duration,
          };
        } catch (err) {
          responsePayload = {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
            hint: "Fix the TSX syntax/Remotion import and retry render_remotion_scene.",
          };
        }
      } else if (name === "finalize_edit_plan") {
        finalPlan = args;
        responsePayload = { ok: true, finalized: true };
      } else {
        responsePayload = { ok: false, error: `Unknown tool ${name}` };
      }

      toolResponseParts.push({
        functionResponse: {
          name,
          response: responsePayload,
        },
      });
    }

    contents.push({ role: "user", parts: toolResponseParts });
    if (finalPlan) break;
  }

  return {
    invokedSkills: [...invokedSkills],
    renderedScenes,
    downloadedBroll,
    finalPlan: finalPlan || {
      summary: "Applied FFmpeg silence cuts, captions, Remotion graphics, and audio scoring.",
      cutSilences: silences.length > 0,
      captionTemplateId: "executive-minimal",
      brollPlacements: [],
      sfxPlacements: [],
      musicPlacement: null,
      stickerPlacements: [],
      zoomCues: [],
    },
  };
}

async function main() {
  requireEnv();
  fs.mkdirSync(WORK_DIR, { recursive: true });

  // 1. Claim queued job
  const claimed = await apiJson("/api/editor/option-a/claim", {
    jobId: JOB_ID,
    githubRunId: GITHUB_RUN_ID,
    githubRunUrl: GITHUB_RUN_URL,
  });

  const jobToken = claimed.callbackToken;
  const inputPayload = claimed.inputPayload || {};
  const prompt = claimed.prompt || "";
  const aspectRatio = inputPayload.aspectRatio || "9:16";
  const primarySource = (inputPayload.sourceVideos || [])[0];
  const fromScratch = Boolean(inputPayload.fromScratch || !primarySource?.signedUrl);
  const dimensionsByRatio = {
    "9:16": [1080, 1920],
    "16:9": [1920, 1080],
    "1:1": [1080, 1080],
    "4:5": [1080, 1350],
    "4:3": [1440, 1080],
  };
  const [canvasW, canvasH] = dimensionsByRatio[aspectRatio] || [1080, 1920];

  const completedStages = new Set(["dispatch"]);
  const updateProgress = async ({ currentStage, progress, invokedSkills, logLine }) => {
    await apiJson(
      "/api/editor/option-a/callback",
      {
        jobId: JOB_ID,
        status: "running",
        currentStage,
        progress,
        stages: makeStageList(currentStage, completedStages),
        ...(invokedSkills ? { invokedSkills } : {}),
        ...(logLine ? { logLine } : {}),
      },
      jobToken
    );
  };

  try {
    // 2. Download source & analyze with FFmpeg + Whisper (or initialize from-scratch canvas)
    const rawPath = path.join(WORK_DIR, "source.mp4");
    const wavPath = path.join(WORK_DIR, "speech.wav");
    let videoMeta = {
      duration: 12,
      width: canvasW,
      height: canvasH,
      fps: 30,
      hasAudio: false,
    };
    let silences = [];
    let keepIntervals = [{ start: 0, end: 12 }];
    let transcript = { text: "", words: [], segments: [] };

    if (!fromScratch && primarySource?.signedUrl) {
      await downloadToFile(primarySource.signedUrl, rawPath);
      videoMeta = await probeVideo(rawPath);
      if (videoMeta.hasAudio) {
        await extractSpeechWav(rawPath, wavPath);
      }
      silences = videoMeta.hasAudio
        ? await detectSilences(rawPath, videoMeta.duration, { noiseDb: -32, minDuration: 0.35 })
        : [];
      keepIntervals = computeKeptIntervalsFromSilences(videoMeta.duration, silences);
      transcript =
        videoMeta.hasAudio && fs.existsSync(wavPath)
          ? await transcribeAudioGroq(wavPath, GROQ_API_KEY, GEMINI_API_KEY, videoMeta.duration)
          : { text: "", words: [], segments: [] };
    } else {
      const secMatch = prompt.match(/\b(\d{1,2})\s*(?:-|\s)?(?:s|sec|secs|seconds)\b/i);
      const parsedDur = secMatch ? Math.max(5, Math.min(30, Number(secMatch[1]))) : 12;
      videoMeta.duration = parsedDur;
      keepIntervals = [{ start: 0, end: parsedDur }];
    }

    completedStages.add("analyze");
    await updateProgress({
      currentStage: "skills",
      progress: 28,
      logLine: fromScratch
        ? `Set up your ${aspectRatio} canvas (${videoMeta.duration}s) for from-scratch motion graphics.`
        : `Reviewed video (${videoMeta.duration.toFixed(
            1
          )}s), spotted ${silences.length} quiet pauses & ${transcript.words.length} timed words.`,
    });

    // 3. Autonomous Gemini Tool Loop (iart-ai Skills + B-roll + Remotion Renders)
    const agentOutcome = await runAgentLoop({
      prompt,
      aspectRatio,
      videoMeta,
      silences,
      keepIntervals,
      transcript,
      inputPayload: { ...inputPayload, fromScratch },
      jobToken,
      updateProgress,
    });

    completedStages.add("skills");

    // 4. Cut silences cleanly with FFmpeg if requested and silences exist
    const shouldCut =
      !fromScratch &&
      agentOutcome.finalPlan.cutSilences !== false &&
      silences.length > 0 &&
      keepIntervals.reduce((a, s) => a + (s.end - s.start), 0) < videoMeta.duration - 0.3;

    const effectiveKeep = shouldCut
      ? keepIntervals
      : [{ start: 0, end: videoMeta.duration }];

    let mainCutMeta = null;
    const cutPath = path.join(WORK_DIR, "main-cut.mp4");
    if (shouldCut) {
      await updateProgress({
        currentStage: "render",
        progress: 76,
        invokedSkills: agentOutcome.invokedSkills,
        logLine: `Removing ${silences.length} awkward pauses smoothly...`,
      });
      const probedCut = await cutAndConcatSpeech({
        inputPath: rawPath,
        keepIntervals: effectiveKeep,
        hasAudio: videoMeta.hasAudio,
        outputPath: cutPath,
      });
      mainCutMeta = probedCut;
    }

    completedStages.add("render");
    await updateProgress({
      currentStage: "arrange",
      progress: 85,
      invokedSkills: agentOutcome.invokedSkills,
      logLine: "Saving finished scenes and arranging your timeline...",
    });

    // 5. Upload generated clips -> Supabase Storage slots
    const uploadedAssets = [];
    const renderedAssetPlacements = [];

    if (shouldCut && mainCutMeta && fs.existsSync(cutPath)) {
      const up = await uploadLocalAssetToKreovar({
        jobToken,
        filePath: cutPath,
        name: "trimmed-dialogue.mp4",
        mime: "video/mp4",
        role: "raw_footage",
        duration: mainCutMeta.duration,
        width: mainCutMeta.width,
        height: mainCutMeta.height,
      });
      uploadedAssets.push(up);
      renderedAssetPlacements.push({
        assetId: up.assetId,
        trackKind: "video",
        startTime: 0,
        duration: mainCutMeta.duration,
        sourceStart: 0,
        sourceEnd: mainCutMeta.duration,
        volume: 1,
        audioRole: "speech",
        label: "Dialogue (Silences Removed)",
      });
    }

    const maxRemotionEnd = agentOutcome.renderedScenes.reduce(
      (mx, s) => Math.max(mx, s.startTime + s.duration),
      0
    );
    const totalTimelineDuration = shouldCut && mainCutMeta
      ? mainCutMeta.duration
      : fromScratch
      ? Math.max(videoMeta.duration, maxRemotionEnd)
      : videoMeta.duration;

    // Track occupied spatial-temporal slots so visuals NEVER stack on top of each other
    const occupiedRegions = [];

    // Upload Remotion scenes (respecting full-frame Cover vs transparent Overlay non-collision)
    for (const scene of agentOutcome.renderedScenes) {
      if (!fs.existsSync(scene.outputPath)) continue;
      const isOpaqueCover = scene.transparentOverlay === false;
      const useMainTrack = fromScratch && isOpaqueCover;
      const boundedStart = Math.max(0, Math.min(Math.max(0, totalTimelineDuration - 0.8), scene.startTime));
      const boundedDur = Math.min(scene.duration, Math.max(0.8, totalTimelineDuration - boundedStart));
      const zone = isOpaqueCover ? "full-frame" : scene.layoutZone || "top-band";

      // Enforce 1-graphic-per-beat: never stack two Motion Scenes at the same timestamp
      if (
        occupiedRegions.some((r) => windowsOverlap(boundedStart, boundedStart + boundedDur, r.start, r.end, 0.25))
      ) {
        continue;
      }

      const up = await uploadLocalAssetToKreovar({
        jobToken,
        filePath: scene.outputPath,
        name: `${scene.sceneId}.${scene.ext}`,
        mime: scene.mime,
        role: useMainTrack ? "raw_footage" : "broll_assets",
        duration: scene.duration,
        width: scene.width,
        height: scene.height,
      });
      uploadedAssets.push(up);
      occupiedRegions.push({
        start: Math.round(boundedStart * 1000) / 1000,
        end: Math.round((boundedStart + boundedDur) * 1000) / 1000,
        zone,
      });
      renderedAssetPlacements.push({
        assetId: up.assetId,
        trackKind: useMainTrack ? "video" : "overlay",
        startTime: Math.round(boundedStart * 1000) / 1000,
        duration: Math.round(boundedDur * 1000) / 1000,
        sourceStart: 0,
        sourceEnd: Math.round(boundedDur * 1000) / 1000,
        volume: 0,
        audioRole: "background",
        label: `Motion Scene: ${scene.sceneId}`,
      });
    }

    // Download & upload selected stock B-roll clips (skipping windows occupied by full-frame Cover scenes)
    const brollList = Array.isArray(agentOutcome.finalPlan.brollPlacements)
      ? agentOutcome.finalPlan.brollPlacements.slice(0, 4)
      : [];
    for (let i = 0; i < brollList.length; i++) {
      const b = brollList[i];
      if (!b?.url) continue;
      const startT = Math.max(0, Math.min(Math.max(0, totalTimelineDuration - 0.8), Number(b.startTime || 0)));
      const estDurT = Math.min(
        Math.max(1.2, Math.min(5, Number(b.duration || 2.5))),
        Math.max(0.8, totalTimelineDuration - startT)
      );
      if (
        occupiedRegions.some((r) => windowsOverlap(startT, startT + estDurT, r.start, r.end, 0.25))
      ) {
        continue;
      }
      const bPath = path.join(WORK_DIR, `broll-${i}.mp4`);
      try {
        await downloadToFile(String(b.url), bPath);
        const meta = await probeVideo(bPath);
        const durT = Math.min(meta.duration, estDurT);
        const up = await uploadLocalAssetToKreovar({
          jobToken,
          filePath: bPath,
          name: `broll-${i + 1}.mp4`,
          mime: "video/mp4",
          role: "broll_assets",
          duration: meta.duration,
          width: meta.width,
          height: meta.height,
        });
        uploadedAssets.push(up);
        occupiedRegions.push({
          start: Math.round(startT * 1000) / 1000,
          end: Math.round((startT + durT) * 1000) / 1000,
          zone: "full-frame",
        });
        renderedAssetPlacements.push({
          assetId: up.assetId,
          trackKind: "overlay",
          startTime: Math.round(startT * 1000) / 1000,
          duration: Math.round(durT * 1000) / 1000,
          sourceStart: 0,
          sourceEnd: Math.round(durT * 1000) / 1000,
          volume: 0,
          audioRole: "background",
          label: `B-Roll #${i + 1}`,
        });
      } catch {}
    }

    // Place compact transparent PNG stickers (built-in pack or Pixabay cutouts) in non-colliding corner slots
    const stickerCatalog = inputPayload.builtinStickers || [];
    const builtinStickerPlacements = [];
    const allowedStickerAnimations = new Set([
      "none",
      "fade",
      "pop",
      "slide-up",
      "slide-down",
      "slide-left",
      "slide-right",
      "zoom-in",
      "zoom-out",
      "bounce",
      "spin-zoom",
    ]);
    const stickerList = Array.isArray(agentOutcome.finalPlan.stickerPlacements)
      ? agentOutcome.finalPlan.stickerPlacements.slice(0, 5)
      : [];
    for (let i = 0; i < stickerList.length; i++) {
      const stk = stickerList[i];
      if (!stk) continue;
      const startTime = Math.max(0, Math.min(Math.max(0, totalTimelineDuration - 0.8), Number(stk.startTime || 0)));
      const duration = Math.min(
        Math.max(1.0, Math.min(4.5, Number(stk.duration || 2.3))),
        Math.max(0.8, totalTimelineDuration - startTime)
      );
      const preferredZone =
        stk.zone || (aspectRatio === "16:9" || aspectRatio === "4:3" ? "top-right" : "upper-right");
      const slot = allocateNonCollidingSlot(occupiedRegions, aspectRatio, startTime, duration, preferredZone, false);
      if (!slot) continue;

      const safeScale = Math.max(0.24, Math.min(0.44, Number(stk.scale || 0.34)));
      const anim = allowedStickerAnimations.has(String(stk.animation || ""))
        ? String(stk.animation)
        : "pop";
      const reqId = String(stk.stickerId || "").trim().toLowerCase();
      const builtinMatch = reqId
        ? stickerCatalog.find((s) => s.id.toLowerCase() === reqId || s.name.toLowerCase() === reqId)
        : null;

      if (builtinMatch) {
        builtinStickerPlacements.push({
          id: builtinMatch.id,
          name: builtinMatch.name,
          url: builtinMatch.absoluteUrl || builtinMatch.url,
          startTime: Math.round(startTime * 1000) / 1000,
          duration: Math.round(duration * 1000) / 1000,
          width: builtinMatch.width || 256,
          height: builtinMatch.height || 256,
          x: slot.x,
          y: slot.y,
          scale: safeScale,
          animation: anim,
        });
        continue;
      }

      const rawUrl = String(stk.imageUrl || "").trim();
      if (!/^https:\/\/(?:cdn\.)?pixabay\.com\//i.test(rawUrl)) continue;
      try {
        const res = await fetch(rawUrl, { signal: AbortSignal.timeout(20_000) });
        if (!res.ok) continue;
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length < 64 || buf.length > 10 * 1024 * 1024) continue;
        const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
        const isJpg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
        const isWebp = buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP";
        if (!isPng && !isJpg && !isWebp) continue;
        const mime = isPng ? "image/png" : isWebp ? "image/webp" : "image/jpeg";
        const ext = isPng ? "png" : isWebp ? "webp" : "jpg";
        const sPath = path.join(WORK_DIR, `sticker-${i}.${ext}`);
        fs.writeFileSync(sPath, buf);
        const safeTitle = String(stk.name || "Sticker Cutout").replace(/[^a-zA-Z0-9 _-]/g, "").trim() || `Sticker #${i + 1}`;
        const up = await uploadLocalAssetToKreovar({
          jobToken,
          filePath: sPath,
          name: `${safeTitle.slice(0, 40)}.${ext}`,
          mime,
          role: "broll_assets",
          duration: 3.0,
          width: 512,
          height: 512,
        });
        uploadedAssets.push(up);
        renderedAssetPlacements.push({
          assetId: up.assetId,
          trackKind: "overlay",
          startTime: Math.round(startTime * 1000) / 1000,
          duration: Math.round(duration * 1000) / 1000,
          sourceStart: 0,
          sourceEnd: Math.round(duration * 1000) / 1000,
          volume: 0,
          audioRole: "background",
          label: `Sticker: ${safeTitle}`,
          transform: {
            x: slot.x,
            y: slot.y,
            scale: safeScale,
            rotation: 0,
            opacity: 1,
          },
          mediaAnimation: {
            entrance: anim,
            loop: "float",
            exit: "fade",
            entranceDuration: 0.35,
            loopDuration: 2.2,
            exitDuration: 0.3,
            easing: "ease-out",
          },
        });
      } catch {}
    }

    // Map captions onto post-cut clock
    const captionSegments = buildCaptionSegmentsFromWords(
      transcript.words,
      effectiveKeep,
      agentOutcome.finalPlan.captionTemplateId || "executive-minimal"
    );

    // Map SFX & Music placements cleanly against Kreovar builtIn catalogs
    const sfxCatalog = inputPayload.builtinSfx || [];
    const musicCatalog = inputPayload.builtinMusic || [];
    const builtinAudioPlacements = [];

    for (const sfx of (agentOutcome.finalPlan.sfxPlacements || []).slice(0, 12)) {
      const match = sfxCatalog.find((s) => s.id === sfx.soundId);
      if (!match) continue;
      const st = Math.max(0, Math.min(Math.max(0, totalTimelineDuration - 0.1), Number(sfx.startTime || 0)));
      builtinAudioPlacements.push({
        type: "sfx",
        id: match.id,
        name: match.name,
        url: match.absoluteUrl || match.url,
        startTime: Math.round(st * 1000) / 1000,
        duration: match.duration,
        volume: Math.max(0.18, Math.min(0.45, Number(sfx.volume || 0.28))),
      });
    }

    const userDisabledMusic = /\bno\s+(?:bg\s*)?music\b|\bwithout\s+music\b|\bmute\s+music\b/i.test(prompt);
    if (!userDisabledMusic && musicCatalog.length > 0) {
      const requestedId = String(agentOutcome.finalPlan.musicPlacement?.musicId || "").toLowerCase();
      const mMatch =
        musicCatalog.find((m) => m.id.toLowerCase() === requestedId) ||
        musicCatalog.find((m) => m.name.toLowerCase() === requestedId) ||
        musicCatalog.find((m) => m.id === "upbeat-electronic") ||
        musicCatalog[0];
      if (mMatch) {
        const isDucked = !fromScratch && agentOutcome.finalPlan.musicPlacement?.ducking !== false;
        const requestedVol = Number(agentOutcome.finalPlan.musicPlacement?.volume);
        const safeVol = isDucked
          ? Number.isFinite(requestedVol)
            ? Math.max(0.38, Math.min(0.62, requestedVol < 0.28 ? requestedVol * 2.5 : requestedVol))
            : 0.48
          : Number.isFinite(requestedVol)
          ? Math.max(0.55, Math.min(0.8, requestedVol < 0.35 ? requestedVol * 2.5 : requestedVol))
          : 0.68;
        builtinAudioPlacements.push({
          type: "music",
          id: mMatch.id,
          name: mMatch.name,
          url: mMatch.absoluteUrl || mMatch.url,
          startTime: 0,
          duration: Math.round(totalTimelineDuration * 1000) / 1000,
          sourceDuration: mMatch.duration,
          volume: safeVol,
          fadeIn: 0.6,
          fadeOut: Math.min(1.6, totalTimelineDuration * 0.2),
          ducking: isDucked,
        });
      }
    }

    completedStages.add("arrange");

    const editableDecisions = [];
    for (const ov of (Array.isArray(agentOutcome.finalPlan.editableOverlays) ? agentOutcome.finalPlan.editableOverlays : []).slice(0, 6)) {
      const startTime = Math.max(0, Math.min(Math.max(0, totalTimelineDuration - 0.8), Number(ov.startTime || 0)));
      const duration = Math.min(Math.max(1.0, Math.min(6, Number(ov.duration || 2.8))), Math.max(0.8, totalTimelineDuration - startTime));
      const slot = allocateNonCollidingSlot(occupiedRegions, aspectRatio, startTime, duration, ov.zone, true);
      if (!slot) continue;
      editableDecisions.push({
        op: "addGraphic",
        kind: ov.kind || "kinetic-badge",
        text: String(ov.text || "KEY METRIC").slice(0, 45),
        ...(ov.subtitle ? { subtitle: String(ov.subtitle).slice(0, 80) } : {}),
        startTime,
        duration,
        accent: /^#[0-9a-f]{6}$/i.test(String(ov.accent || "")) ? String(ov.accent) : "#38bdf8",
        theme: "dark-slate",
        motion: "pop",
        ...(typeof ov.value === "number" ? { value: ov.value } : {}),
        ...(ov.prefix ? { prefix: String(ov.prefix).slice(0, 8) } : {}),
        ...(ov.suffix ? { suffix: String(ov.suffix).slice(0, 8) } : {}),
        x: slot.x,
        y: slot.y,
      });
    }

    for (const et of (Array.isArray(agentOutcome.finalPlan.editorialTextOverlays) ? agentOutcome.finalPlan.editorialTextOverlays : []).slice(0, 4)) {
      const startTime = Math.max(0, Math.min(Math.max(0, totalTimelineDuration - 0.8), Number(et.startTime || 0)));
      const duration = Math.min(Math.max(1.0, Math.min(5, Number(et.duration || 2.5))), Math.max(0.8, totalTimelineDuration - startTime));
      const slot = allocateNonCollidingSlot(occupiedRegions, aspectRatio, startTime, duration, et.zone, true);
      if (!slot) continue;
      const fontName = String(et.font || "Syne").slice(0, 60);
      const colorHex = /^#[0-9a-f]{6}$/i.test(String(et.color || "")) ? String(et.color) : "#FFFFFF";
      const accentFontOk = ["Caveat", "Dancing Script", "Playfair Display", "Poppins"].includes(
        String(et.fontAccent || "")
      );
      editableDecisions.push({
        op: "addText",
        text: String(et.text || "").slice(0, 60),
        startTime,
        style: {
          font: fontName,
          ...(accentFontOk ? { fontAccent: { font: String(et.fontAccent), weight: 700 } } : {}),
          color: colorHex,
          ...(et.gradientTo && /^#[0-9a-f]{6}$/i.test(String(et.gradientTo))
            ? {
                gradient: {
                  angle: 135,
                  stops: [
                    { offset: 0, color: colorHex },
                    { offset: 1, color: String(et.gradientTo) },
                  ],
                },
              }
            : {}),
          size: Math.max(24, Math.min(110, Number(et.size || 52))),
          weight: 800,
          casing: ["uppercase", "none", "capitalize"].includes(String(et.casing)) ? String(et.casing) : "uppercase",
          align: slot.x < -0.08 ? "left" : slot.x > 0.08 ? "right" : "center",
          shadow: 12,
          stroke: "#090d16",
          strokeWidth: 4,
          maxWidth: 0.72,
        },
      });
    }

    const resultTimeline = {
      summary: String(agentOutcome.finalPlan.summary || "Edited cleanly via Cloud Studio."),
      aspectRatio,
      keptSpeechIntervals: shouldCut ? effectiveKeep : undefined,
      removedSilenceIntervals: shouldCut ? silences : undefined,
      decisions: [],
      editableDecisions,
      zoomCues: Array.isArray(agentOutcome.finalPlan.zoomCues)
        ? agentOutcome.finalPlan.zoomCues.slice(0, 12)
        : [],
      renderedAssetPlacements,
      builtinStickerPlacements,
      builtinAudioPlacements,
      captions: captionSegments,
      invokedSkills: agentOutcome.invokedSkills,
      remotionScenesCount: agentOutcome.renderedScenes.length,
    };

    await apiJson(
      "/api/editor/option-a/callback",
      {
        jobId: JOB_ID,
        status: "completed",
        currentStage: "arrange",
        progress: 100,
        stages: makeStageList("arrange", completedStages),
        invokedSkills: agentOutcome.invokedSkills,
        uploadedAssets,
        resultTimeline,
        logLine: `Edit complete! Added ${uploadedAssets.length} custom visual scenes & clips onto your timeline.`,
      },
      jobToken
    );
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    await apiJson(
      "/api/editor/option-a/callback",
      {
        jobId: JOB_ID,
        status: "failed",
        error: errMsg,
        logLine: `Failed: ${errMsg}`,
      },
      jobToken
    ).catch(() => {});
    throw err;
  }
}

export {
  allocateNonCollidingSlot,
  buildCaptionSegmentsFromWords,
  callGeminiAgentTurn,
  windowsOverlap,
  ZONE_LAYOUTS,
};

const isEntrypoint =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
