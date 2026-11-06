import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import mysql from "mysql2/promise";
import { drizzle } from "drizzle-orm/mysql2";
import { build } from "esbuild";

test("undoing mistaken slaughter/sold entries restores animals and preserves history atomically", async (t) => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  await fs.mkdir(path.join(root, ".local"), { recursive: true });
  const temporary = await fs.mkdtemp(path.join(root, ".local/slaughter-undo-"));
  t.after(() => fs.rm(temporary, { recursive: true, force: true }));
  const outfile = path.join(temporary, "storage.mjs");
  await build({
    absWorkingDir: root, stdin: { contents: `export { DatabaseStorage } from './server/storage'; export { slaughterUndoSchema } from './shared/slaughterUndo'; export { locationToday } from './shared/animalLocations';`, resolveDir: root, loader: "ts" },
    outfile, bundle: true, platform: "node", format: "esm", packages: "external",
    plugins: [{ name: "temporary-database", setup(builder) {
      builder.onResolve({ filter: /^\.\/db$/ }, () => ({ path: "fixture-db", namespace: "fixture" }));
      builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ contents: "export const db = globalThis.__slaughterUndoTestDb; export const pool = {};", loader: "js" }));
    } }],
  });
  // The schema tests do not need a database; storage is initialized below.
  globalThis.__slaughterUndoTestDb = {};
  const { slaughterUndoSchema, locationToday } = await import(pathToFileURL(outfile).href);
  const input = (animalId, overrides = {}) => ({
    currentFieldId: "barn", locationDate: locationToday(), reason: "Wrong animal selected",
    expected: { animalId, slaughterDate: "2026-07-01", recordType: "slaughtered", status: "slaughtered", currentFieldId: null },
    ...overrides,
  });
  assert.ok(slaughterUndoSchema.safeParse(input("animal")).success);
  for (const change of [{ currentFieldId: "" }, { locationDate: "2026-02-30" }, { reason: "x".repeat(301) }, { status: "active" }])
    assert.equal(slaughterUndoSchema.safeParse(input("animal", change)).success, false);

  await t.test("real MySQL rollback, restoration, and legacy sale support", { skip: !process.env.HERDLIST_TEST_MYSQL_CNF }, async () => {
    const cnf = await fs.readFile(process.env.HERDLIST_TEST_MYSQL_CNF, "utf8");
    const config = Object.fromEntries(cnf.split(/\r?\n/).filter((line) => /^\w+\s*=/.test(line)).map((line) => {
      const index = line.indexOf("="); return [line.slice(0, index).trim(), line.slice(index + 1).trim()];
    }));
    assert.ok(config.socket?.startsWith("/"), "Only a local Unix socket may be used; production is never accessed.");
    const connection = await mysql.createConnection({ socketPath: config.socket, user: config.user || "root", password: config.password, database: config.database || "mysql", timezone: "Z" });
    try {
      await connection.query("SET time_zone = '+00:00'");
      await connection.query(`CREATE TEMPORARY TABLE animals (
        id VARCHAR(36) PRIMARY KEY, tag_number VARCHAR(255), type VARCHAR(50), sex VARCHAR(20),
        date_of_birth DATE, sire_id VARCHAR(36), dam_id VARCHAR(36), current_field_id VARCHAR(36),
        organic BOOLEAN, phenotype VARCHAR(1000), polled VARCHAR(32), tags JSON, betacasein VARCHAR(32),
        herd_name VARCHAR(32), status VARCHAR(32), inactive_since DATE, owner_id VARCHAR(36),
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB`);
      await connection.query("CREATE TEMPORARY TABLE fields (id VARCHAR(36) PRIMARY KEY, name VARCHAR(255), property_id VARCHAR(36)) ENGINE=InnoDB");
      await connection.query("INSERT INTO fields VALUES ('pasture','Pond Field','property'),('barn','Dairy Barn','property'),('missing','Missing','property')");
      await connection.query(`CREATE TEMPORARY TABLE movements (id VARCHAR(36) PRIMARY KEY, animal_id VARCHAR(36),
        from_field_id VARCHAR(36), to_field_id VARCHAR(36), movement_date TIMESTAMP, notes VARCHAR(1000),
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB`);
      await connection.query(`CREATE TEMPORARY TABLE slaughter_records (id VARCHAR(36) PRIMARY KEY, animal_id VARCHAR(36),
        record_type VARCHAR(32) DEFAULT 'slaughtered', slaughter_date DATE, age_months INT, live_weight DECIMAL(10,2),
        hanging_weight DECIMAL(10,2), processor VARCHAR(255), buyer VARCHAR(255), price_per_lb DECIMAL(10,2),
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB`);
      await connection.query(`CREATE TEMPORARY TABLE notes (id VARCHAR(36) PRIMARY KEY, animal_id VARCHAR(36),
        note VARCHAR(2000), note_date DATE, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB`);
      globalThis.__slaughterUndoTestDb = drizzle(connection);
      // A distinct import captures the real fixture db rather than the schema-only stub.
      const { DatabaseStorage } = await import(`${pathToFileURL(outfile).href}?database`);
      const storage = new DatabaseStorage();
      const seed = async (id, withHistory = true) => {
        await connection.query(`INSERT INTO animals (id,tag_number,type,sex,status,date_of_birth,owner_id,polled,tags,created_at)
          VALUES (?,?,'beef','steer','slaughtered','2024-01-01','owner','polled','["organic"]','2024-01-02')`, [id, id]);
        await connection.query(`INSERT INTO slaughter_records (id,animal_id,slaughter_date,processor,live_weight)
          VALUES (?,?,'2026-07-01','4-Star',1100)`, [id, id]);
        if (withHistory) await connection.query(`INSERT INTO movements (id,animal_id,from_field_id,to_field_id,movement_date,notes)
          VALUES (?,?,NULL,'pasture','2026-06-01','Original movement')`, [id, id]);
      };
      const state = async (id) => {
        const [[animal]] = await connection.query("SELECT status,current_field_id AS fieldId,owner_id AS ownerId,tags,created_at AS createdAt FROM animals WHERE id=?", [id]);
        const [records] = await connection.query("SELECT id FROM slaughter_records WHERE animal_id=?", [id]);
        const [movements] = await connection.query("SELECT from_field_id AS fromId,to_field_id AS toId,DATE_FORMAT(movement_date,'%Y-%m-%d') AS day,notes FROM movements WHERE animal_id=? ORDER BY movement_date,created_at,id", [id]);
        const [notes] = await connection.query("SELECT note FROM notes WHERE animal_id=?", [id]);
        return { animal, records, movements, notes };
      };

      await seed("rejected");
      const before = await state("rejected");
      for (const overrides of [
        { currentFieldId: "deleted" }, { currentFieldId: "missing" },
        { locationDate: "2023-12-31" }, { locationDate: "2099-01-01" },
      ]) await assert.rejects(storage.undoSlaughterRecord("rejected", input("rejected", overrides)), { statusCode: 400 });
      await assert.rejects(storage.undoSlaughterRecord("rejected", input("rejected", { locationDate: "2026-05-01" })), { statusCode: 409 });
      for (const expected of [
        { animalId: "wrong" }, { slaughterDate: "2026-07-02" }, { recordType: "sold" },
        { status: "active" }, { currentFieldId: "barn" },
      ]) await assert.rejects(storage.undoSlaughterRecord("rejected", input("rejected", {
        expected: { ...input("rejected").expected, ...expected },
      })), { statusCode: 409 });
      assert.deepEqual(await state("rejected"), before, "Rejected input must not change any records");
      await assert.rejects(storage.undoSlaughterRecord("absent", input("absent")), { statusCode: 404 });

      await connection.query("INSERT INTO slaughter_records (id,animal_id,slaughter_date) VALUES ('duplicate','rejected','2026-08-01')");
      await assert.rejects(storage.undoSlaughterRecord("rejected", input("rejected")), { statusCode: 409 });
      await connection.query("DELETE FROM slaughter_records WHERE id='duplicate'");
      // Force the final audit write to fail, after the movement, deletion, and restoration.
      await connection.query("ALTER TABLE notes MODIFY note VARCHAR(8)");
      await assert.rejects(storage.undoSlaughterRecord("rejected", input("rejected")));
      assert.deepEqual(await state("rejected"), before, "Even a late failure rolls back movement, exit deletion, and animal status");
      await connection.query("ALTER TABLE notes MODIFY note VARCHAR(2000)");

      const restored = await storage.undoSlaughterRecord("rejected", input("rejected"));
      assert.equal(restored.status, "active");
      const after = await state("rejected");
      assert.equal(after.animal.fieldId, "barn");
      assert.equal(after.animal.ownerId, before.animal.ownerId);
      assert.deepEqual(after.animal.createdAt, before.animal.createdAt);
      assert.deepEqual(after.animal.tags, before.animal.tags);
      assert.deepEqual(after.records, [], "The mistaken exit must no longer cut off grazing reports");
      assert.deepEqual(after.movements[0], before.movements[0]);
      assert.deepEqual(after.movements[1], { fromId: "pasture", toId: "barn", day: locationToday(), notes: "Location confirmed when undoing a mistaken slaughter/sold record" });
      assert.match(after.notes[0].note, /Wrong animal selected/);
      assert.match(after.notes[0].note, /4-Star/);
      assert.match(after.notes[0].note, /1100/);
      await assert.rejects(storage.undoSlaughterRecord("rejected", input("rejected")), { statusCode: 404 });
      assert.deepEqual(await state("rejected"), after, "Double submission cannot duplicate history or notes");

      await seed("same-field");
      await storage.undoSlaughterRecord("same-field", input("same-field", { currentFieldId: "pasture" }));
      assert.equal((await state("same-field")).movements.length, 1, "Restoring the last known field must not invent a move");
      await seed("unlocated", false);
      await storage.undoSlaughterRecord("unlocated", input("unlocated"));
      assert.equal((await state("unlocated")).movements[0].fromId, null);
      await seed("already-active");
      await connection.query("UPDATE animals SET status='active',current_field_id='pasture' WHERE id='already-active'");
      await storage.undoSlaughterRecord("already-active", input("already-active", {
        expected: { ...input("already-active").expected, status: "active", currentFieldId: "pasture" },
      }));
      assert.deepEqual((await state("already-active")).records, [], "Undo also repairs a prior manual reactivation");
      await seed("dead");
      await connection.query("UPDATE animals SET status='died' WHERE id='dead'");
      await assert.rejects(storage.undoSlaughterRecord("dead", input("dead", {
        expected: { ...input("dead").expected, status: "died" },
      })), { statusCode: 409 });

      await seed("sold");
      await connection.query("UPDATE slaughter_records SET record_type='sold',buyer='Buyer' WHERE id='sold'");
      await connection.query("UPDATE animals SET status='sold' WHERE id='sold'");
      await storage.undoSlaughterRecord("sold", input("sold", {
        expected: { ...input("sold").expected, recordType: "sold", status: "sold" },
      }));
      assert.equal((await state("sold")).animal.status, "active");

      await connection.query("ALTER TABLE slaughter_records DROP COLUMN record_type, DROP COLUMN buyer, DROP COLUMN price_per_lb");
      await seed("legacy-sale");
      await connection.query("UPDATE slaughter_records SET processor='SOLD:Legacy Buyer' WHERE id='legacy-sale'");
      await storage.undoSlaughterRecord("legacy-sale", input("legacy-sale", {
        expected: { ...input("legacy-sale").expected, recordType: "sold" },
      }));
      const legacy = await state("legacy-sale");
      assert.equal(legacy.animal.status, "active");
      assert.match(legacy.notes[0].note, /Legacy Buyer/);
    } finally { delete globalThis.__slaughterUndoTestDb; await connection.end(); }
  });
});
