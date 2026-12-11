import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const RUNNER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SKILLS_DIR = path.join(RUNNER_ROOT, ".agents", "skills");
const LOCK_PATH = path.join(RUNNER_ROOT, "skills-lock.json");

function parseSkillFile(raw) {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { name: "", description: "", body: normalized.trim() };
  }
  const end = normalized.indexOf("\n---\n", 4);
  if (end === -1) {
    return { name: "", description: "", body: normalized.trim() };
  }
  const fm = normalized.slice(4, end);
  const body = normalized.slice(end + 5).trim();
  const nameMatch = fm.match(/^name:\s*(.+)$/m);
  const descMatch = fm.match(/^description:\s*(.+)$/m);
  const strip = (s) => (s || "").trim().replace(/^["']|["']$/g, "");
  return {
    name: strip(nameMatch?.[1]),
    description: strip(descMatch?.[1]),
    body,
  };
}

export function listInstalledIartSkills() {
  const lock = fs.existsSync(LOCK_PATH)
    ? JSON.parse(fs.readFileSync(LOCK_PATH, "utf8"))
    : { skills: {} };
  const list = [];
  for (const [id, meta] of Object.entries(lock.skills || {})) {
    const source = String(meta?.source || "");
    if (!source.startsWith("iart-ai/")) continue;
    const mdPath = path.join(SKILLS_DIR, id, "SKILL.md");
    if (!fs.existsSync(mdPath)) continue;
    const parsed = parseSkillFile(fs.readFileSync(mdPath, "utf8"));
    list.push({
      id,
      pack: source,
      description: parsed.description.slice(0, 200),
    });
  }
  list.sort((a, b) => a.pack.localeCompare(b.pack) || a.id.localeCompare(b.id));
  return list;
}

export function invokeIartSkill(skillName, includeReferences = false) {
  const cleanId = String(skillName || "").trim();
  if (!cleanId || cleanId.includes("..") || cleanId.includes("/") || cleanId.includes("\\")) {
    return { ok: false, error: `Invalid skill name: ${skillName}` };
  }
  const skillDir = path.join(SKILLS_DIR, cleanId);
  const mdPath = path.join(skillDir, "SKILL.md");
  if (!fs.existsSync(mdPath)) {
    return { ok: false, error: `Skill '${cleanId}' is not installed.` };
  }
  const parsed = parseSkillFile(fs.readFileSync(mdPath, "utf8"));
  const refs = [];
  if (includeReferences) {
    const refDir = path.join(skillDir, "references");
    if (fs.existsSync(refDir)) {
      for (const file of fs.readdirSync(refDir).slice(0, 3)) {
        if (!file.endsWith(".md")) continue;
        refs.push({
          file,
          content: fs.readFileSync(path.join(refDir, file), "utf8").slice(0, 3500),
        });
      }
    }
  }
  return {
    ok: true,
    id: cleanId,
    title: parsed.name || cleanId,
    description: parsed.description,
    instructions: parsed.body.slice(0, 8000),
    references: refs,
  };
}
