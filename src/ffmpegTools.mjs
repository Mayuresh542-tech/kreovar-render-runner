import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export async function runFfmpeg(args, timeoutMs = 240_000) {
  return execFileAsync("ffmpeg", args, {
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
}

export async function runFfprobe(args) {
  return execFileAsync("ffprobe", args, {
    timeout: 60_000,
    maxBuffer: 8 * 1024 * 1024,
  });
}

export async function downloadToFile(url, destPath) {
  const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!res.ok) {
    throw new Error(`Download failed (${res.status}) for ${url.slice(0, 80)}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.writeFileSync(destPath, buf);
  return buf.length;
}

export function sha256File(filePath) {
  const buf = fs.readFileSync(filePath);
  return {
    hash: createHash("sha256").update(buf).digest("hex"),
    size: buf.length,
    buffer: buf,
  };
}

export async function probeVideo(inputPath) {
  const { stdout } = await runFfprobe([
    "-v",
    "quiet",
    "-print_format",
    "json",
    "-show_format",
    "-show_streams",
    inputPath,
  ]);
  const info = JSON.parse(stdout);
  const streams = Array.isArray(info.streams) ? info.streams : [];
  const v = streams.find((s) => s.codec_type === "video");
  const a = streams.find((s) => s.codec_type === "audio");
  let fps = 30;
  if (v?.r_frame_rate && String(v.r_frame_rate).includes("/")) {
    const [num, den] = String(v.r_frame_rate).split("/").map(Number);
    if (den > 0 && num > 0) fps = Math.round((num / den) * 100) / 100;
  }
  const duration = Number(info.format?.duration || v?.duration || 0);
  return {
    duration: Math.max(0.1, duration),
    width: Number(v?.width || 1080),
    height: Number(v?.height || 1920),
    fps: Math.max(15, Math.min(60, fps || 30)),
    hasAudio: Boolean(a),
  };
}

export async function extractSpeechWav(inputPath, wavPath) {
  fs.mkdirSync(path.dirname(wavPath), { recursive: true });
  await runFfmpeg([
    "-y",
    "-i",
    inputPath,
    "-vn",
    "-ac",
    "1",
    "-ar",
    "16000",
    "-c:a",
    "pcm_s16le",
    wavPath,
  ]);
  return fs.statSync(wavPath).size;
}

export async function detectSilences(
  inputPath,
  duration,
  { noiseDb = -32, minDuration = 0.35 } = {}
) {
  const { stderr } = await runFfmpeg([
    "-i",
    inputPath,
    "-af",
    `silencedetect=noise=${noiseDb}dB:d=${minDuration}`,
    "-f",
    "null",
    "-",
  ]).catch((err) => ({ stderr: String(err.stderr || "") }));

  const silences = [];
  let openStart = null;
  for (const line of String(stderr).split(/\r?\n/)) {
    const mStart = line.match(/silence_start:\s*([0-9.]+)/);
    if (mStart) {
      openStart = Number(mStart[1]);
      continue;
    }
    const mEnd = line.match(/silence_end:\s*([0-9.]+)\s*\|\s*silence_duration:\s*([0-9.]+)/);
    if (mEnd && openStart !== null) {
      const start = Math.max(0, openStart);
      const end = Math.min(duration, Number(mEnd[1]));
      const dur = Number(mEnd[2]);
      if (end > start + 0.08) {
        silences.push({
          start: Math.round(start * 1000) / 1000,
          end: Math.round(end * 1000) / 1000,
          duration: Math.round(dur * 1000) / 1000,
        });
      }
      openStart = null;
    }
  }
  if (openStart !== null && duration - openStart > minDuration) {
    silences.push({
      start: Math.round(openStart * 1000) / 1000,
      end: Math.round(duration * 1000) / 1000,
      duration: Math.round((duration - openStart) * 1000) / 1000,
    });
  }
  return silences;
}

async function transcribeAudioGemini(wavPath, geminiApiKey, durationSec = 30) {
  if (!geminiApiKey || !fs.existsSync(wavPath)) return null;
  const wavBuffer = fs.readFileSync(wavPath);
  if (wavBuffer.length > 18 * 1024 * 1024) return null;
  const b64 = wavBuffer.toString("base64");
  const models = ["gemini-3-flash-preview", "gemini-3.5-flash-lite"];
  for (const model of models) {
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(
          geminiApiKey
        )}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [
              {
                role: "user",
                parts: [
                  {
                    inlineData: {
                      mimeType: "audio/wav",
                      data: b64,
                    },
                  },
                  {
                    text: `Transcribe the exact speech verbatim (keep Hinglish/Hindi or English clearly readable in Latin or original script). Total duration is ${Number(
                      durationSec || 30
                    ).toFixed(
                      2
                    )}s. Return strict JSON: {"text": string, "segments": [{"text": string, "start": number, "end": number}]}.`,
                  },
                ],
              },
            ],
            generationConfig: {
              temperature: 0.1,
              responseMimeType: "application/json",
            },
          }),
          signal: AbortSignal.timeout(90_000),
        }
      );
      if (!res.ok) continue;
      const data = await res.json();
      const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
      const parsed = JSON.parse(rawText);
      const segments = Array.isArray(parsed.segments)
        ? parsed.segments
            .map((s) => ({
              text: String(s.text || "").trim(),
              start: Math.max(0, Number(s.start || 0)),
              end: Math.max(0.05, Number(s.end || 0)),
            }))
            .filter((s) => s.text && s.end > s.start)
        : [];
      const words = [];
      for (const seg of segments) {
        const parts = seg.text.split(/\s+/).filter(Boolean);
        const span = Math.max(0.1, seg.end - seg.start);
        const step = span / Math.max(1, parts.length);
        parts.forEach((w, idx) => {
          words.push({
            word: w,
            start: Math.round((seg.start + idx * step) * 1000) / 1000,
            end: Math.round((seg.start + (idx + 1) * step) * 1000) / 1000,
          });
        });
      }
      return {
        text: String(parsed.text || segments.map((s) => s.text).join(" ")).trim(),
        words,
        segments,
      };
    } catch {}
  }
  return null;
}

export async function transcribeAudioGroq(
  wavPath,
  groqApiKey,
  geminiApiKey = "",
  durationSec = 30
) {
  const errors = [];
  if (groqApiKey) {
    const wavBuffer = fs.readFileSync(wavPath);
    for (const model of ["whisper-large-v3", "whisper-large-v3-turbo"]) {
      try {
        const form = new FormData();
        form.append("file", new Blob([wavBuffer], { type: "audio/wav" }), "audio.wav");
        form.append("model", model);
        form.append("response_format", "verbose_json");
        form.append("timestamp_granularities[]", "word");
        form.append("timestamp_granularities[]", "segment");

        const res = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
          method: "POST",
          headers: { Authorization: `Bearer ${groqApiKey}` },
          body: form,
          signal: AbortSignal.timeout(90_000),
        });
        if (!res.ok) {
          const errText = await res.text().catch(() => "");
          errors.push(`${model} (${res.status}): ${errText.slice(0, 120)}`);
          continue;
        }
        const data = await res.json();
        const words = Array.isArray(data.words)
          ? data.words.map((w) => ({
              word: String(w.word || "").trim(),
              start: Number(w.start || 0),
              end: Number(w.end || 0),
            }))
          : [];
        const segments = Array.isArray(data.segments)
          ? data.segments.map((s) => ({
              text: String(s.text || "").trim(),
              start: Number(s.start || 0),
              end: Number(s.end || 0),
            }))
          : [];
        return {
          text: String(data.text || "").trim(),
          words: words.filter((w) => w.word),
          segments: segments.filter((s) => s.text),
        };
      } catch (err) {
        errors.push(`${model}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  const geminiFallback = await transcribeAudioGemini(wavPath, geminiApiKey, durationSec);
  if (geminiFallback) {
    return geminiFallback;
  }

  if (errors.length > 0) {
    throw new Error(`Speech transcription unavailable (${errors[0]}).`);
  }
  return { text: "", words: [], segments: [] };
}

export function computeKeptIntervalsFromSilences(duration, silences, padSec = 0.09) {
  if (!silences.length) return [{ start: 0, end: duration }];
  const merged = [];
  for (const s of silences) {
    const cStart = Math.min(duration, s.start + padSec);
    const cEnd = Math.max(0, s.end - padSec);
    if (cEnd - cStart >= 0.22) {
      merged.push({ start: cStart, end: cEnd });
    }
  }
  if (!merged.length) return [{ start: 0, end: duration }];
  merged.sort((a, b) => a.start - b.start);
  const keep = [];
  let cursor = 0;
  for (const cut of merged) {
    if (cut.start > cursor + 0.15) {
      keep.push({
        start: Math.round(cursor * 1000) / 1000,
        end: Math.round(cut.start * 1000) / 1000,
      });
    }
    cursor = Math.max(cursor, cut.end);
  }
  if (duration - cursor > 0.15) {
    keep.push({
      start: Math.round(cursor * 1000) / 1000,
      end: Math.round(duration * 1000) / 1000,
    });
  }
  return keep.length ? keep : [{ start: 0, end: duration }];
}

export async function cutAndConcatSpeech({
  inputPath,
  keepIntervals,
  hasAudio,
  outputPath,
}) {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const parts = [];
  const concatInputs = [];
  for (let i = 0; i < keepIntervals.length; i++) {
    const seg = keepIntervals[i];
    parts.push(`[0:v]trim=start=${seg.start}:end=${seg.end},setpts=PTS-STARTPTS[v${i}]`);
    if (hasAudio) {
      parts.push(`[0:a]atrim=start=${seg.start}:end=${seg.end},asetpts=PTS-STARTPTS[a${i}]`);
      concatInputs.push(`[v${i}][a${i}]`);
    } else {
      concatInputs.push(`[v${i}]`);
    }
  }
  const concatSpec = hasAudio
    ? `${concatInputs.join("")}concat=n=${keepIntervals.length}:v=1:a=1[vout][aout]`
    : `${concatInputs.join("")}concat=n=${keepIntervals.length}:v=1:a=0[vout]`;
  parts.push(concatSpec);

  const args = [
    "-y",
    "-i",
    inputPath,
    "-filter_complex",
    parts.join(";"),
    "-map",
    "[vout]",
    ...(hasAudio ? ["-map", "[aout]"] : []),
    "-c:v",
    "libx264",
    "-preset",
    "fast",
    "-crf",
    "20",
    "-pix_fmt",
    "yuv420p",
    ...(hasAudio ? ["-c:a", "aac", "-b:a", "192k"] : []),
    "-movflags",
    "+faststart",
    outputPath,
  ];
  await runFfmpeg(args, 300_000);
  return probeVideo(outputPath);
}
