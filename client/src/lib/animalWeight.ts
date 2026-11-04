interface WeightAnimal {
  id: string;
  type: string;
  sex: string;
  dateOfBirth?: string | Date | null;
  phenotype?: string | null;
  status: string;
  currentFieldId?: string | null;
}

interface LiveWeightRecord {
  animalId: string;
  slaughterDate: string | Date;
  liveWeight?: string | number | null;
}

export interface FieldAnimalWeight {
  totalWeightLbs: number;
  estimatedCount: number;
  recordedCount: number;
}

// Approximate pasture growth curves, capped at the farm's mature-cow baselines.
// Jersey growth reference: https://www.usjersey.com/Portals/0/AJCA/2_Docs/Reference/18_Heifer-Growth-Charts.pdf
// Beef growth reference: https://www.aces.edu/blog/topics/beef/beef-cattle-performance-record-keeping/
const jerseyGrowth = [[0, 55], [6, 275], [12, 500], [18, 700], [24, 850], [36, 1000]] as const;
const beefGrowth = [[0, 80], [6, 450], [12, 720], [18, 960], [24, 1080], [36, 1200]] as const;

const dateOnly = (value: string | Date) => {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return value.slice(0, 10);
};

export function estimateAnimalWeightLbs(animal: WeightAnimal, asOf = new Date()): number {
  // This herd's dairy cattle are assumed to be Jerseys.
  const description = `${animal.type} ${animal.phenotype ?? ""}`.toLowerCase();
  const isJersey = /\bjersey\b/.test(description) || animal.type.toLowerCase() === "dairy";
  const curve = isJersey ? jerseyGrowth : beefGrowth;
  const matureWeight = curve[curve.length - 1][1];
  const birth = animal.dateOfBirth ? new Date(`${dateOnly(animal.dateOfBirth)}T00:00:00Z`) : null;
  const today = new Date(`${dateOnly(asOf)}T00:00:00Z`);
  // Without a birth date, use mature size rather than reporting zero weight.
  const ageMonths = birth && Number.isFinite(birth.getTime())
    ? Math.max(0, (today.getTime() - birth.getTime()) / (365.25 / 12 * 86_400_000))
    : 36;

  let weight: number = matureWeight;
  for (let index = 1; index < curve.length; index++) {
    const [months, pounds] = curve[index];
    if (ageMonths <= months) {
      const [previousMonths, previousPounds] = curve[index - 1];
      weight = previousPounds + (pounds - previousPounds) *
        ((ageMonths - previousMonths) / (months - previousMonths));
      break;
    }
  }

  // Male size differences develop with age; newborn calves retain the birth baseline.
  const sex = animal.sex.toLowerCase();
  const matureSizeAdjustment = sex === "bull" || sex === "male" ? 0.5
    : sex === "steer" || sex === "stag" ? 0.15 : 0;
  return Math.round(weight * (1 + matureSizeAdjustment * Math.min(ageMonths / 36, 1)));
}

export function summarizeFieldAnimalWeights(
  animals: WeightAnimal[],
  records: LiveWeightRecord[] = [],
  asOf = new Date(),
): Map<string, FieldAnimalWeight> {
  const today = dateOnly(asOf);
  const recordedWeights = new Map<string, { date: string; weight: number }>();
  for (const record of records) {
    const weight = Number(record.liveWeight);
    const date = dateOnly(record.slaughterDate);
    if (!Number.isFinite(weight) || weight <= 0 || date > today) continue;
    const existing = recordedWeights.get(record.animalId);
    if (!existing || date > existing.date) recordedWeights.set(record.animalId, { date, weight });
  }

  const totals = new Map<string, FieldAnimalWeight>();
  for (const animal of animals) {
    if (animal.status !== "active" || !animal.currentFieldId) continue;
    const total = totals.get(animal.currentFieldId) ?? {
      totalWeightLbs: 0, estimatedCount: 0, recordedCount: 0,
    };
    const recorded = recordedWeights.get(animal.id);
    total.totalWeightLbs += recorded?.weight ?? estimateAnimalWeightLbs(animal, asOf);
    if (recorded) total.recordedCount++;
    else total.estimatedCount++;
    totals.set(animal.currentFieldId, total);
  }
  return totals;
}

export const formatAnimalWeight = (pounds: number) =>
  `${Math.round(pounds).toLocaleString()} lb`;

export const animalWeightDescription = (summary: FieldAnimalWeight) =>
  `${summary.recordedCount} recorded, ${summary.estimatedCount} estimated. Missing weights use age, type, and sex; mature cows: beef 1,200 lb, Jersey/dairy 1,000 lb. Missing birth dates assume mature size.`;
