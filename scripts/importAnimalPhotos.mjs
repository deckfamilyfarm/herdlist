import "dotenv/config";
import { readFile, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import Papa from "papaparse";
import { pool } from "../server/db.ts";
import { listAnimalPhotos, saveAnimalPhoto } from "../server/animalPhotoStorage.ts";
import { animalPhotoMaxBytes } from "../shared/animalPhotos.ts";

const [manifest, sourceDirectory, option, ...extra] = process.argv.slice(2);
if (!manifest || !sourceDirectory || (option && option !== "--apply") || extra.length) {
  console.error("Usage: node --import tsx scripts/importAnimalPhotos.mjs <matches.csv> <photo-folder> [--apply]");
  process.exit(1);
}

try {
  const parsed = Papa.parse(await readFile(manifest, "utf8"), { header: true, skipEmptyLines: "greedy" });
  if (parsed.errors.length) throw new Error(`Invalid photo manifest: ${parsed.errors[0].message}`);
  const matches = parsed.data.filter((row) => row.status === "matched");
  if (!matches.length) throw new Error("The manifest has no matched photos.");
  const seen = new Set();
  const groups = new Map();
  for (const match of matches) {
    const { filename, animalId, tag } = match;
    if (!filename || filename !== basename(filename) || /[/\\]/.test(filename) || !animalId || !tag || seen.has(filename)) {
      throw new Error(`Invalid or duplicate match for ${filename}.`);
    }
    seen.add(filename);
    const file = await stat(resolve(sourceDirectory, filename));
    if (!file.isFile() || !file.size || file.size > animalPhotoMaxBytes) {
      throw new Error(`Invalid file size for ${filename}.`);
    }
    const group = groups.get(animalId) ?? { tag, matches: [] };
    if (group.tag !== tag) throw new Error(`Conflicting tags for animal ${animalId}.`);
    group.matches.push(match);
    groups.set(animalId, group);
  }
  const ids = [...groups.keys()];
  const [animals] = await pool.query("SELECT id, tag_number FROM animals WHERE id IN (?)", [ids]);
  const tagById = new Map(animals.map((animal) => [animal.id, animal.tag_number.trim()]));
  for (const [id, { tag }] of groups) {
    if (tagById.get(id) !== tag) throw new Error(`Herdlist animal ${id} no longer matches tag ${tag}.`);
  }

  console.log(`${matches.length} photos match ${groups.size} Herdlist animals. ${parsed.data.length - matches.length} rows excluded.`);
  if (option === "--apply") {
    // Check access before resizing any files. Keys are deterministic, so rerunning a batch is safe.
    await listAnimalPhotos(ids[0]);
    let verified = 0;
    for (const [id, group] of groups) {
      const saved = [];
      for (const { filename } of group.matches) {
        const bytes = await readFile(resolve(sourceDirectory, filename));
        saved.push(await saveAnimalPhoto(id, filename, bytes));
      }
      const listed = new Set((await listAnimalPhotos(id)).map((photo) => photo.id));
      if (!saved.every((key) => listed.has(key))) throw new Error(`Verification failed for tag ${group.tag}.`);
      verified += saved.length;
      console.log(`Tag ${group.tag}: ${saved.length} verified`);
    }
    console.log(`${verified} uploads verified.`);
  }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await pool.end();
}
