import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const RUNNER_ROOT = path.resolve(SCRIPT_DIR, "..");
const MAIN_ROOT = path.resolve(RUNNER_ROOT, "..", "kreovar main code");

// Load .env.local cleanly in-memory before importing runOptionA
const envLocalPath = path.join(MAIN_ROOT, ".env.local");
if (fs.existsSync(envLocalPath)) {
  for (const line of fs.readFileSync(envLocalPath, "utf8").split(/\r?\n/)) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m && !process.env[m[1]]) {
      process.env[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
    }
  }
}

const { invokeIartSkill, listInstalledIartSkills } = await import("../src/skillsTool.mjs");
const { compileAndRenderRemotionScene, validateRemotionTsxSafety } = await import(
  "../src/remotionRenderer.mjs"
);
const {
  allocateNonCollidingSlot,
  buildCaptionSegmentsFromWords,
  callGeminiAgentTurn,
  windowsOverlap,
} = await import("../src/runOptionA.mjs");

// 1. Verify all 19 packs & 55 skills cleanly invoke in runner
const lock = JSON.parse(fs.readFileSync(path.join(RUNNER_ROOT, "skills-lock.json"), "utf8"));
const packs = new Map();
for (const [id, info] of Object.entries(lock.skills)) {
  if (!packs.has(info.source)) packs.set(info.source, []);
  packs.get(info.source).push(id);
}
assert.equal(packs.size, 19, `Expected 19 skill packs, got ${packs.size}`);

const catalog = listInstalledIartSkills();
assert.equal(catalog.length, Object.keys(lock.skills).length, "Catalog count must match skills-lock");

for (const [pack, ids] of packs.entries()) {
  for (const id of ids) {
    const res = invokeIartSkill(id, false);
    assert.equal(res.ok, true, `invokeIartSkill failed for ${pack}/${id}`);
    assert.ok(res.instructions.length > 200, `Empty instructions for ${id}`);
  }
}
console.log(`PASS [1/4]: All 19 packs (${catalog.length} skills) invoke cleanly in runner.`);

// 2. Verify strict non-overlapping captions + anti-collision layout engine
const fakeWords = [
  { word: "Wait", start: 0.0, end: 0.25 },
  { word: "watch", start: 0.26, end: 0.5 },
  { word: "this", start: 0.52, end: 0.75 },
  { word: "metric", start: 0.76, end: 1.0 },
  { word: "jump", start: 1.01, end: 1.1 },
  { word: "300%", start: 1.12, end: 1.45 },
];
const segs = buildCaptionSegmentsFromWords(fakeWords, [{ start: 0, end: 5 }], "viral-hinglish-pop");
assert.equal(segs.length, 2);
assert.ok(
  segs[0].startTime + segs[0].duration <= segs[1].startTime - 0.01,
  `Captions overlapped: ${segs[0].startTime + segs[0].duration} > ${segs[1].startTime}`
);

const occupied = [{ start: 2.0, end: 5.0, zone: "full-frame" }];
assert.equal(
  allocateNonCollidingSlot(occupied, "9:16", 2.5, 2.0, "top-band"),
  null,
  "Floating overlay must be blocked during full-frame Cover/B-roll window"
);
const s1 = allocateNonCollidingSlot(occupied, "9:16", 6.0, 2.5, "top-band");
const s2 = allocateNonCollidingSlot(occupied, "9:16", 6.2, 2.5, "top-band");
assert.equal(s1?.id, "top-band");
assert.notEqual(s2?.id, "top-band", "Second concurrent overlay must move to a free non-colliding zone");
assert.equal(
  allocateNonCollidingSlot(occupied, "9:16", 6.4, 2.0, "lower-right", true),
  null,
  "Strict exclusiveWindow=true mode must reject double graphics on any already-occupied beat"
);
assert.ok(!windowsOverlap(0, 1, 1.5, 2.5, 0.15));
console.log("PASS [2/4]: Strict non-overlapping captions & spatial anti-collision allocator verified.");

// 3. Test AI prompt-to-skill invocation + bespoke TSX authoring across ALL 19 packs
if (!process.env.GEMINI_API_KEY) {
  throw new Error("Missing GEMINI_API_KEY in .env.local to test live 19-pack generation.");
}

