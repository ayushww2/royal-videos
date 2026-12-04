import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { config } from "../config.js";
import type { LibraryAsset, NicheLibraryIndex, PersonLibraryIndex, RootLibraryIndex } from "./types.js";
import { r2Bucket, r2GetJson, r2PutJson, r2PutObject } from "./r2.js";

const NICHE = "Royal Family";
const NICHE_SLUG = "royal-family";

export const BROLL_PEOPLE: Record<string, { person: string; aliases: string[] }> = {
  "king-charles": { person: "King Charles", aliases: ["Charles", "King Charles III", "Prince Charles"] },
  "queen-camilla": { person: "Queen Camilla", aliases: ["Camilla", "Camilla Parker Bowles"] },
  "prince-william": { person: "Prince William", aliases: ["William", "Duke of Cambridge"] },
  "princess-catherine": {
    person: "Princess Catherine",
    aliases: ["Kate", "Catherine", "Princess of Wales", "Kate Middleton", "Princess Kate"],
  },
  "prince-harry": { person: "Prince Harry", aliases: ["Harry", "Duke of Sussex"] },
  "meghan-markle": { person: "Meghan Markle", aliases: ["Meghan", "Duchess of Sussex"] },
};

let chain: Promise<unknown> = Promise.resolve();

function locked<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(fn, fn);
  chain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

function personKey(slug: string): string {
  return `library/${NICHE_SLUG}/${slug}/index.json`;
}

function runCapture(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d.toString()));
    child.stderr.on("data", (d) => (err += d.toString()));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(`${cmd} ${code}: ${err.slice(-300)}`))));
  });
}

async function probeDuration(filePath: string): Promise<number> {
  const out = await runCapture("ffprobe", [
    "-v",
    "error",
    "-show_entries",
    "format=duration",
    "-of",
    "default=nokey=1:noprint_wrappers=1",
    filePath,
  ]);
  const n = Number(out);
  if (!Number.isFinite(n) || n <= 0) throw new Error("Could not read clip duration");
  return Number(n.toFixed(3));
}

async function writeThumb(filePath: string, dest: string): Promise<void> {
  await runCapture("ffmpeg", ["-y", "-ss", "0.4", "-i", filePath, "-frames:v", "1", "-vf", "scale=640:-1", "-q:v", "5", dest]);
}

