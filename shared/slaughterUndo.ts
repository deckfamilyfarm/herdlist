import { z } from "zod";
import { locationDateSchema } from "./animalLocations";

const fieldId = z.string().trim().min(1).max(36);

export const slaughterUndoSchema = z.object({
  currentFieldId: fieldId,
  locationDate: locationDateSchema,
  reason: z.string().trim().max(300).default(""),
  expected: z.object({
    animalId: z.string().min(1).max(36),
    slaughterDate: locationDateSchema,
    recordType: z.enum(["slaughtered", "sold"]),
    status: z.string().min(1),
    currentFieldId: fieldId.nullable(),
  }).strict(),
}).strict();

export type SlaughterUndo = z.infer<typeof slaughterUndoSchema>;