const ARCHETYPES = [
  { pack: "iart-ai/ad-video-skills", skillHint: "ad-creative-video", prompt: "Create a 4s 9:16 performance hook ad scene with kinetic Anton headline + glass CTA pill" },
  { pack: "iart-ai/b-roll-skills", skillHint: "talking-head-b-roll", prompt: "Create a 3s 9:16 transparent AutoAE floating metric callout card for a talking-head cut" },
  { pack: "iart-ai/data-animation-skills", skillHint: "chart-animation", prompt: "Create a 4s 16:9 animated revenue bar & sparkline chart scene using JetBrains Mono + Syne" },
  { pack: "iart-ai/ecommerce-video-skills", skillHint: "promo-video", prompt: "Create a 4s 9:16 Black Friday price strike-through was $99 now $29 promo scene in Bebas Neue" },
  { pack: "iart-ai/explainer-video-skills", skillHint: "diagram-animation", prompt: "Create a 4s 16:9 animated 3-node architecture diagram with animated SVG path connectors" },
  { pack: "iart-ai/freelance-motion-skills", skillHint: "brand-motion-guidelines", prompt: "Create a 3s 16:9 studio motion-token showcase card displaying easing curve SVG & Space Grotesk" },
  { pack: "iart-ai/generative-illustration-skills", skillHint: "generative-illustration", prompt: "Create a 4s 9:16 poetic ambient SVG motion art composition with Playfair Display italic" },
  { pack: "iart-ai/javascript-animation-skills", skillHint: "javascript-animation", prompt: "Create a 3s 16:9 geometric generative animation built in SVG + spring math" },
  { pack: "iart-ai/kinetic-typography-skills", skillHint: "kinetic-typography", prompt: "Create a 4s 9:16 editorial kinetic typography scene pairing Syne + Instrument Serif italic" },
  { pack: "iart-ai/lower-thirds-skills", skillHint: "lower-thirds", prompt: "Create a 3s 16:9 broadcast glass lower-third strap for Alex Rivera · AI Director" },
  { pack: "iart-ai/manim-skills", skillHint: "manim", prompt: "Create a 4s 16:9 3Blue1Brown-style mathematical sine wave & vector formula animation on #0c0e17" },
  { pack: "iart-ai/map-animation-skills", skillHint: "map-animation", prompt: "Create a 4s 16:9 Vox-style vector route draw-on path map card from NYC to London" },
  { pack: "iart-ai/motion-design-skills", skillHint: "remotion-video", prompt: "Create a 4s 9:16 AutoAE 3D tilted hero card with volumetric light beams & Plus Jakarta Sans" },
  { pack: "iart-ai/talking-head-skills", skillHint: "talking-head", prompt: "Create a 3s 9:16 presenter split-frame spotlight title card with clean editorial typography" },
  { pack: "iart-ai/text-message-video-skills", skillHint: "text-message-animation", prompt: "Create a 4s 9:16 iMessage conversation pop-in chat thread with typing indicator" },
  { pack: "iart-ai/tiktok-video-skills", skillHint: "countdown-video", prompt: "Create a 3s 9:16 vertical 3-2-1 rolling digit countdown bumper in Anton + Neon glow" },
  { pack: "iart-ai/web-animation-skills", skillHint: "glassmorphism", prompt: "Create a 4s 16:9 frosted liquid-glass UI card hover/enter animation with Outfit typography" },
  { pack: "iart-ai/webgl-animation-skills", skillHint: "particle-system", prompt: "Create a 4s 16:9 constellation connected-dot particle network animation using deterministic SVG + noise" },
  { pack: "iart-ai/youtube-video-skills", skillHint: "audiogram", prompt: "Create a 4s 1:1 podcast waveform equalizer bar animation with cover badge and Caveat accent" },
];