export async function backupBrollLibrary(): Promise<{ backupDir: string; bucket: string; files: string[] }> {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupDir = path.join(config.dataPath, "backups", "broll-import", stamp);
  await fs.mkdir(backupDir, { recursive: true });
  const keys = [`library/${NICHE_SLUG}/index.json`, ...Object.keys(BROLL_PEOPLE).map(personKey)];
  const files: string[] = [];
  for (const key of keys) {
    const doc = await r2GetJson<unknown>(key);
    if (!doc) continue;
    const name = key.replace(/\//g, "__");
    await fs.writeFile(path.join(backupDir, name), JSON.stringify(doc));
    files.push(name);
  }
  return { backupDir, bucket: r2Bucket(), files };
}

export async function importBrollClip(params: {
  personSlug: string;
  filePath: string;
  originalName: string;
  sourceUrl?: string;
  sourceTitle?: string;
  notes?: string;
}): Promise<{ status: "added" | "skipped"; assetId?: string; reason?: string; duration?: number; r2Key?: string }> {
  return locked(() => importBrollClipLocked(params));
}

async function importBrollClipLocked(params: {
  personSlug: string;
  filePath: string;
  originalName: string;
  sourceUrl?: string;
  sourceTitle?: string;
  notes?: string;
}): Promise<{ status: "added" | "skipped"; assetId?: string; reason?: string; duration?: number; r2Key?: string }> {
  const meta = BROLL_PEOPLE[params.personSlug];
  if (!meta) throw new Error(`Unknown person ${params.personSlug}`);
  const bytes = await fs.readFile(params.filePath);
  const contentHash = crypto.createHash("sha256").update(bytes).digest("hex");
  const live = await r2GetJson<PersonLibraryIndex>(personKey(params.personSlug));
  if (!live) throw new Error(`Missing library index for ${params.personSlug}`);
  const duplicate = live.assets.find((asset) => asset.contentHash === contentHash);
  if (duplicate) return { status: "skipped", assetId: duplicate.assetId, reason: "same file already in the library" };

  const duration = await probeDuration(params.filePath);
  const seq =
    live.assets.reduce((max, asset) => {
      const match = asset.assetId.match(/-broll-(\d+)$/);
      return match ? Math.max(max, Number(match[1])) : max;
    }, 0) + 1;
  const assetId = `royal-family-${params.personSlug}-broll-${String(seq).padStart(4, "0")}`;
  const r2Key = `library/${NICHE_SLUG}/${params.personSlug}/raw/${assetId}.mp4`;
  const thumbKey = `library/${NICHE_SLUG}/${params.personSlug}/raw/${assetId}.jpg`;
  const thumbPath = path.join(os.tmpdir(), `${assetId}.jpg`);
  await writeThumb(params.filePath, thumbPath);
  const thumb = await fs.readFile(thumbPath);
  await fs.rm(thumbPath, { force: true });

  await r2PutObject({ key: r2Key, body: bytes, contentType: "video/mp4" });
  await r2PutObject({ key: thumbKey, body: thumb, contentType: "image/jpeg" });

  const aliasText = meta.aliases.join(", ");
  const asset = {
    assetId,
    number: Math.max(0, ...live.assets.map((item) => item.number || 0)) + 1,
    niche: NICHE,
    nicheSlug: NICHE_SLUG,
    person: meta.person,
    personSlug: params.personSlug,
    group: "People",
    mediaType: "raw_footage",
    category: "broll",
    categories: ["broll", "raw-clean-ok", params.personSlug, ...meta.aliases.map((alias) => alias.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""))],
    r2Key,
    thumbKey,
    contentHash,
    sourceUrl: params.sourceUrl,
    queryUsed: params.originalName,
    title: params.sourceTitle || `${meta.person} b-roll ${params.originalName}`,
    description: `${meta.person} b-roll (${aliasText}). ${params.notes || ""}`.trim(),
    duration,
    createdAt: new Date().toISOString(),
    people: [meta.person, ...meta.aliases],
  } as LibraryAsset;

  const assets = [...live.assets, asset];
  const images = assets.filter((item) => item.mediaType === "image").length;
  const raw = assets.filter((item) => item.mediaType === "raw_footage").length;
  const byCategory = { ...(live.counts.byCategory || {}) };
  byCategory.broll = (byCategory.broll || 0) + 1;
  const countedBroll = Number((live.counts as { broll_added?: number }).broll_added || 0);
  const rawClips = Number(live.counts.raw_clips || 0) + 1;
  const next: PersonLibraryIndex = {
    ...live,
    updatedAt: new Date().toISOString(),
    counts: {
      ...live.counts,
      images,
      raw_footage: raw,
      raw_clips: rawClips,
      broll_added: countedBroll + 1,
      byCategory,
    } as PersonLibraryIndex["counts"],
    assets,
  };
  await r2PutJson(personKey(params.personSlug), next);

  const niche = await r2GetJson<NicheLibraryIndex>(`library/${NICHE_SLUG}/index.json`);
  if (niche) {
    const people = niche.people.map((person) =>
      person.personSlug === params.personSlug ? { ...person, images, raw_footage: raw, raw_clips: rawClips } : person
    );
    const nicheOut: NicheLibraryIndex = { ...niche, updatedAt: new Date().toISOString(), people };
    await r2PutJson(`library/${NICHE_SLUG}/index.json`, nicheOut);
    const root = await r2GetJson<RootLibraryIndex>("library/index.json");
    if (root) {
      const niches = root.niches.map((item) =>
        item.nicheSlug === NICHE_SLUG
          ? {
              ...item,
              peopleCount: people.length,
              images: people.reduce((sum, person) => sum + person.images, 0),
              raw_footage: people.reduce((sum, person) => sum + person.raw_footage, 0),
            }
          : item
      );
      await r2PutJson("library/index.json", { ...root, updatedAt: new Date().toISOString(), niches });
    }
  }

  await fs.rm(path.join(config.dataPath, "royal-v2-library-cache.json"), { force: true }).catch(() => undefined);
  return { status: "added", assetId, duration, r2Key };
}

/** The library list shows raw_clips. Clips imported before that field was updated need it raised once. */
export async function syncBrollClipCounts(): Promise<{ person: string; personSlug: string; before: number; after: number; added: number }[]> {
  return locked(async () => {
    const niche = await r2GetJson<NicheLibraryIndex>(`library/${NICHE_SLUG}/index.json`);
    if (!niche) throw new Error("Missing royal niche index");
    const report: { person: string; personSlug: string; before: number; after: number; added: number }[] = [];
    const people = [...niche.people];
    for (const slug of Object.keys(BROLL_PEOPLE)) {
      const live = await r2GetJson<PersonLibraryIndex>(personKey(slug));
      if (!live) throw new Error(`Missing existing library for ${slug}`);
      const added = live.assets.filter((asset) => asset.assetId.includes("-broll-")).length;
      const already = Number((live.counts as { broll_added?: number }).broll_added || 0);
      const before = Number(live.counts.raw_clips || 0);
      const after = before + Math.max(0, added - already);
      if (added !== already) {
        const counts = { ...live.counts, raw_clips: after, broll_added: added } as PersonLibraryIndex["counts"];
        await r2PutJson(personKey(slug), { ...live, updatedAt: new Date().toISOString(), counts });
      }
      const idx = people.findIndex((person) => person.personSlug === slug);
      if (idx >= 0) people[idx] = { ...people[idx], raw_clips: after };
      report.push({ person: BROLL_PEOPLE[slug].person, personSlug: slug, before, after, added });
    }
    await r2PutJson(`library/${NICHE_SLUG}/index.json`, { ...niche, updatedAt: new Date().toISOString(), people });
    await fs.rm(path.join(config.dataPath, "royal-v2-library-cache.json"), { force: true }).catch(() => undefined);
    return report;
  });
}
