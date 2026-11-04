import test from "node:test";
import assert from "node:assert/strict";
import { estimateAnimalWeightLbs, summarizeFieldAnimalWeights } from "../client/src/lib/animalWeight.ts";

const today = new Date("2026-11-04T12:00:00Z");
const cow = {
  id: "beef", type: "beef", sex: "cow", dateOfBirth: "2020-01-01",
  status: "active", currentFieldId: "pasture",
};

test("mature beef and Jersey cows use farm baselines and stop growing after maturity", () => {
  assert.equal(estimateAnimalWeightLbs(cow, today), 1200);
  assert.equal(estimateAnimalWeightLbs({ ...cow, dateOfBirth: "2023-11-04" }, today), 1200);
  assert.equal(estimateAnimalWeightLbs({ ...cow, type: "dairy" }, today), 1000);
  assert.equal(estimateAnimalWeightLbs({ ...cow, phenotype: "Jersey cross" }, today), 1000);
});

test("calves and yearlings get realistic age-scaled weights with breed differences", () => {
  const birth = { ...cow, dateOfBirth: "2026-11-04" };
  assert.equal(estimateAnimalWeightLbs(birth, today), 80);
  assert.equal(estimateAnimalWeightLbs({ ...birth, type: "dairy" }, today), 55);
  const yearling = { ...cow, dateOfBirth: "2025-11-04" };
  assert.ok(Math.abs(estimateAnimalWeightLbs(yearling, today) - 720) <= 2);
  assert.ok(Math.abs(estimateAnimalWeightLbs({ ...yearling, type: "dairy" }, today) - 500) <= 2);
  const weanling = { ...cow, dateOfBirth: "2026-05-04" };
  assert.ok(Math.abs(estimateAnimalWeightLbs(weanling, today) - 450) <= 10);
});

test("unknown ages use adult size and male cattle scale up without inflating newborns", () => {
  assert.equal(estimateAnimalWeightLbs({ ...cow, dateOfBirth: null }, today), 1200);
  assert.equal(estimateAnimalWeightLbs({ ...cow, dateOfBirth: "invalid" }, today), 1200);
  assert.equal(estimateAnimalWeightLbs({ ...cow, type: "unknown" }, today), 1200);
  assert.equal(estimateAnimalWeightLbs({ ...cow, sex: "bull" }, today), 1800);
  assert.equal(estimateAnimalWeightLbs({ ...cow, sex: "steer" }, today), 1380);
  assert.equal(estimateAnimalWeightLbs({ ...cow, sex: "bull", dateOfBirth: "2026-11-04" }, today), 80);
  assert.equal(estimateAnimalWeightLbs({ ...cow, dateOfBirth: "2027-01-01" }, today), 80);
});

test("field totals prefer the latest valid recorded live weight and exclude animals not currently active there", () => {
  const animals = [
    cow,
    { ...cow, id: "jersey", type: "dairy" },
    { ...cow, id: "calf", dateOfBirth: "2026-11-04", currentFieldId: "barn" },
    ...["inactive", "sold", "slaughtered", "expired"].map(status => ({ ...cow, id: status, status })),
    { ...cow, id: "unassigned", currentFieldId: null },
  ];
  const records = [
    { animalId: "beef", liveWeight: "1150", slaughterDate: "2025-01-01" },
    { animalId: "beef", liveWeight: "1255.5", slaughterDate: "2026-11-01" },
    { animalId: "beef", liveWeight: "0", slaughterDate: "2026-11-02" },
    { animalId: "beef", liveWeight: "1500", slaughterDate: "2027-01-01" },
    { animalId: "jersey", liveWeight: "invalid", slaughterDate: "2026-11-01" },
    { animalId: "jersey", liveWeight: "-100", slaughterDate: "2026-11-02" },
    { animalId: "jersey", liveWeight: null, slaughterDate: "2026-11-03" },
  ];
  const totals = summarizeFieldAnimalWeights(animals, records, today);
  assert.deepEqual([...totals], [
    ["pasture", { totalWeightLbs: 2255.5, recordedCount: 1, estimatedCount: 1 }],
    ["barn", { totalWeightLbs: 80, recordedCount: 0, estimatedCount: 1 }],
  ]);
  assert.equal(summarizeFieldAnimalWeights([], records, today).size, 0);
});