const fnDecls = [
  {
    name: "invoke_skill",
    description: "Invoke 1-2 iart-ai skills before writing TSX",
    parameters: {
      type: "OBJECT",
      properties: { skillNames: { type: "ARRAY", items: { type: "STRING" } } },
      required: ["skillNames"],
    },
  },
  {
    name: "submit_scene",
    description: "Submit a valid React+Remotion TSX scene",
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

async function verifyArchetype(item) {
  const sys = `You test kreovar skill pack ${item.pack}.
Step 1: Call \`invoke_skill\` with ["${item.skillHint}"].
Step 2: Immediately call \`submit_scene\` with valid React+Remotion TSX (importing only 'react', 'remotion', optionally '@remotion/shapes', '@remotion/paths', '@remotion/noise') exporting default component \`GeneratedScene\`, using clamped \`interpolate\`, \`spring\`, and loaded Google Fonts like Playfair Display, Instrument Serif, Syne, Anton, Bebas Neue, Space Grotesk, JetBrains Mono, Caveat, Outfit, Plus Jakarta Sans.
IMPORTANT: Adapt any skill's motion/composition ideas directly into React+Remotion TSX — NEVER stop or ask for FAL_KEY, ELEVENLABS_API_KEY, photos, or local CLI tools.`;

  const contents = [
    {
      role: "user",
      parts: [{ text: `${item.prompt}\nCatalog IDs: ${catalog.map((s) => s.id).join(", ")}` }],
    },
  ];
  let invoked = [];
  let submitted = null;

  for (let t = 0; t < 6; t++) {
    const assistant = await callGeminiAgentTurn(contents, sys, fnDecls);
    contents.push(assistant);
    const calls = (assistant.parts || []).filter((p) => p.functionCall);
    if (!calls.length) {
      contents.push({
        role: "user",
        parts: [
          {
            text:
              invoked.length === 0
                ? `Call invoke_skill with ["${item.skillHint}"] first.`
                : "Now call submit_scene with typographyUsed and valid tsxCode.",
          },
        ],
      });
      continue;
    }
    const resps = [];
    for (const c of calls) {
      if (c.functionCall.name === "invoke_skill") {
        const loaded = (c.functionCall.args?.skillNames || []).map((n) => invokeIartSkill(n, false));
        invoked.push(...loaded.filter((r) => r.ok).map((r) => r.id));
        resps.push({ functionResponse: { name: "invoke_skill", response: { loaded } } });
      } else if (c.functionCall.name === "submit_scene") {
        submitted = c.functionCall.args;
        resps.push({ functionResponse: { name: "submit_scene", response: { ok: true } } });
      }
    }
    contents.push({ role: "user", parts: resps });
    if (submitted) break;
  }

  assert.ok(invoked.length >= 1, `${item.pack}: AI did not invoke any skill`);
  assert.ok(submitted?.tsxCode, `${item.pack}: AI did not submit tsxCode`);
  validateRemotionTsxSafety(submitted.tsxCode);
  console.log(`  ✓ ${item.pack} (${invoked.join(",")}) | fonts=[${(submitted.typographyUsed || []).join(", ")}] | ${submitted.tsxCode.length} chars`);
  return { ...item, invoked, submitted };
}

// Run 19 archetypes cleanly in bounded batches of 5
const results = [];
for (let i = 0; i < ARCHETYPES.length; i += 5) {
  const chunk = ARCHETYPES.slice(i, i + 5);
  const settled = await Promise.all(chunk.map(verifyArchetype));
  results.push(...settled);
  console.log(`Verified Gemini 19-pack batch ${Math.min(i + 5, ARCHETYPES.length)}/19`);
}

console.log(`PASS [3/4]: All ${results.length}/19 packs invoked skills & generated safe TSX!`);

// 4. Actually compile & render 5 diverse Remotion scenes via real Chromium + @remotion/renderer
// (Editorial Serif Kinetic, 3D Chart + Mono, Manim Vector Paths, Podcast Audiogram, AutoAE 3D Tilt)
const renderTargets = [
  results.find((r) => r.skillHint === "kinetic-typography"),
  results.find((r) => r.skillHint === "chart-animation"),
  results.find((r) => r.skillHint === "manim"),
  results.find((r) => r.skillHint === "audiogram"),
  results.find((r) => r.skillHint === "remotion-video"),
].filter(Boolean);

const outDir = path.join(RUNNER_ROOT, "work", "verify-19-renders");
fs.mkdirSync(outDir, { recursive: true });
for (const r of renderTargets) {
  const rendered = await compileAndRenderRemotionScene({
    sceneId: `pack-${r.skillHint}`,
    tsxCode: r.submitted.tsxCode,
    width: 720,
    height: 1280,
    fps: 30,
    durationSeconds: 2.0,
    transparentOverlay: false,
    outDir,
  });
  assert.ok(fs.existsSync(rendered.stillPath), `Missing mid still for ${r.skillHint}`);
  assert.ok(fs.existsSync(rendered.outputPath) && fs.statSync(rendered.outputPath).size > 20_000, `Empty MP4 for ${r.skillHint}`);
  console.log(
    `Rendered ${r.skillHint} (${(fs.statSync(rendered.outputPath).size / 1024).toFixed(0)} KB MP4, fonts=${(r.submitted.typographyUsed || []).join("/")})`
  );
}
console.log("PASS [4/4]: 5 multi-pack Remotion MP4s + Google Fonts + vectors compiled & rendered in headless Chromium!");
