import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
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
import { searchStockBroll } from "./brollAndAudio.mjs";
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

  return chunks.map((grp) => {
    const startTime = grp[0].start;
    const endTime = Math.max(startTime + 0.35, grp[grp.length - 1].end);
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
              "true for floating lower-thirds / kinetic badges / cards over speaker; false for full-screen opaque explainer scenes",
          },
          tsxCode: {
            type: "STRING",
            description:
              "Complete valid TSX module importing React + Remotion (useCurrentFrame, useVideoConfig, interpolate, spring, AbsoluteFill, Sequence) and exporting default React component `GeneratedScene`.",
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
                x: { type: "NUMBER" },
                y: { type: "NUMBER" },
              },
              required: ["kind", "text", "startTime", "duration"],
            },
          },
        },
        required: ["summary", "cutSilences"],
      },
    },
  ];

  const isFromScratch = Boolean(inputPayload.fromScratch);
  const systemInstruction = `You are Kreovar Option A — an autonomous AI Motion Director running in a real Linux + FFmpeg + Remotion Chromium environment with installed iart-ai/motion-skills modules.

WORKFLOW RULES:
1. First call \`invoke_skill\` for the relevant iart-ai skills (e.g. ${
    isFromScratch
      ? '["remotion-video", "kinetic-typography", "animated-infographic", "chart-animation", "motion-art-direction", "soundtrack"]'
      : '["remotion-video", "talking-head-b-roll", "kinetic-typography", "caption-animation", "beat-sync-editing"]'
  }).
2. ${
    isFromScratch
      ? "FROM-SCRATCH MOTION GRAPHICS PROJECT (NO UPLOADED VIDEO): Author 3 back-to-back full-canvas Remotion scenes via \`render_remotion_scene\` (\`transparentOverlay: false\`, e.g. Hook Scene 0..4s, Metric/Architecture Scene 4..8s, Finale/CTA Scene 8..12s). Use cinematic lighting beams, radial glows, grid coordinates, stacked 3D tilted cards, SVG sparklines/arcs, staggered spring choreography (\`spring\`, clamped \`interpolate\`), bold paired typography, and dramatic scale!"
      : "Never use cheap uniform boxes for motion graphics! Author rich, spring-driven, staggered React + Remotion scenes via \`render_remotion_scene\` tailored to the ACTUAL words/numbers in the speech transcript:\n   - CRITICAL ALPHA RULE (\`transparentOverlay: true\`): Root \`<AbsoluteFill>\` MUST use \`backgroundColor: 'transparent'\` (NEVER opaque full-screen dark fills!) so the speaker video underneath stays 100% visible.\n   - Build AutoAE-level floating overlays: 3D perspective tilted frosted glass stat cards with rim glow, animated SVG sparklines & radial gauges, kinetic staggered headline callouts, and accented badges placed strictly in top (\`top: 6%\`) or lower-chest (\`bottom: 24%\`) safe bands — keeping center face & bottom captions clear.\n   - Create 2–3 distinct Remotion motion overlays anchored to concrete transcript hooks/numbers, plus 2–4 relevant stock B-roll cutaways (\`search_broll\`), rhythmic zoom punches, SFX on every beat/hit, and ducked music."
  }
   - Use ONLY \`react\` and \`remotion\` imports inside \`tsxCode\`. Always clamp \`interpolate(...)\`. Never use \`Math.random()\` or \`Date.now()\`.
3. Search and select diverse real B-roll via \`search_broll\` matching the prompt/topics when visual footage helps.
4. Select built-in SFX (from \`builtinSfx\`) synchronized right on scene/B-roll entrances, plus matching background music (from \`builtinMusic\`, volume ~0.16${
    isFromScratch ? "" : " with `ducking: true`"
  }).
5. Always include 2–4 \`editableOverlays\` in \`finalize_edit_plan\` (${
    isFromScratch
      ? "e.g. stacked animated title card, live stat counter, progress ring, or kinetic badge cleanly positioned inside the scenes"
      : "interactive metric counters, badges, or split titles tailored to the speech"
  }) so users can customize headlines, numbers, and colors directly in the Kreovar Inspector, then call \`finalize_edit_plan\` to arrange every track onto Kreovar's editable timeline.`;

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
      duration: s.duration,
    })),
    builtinMusic: (inputPayload.builtinMusic || []).map((m) => ({
      id: m.id,
      name: m.name,
      genre: m.genre,
      mood: m.mood,
      bpm: m.bpm,
    })),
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
  for (let turn = 0; turn < 10; turn++) {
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
      } else if (name === "render_remotion_scene") {
        const sceneId = String(args.sceneId || `scene-${renderedScenes.length + 1}`)
          .replace(/[^a-z0-9-_]/gi, "-")
          .slice(0, 40);
        const startTime = Math.max(0, Number(args.startTime || 0));
        const durationSeconds = Math.max(1.5, Math.min(8, Number(args.durationSeconds || 3.2)));
        const transparentOverlay = args.transparentOverlay !== false;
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
      captionTemplateId: "study-clean-motion",
      brollPlacements: [],
      sfxPlacements: [],
      musicPlacement: null,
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

    // Upload Remotion scenes
    for (const scene of agentOutcome.renderedScenes) {
      if (!fs.existsSync(scene.outputPath)) continue;
      const useMainTrack = fromScratch && scene.transparentOverlay === false;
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
      const boundedStart = Math.max(0, Math.min(Math.max(0, totalTimelineDuration - 0.8), scene.startTime));
      const boundedDur = Math.min(scene.duration, Math.max(0.8, totalTimelineDuration - boundedStart));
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

    // Download & upload selected stock B-roll clips
    const brollList = Array.isArray(agentOutcome.finalPlan.brollPlacements)
      ? agentOutcome.finalPlan.brollPlacements.slice(0, 4)
      : [];
    for (let i = 0; i < brollList.length; i++) {
      const b = brollList[i];
      if (!b?.url) continue;
      const bPath = path.join(WORK_DIR, `broll-${i}.mp4`);
      try {
        await downloadToFile(String(b.url), bPath);
        const meta = await probeVideo(bPath);
        const startT = Math.max(0, Math.min(Math.max(0, totalTimelineDuration - 0.8), Number(b.startTime || 0)));
        const durT = Math.min(
          meta.duration,
          Math.max(1.2, Math.min(5, Number(b.duration || 2.5))),
          Math.max(0.8, totalTimelineDuration - startT)
        );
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

    // Map captions onto post-cut clock
    const captionSegments = buildCaptionSegmentsFromWords(
      transcript.words,
      effectiveKeep,
      agentOutcome.finalPlan.captionTemplateId || "study-clean-motion"
    );

    // Map SFX & Music placements cleanly against Kreovar builtIn catalogs
    const sfxCatalog = inputPayload.builtinSfx || [];
    const musicCatalog = inputPayload.builtinMusic || [];
    const builtinAudioPlacements = [];

    for (const sfx of (agentOutcome.finalPlan.sfxPlacements || []).slice(0, 8)) {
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
        volume: Math.max(0.08, Math.min(0.28, Number(sfx.volume || 0.16))),
      });
    }

    if (agentOutcome.finalPlan.musicPlacement?.musicId) {
      const mMatch = musicCatalog.find(
        (m) => m.id === agentOutcome.finalPlan.musicPlacement.musicId
      );
      if (mMatch) {
        builtinAudioPlacements.push({
          type: "music",
          id: mMatch.id,
          name: mMatch.name,
          url: mMatch.absoluteUrl || mMatch.url,
          startTime: 0,
          duration: Math.min(totalTimelineDuration, mMatch.duration),
          volume: Math.max(0.08, Math.min(0.24, Number(agentOutcome.finalPlan.musicPlacement.volume || 0.14))),
          fadeIn: 0.8,
          fadeOut: Math.min(1.8, totalTimelineDuration * 0.2),
          ducking: agentOutcome.finalPlan.musicPlacement.ducking !== false,
        });
      }
    }

    completedStages.add("arrange");

    const editableDecisions = Array.isArray(agentOutcome.finalPlan.editableOverlays)
      ? agentOutcome.finalPlan.editableOverlays.slice(0, 6).map((ov) => ({
          op: "addGraphic",
          kind: ov.kind || "kinetic-badge",
          text: String(ov.text || "KEY METRIC").slice(0, 45),
          ...(ov.subtitle ? { subtitle: String(ov.subtitle).slice(0, 80) } : {}),
          startTime: Math.max(0, Math.min(Math.max(0, totalTimelineDuration - 0.8), Number(ov.startTime || 0))),
          duration: Math.max(1.0, Math.min(8, Number(ov.duration || 2.8))),
          accent: /^#[0-9a-f]{6}$/i.test(String(ov.accent || "")) ? String(ov.accent) : "#38bdf8",
          theme: "dark-slate",
          motion: "pop",
          ...(typeof ov.value === "number" ? { value: ov.value } : {}),
          ...(ov.prefix ? { prefix: String(ov.prefix).slice(0, 8) } : {}),
          ...(ov.suffix ? { suffix: String(ov.suffix).slice(0, 8) } : {}),
          ...(typeof ov.x === "number" ? { x: Math.max(-0.26, Math.min(0.26, ov.x)) } : {}),
          ...(typeof ov.y === "number" ? { y: Math.max(-0.36, Math.min(0.36, ov.y)) } : {}),
        }))
      : [];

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

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
