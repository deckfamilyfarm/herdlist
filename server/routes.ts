import type { Express } from "express";
import { createServer, type Server } from "http";
import { storage } from "./storage";
import {
  setupAuth,
  isAuthenticated,
  isAdmin,
  isAdminOrTimesheetsBearer,
  hashPassword,
  verifyPassword,
  generateResetToken,
  hashResetToken,
  loginAgainstTimesheets,
  authenticateTimesheetsAccessToken,
  isTimesheetsLaunchOriginAllowed,
} from "./auth";
import {
  insertAnimalSchema,
  insertPropertySchema,
  insertFieldSchema,
  insertHayRecordSchema,
  updateHayRecordSchema,
  insertFieldAmendmentRecordSchema,
  updateFieldAmendmentRecordSchema,
  insertMovementSchema,
  insertVaccinationSchema,
  insertEventSchema,
  insertCalvingRecordSchema,
  insertSlaughterRecordSchema,
  insertNoteSchema,
  insertBreedingRecordSchema,
  insertLivestockLotSchema,
  updateLivestockLotSchema,
  insertLivestockLotCountEventSchema,
  moveLivestockLotSchema,
  upsertLivestockSpeciesSettingsSchema,
  csvAnimalSchema,
  csvPropertySchema,
  csvFieldSchema,
  csvVaccinationSchema,
  csvEventSchema,
  csvCalvingRecordSchema,
  csvSlaughterRecordSchema,
  csvNoteSchema,
  signupSchema,
  loginSchema,
  changePasswordSchema,
  requestPasswordResetSchema,
  resetPasswordSchema,
  type ImportResult,
  type InsertAnimal,
  fields as fieldsTable,
  type InsertProperty,
  type InsertField,
  type InsertHayRecord,
  type InsertFieldAmendmentRecord,
  type InsertVaccination,
  type InsertEvent,
  type InsertCalvingRecord,
  type InsertSlaughterRecord,
  type InsertNote,
  type Note,
  type BreedingRecord,
  type InsertBreedingRecord,
  type InsertLivestockLot,
  type UpdateLivestockLot,
  type InsertLivestockLotCountEvent,
  type MoveLivestockLotInput,
  type UpsertLivestockSpeciesSettings,
  type CsvNoteRow,
} from "@shared/schema";
import { z } from "zod";
import { historyEntrySchema, historyCorrectionSchema } from "../shared/movementHistory";
import { locationChangeSchema, locationDateSchema, locationToday } from "../shared/animalLocations";
import { requireInitialLocationDate } from "./animalLocations";
import { slaughterUndoSchema } from "../shared/slaughterUndo";
import { grazingServiceRoutes } from "./grazingServiceRoutes";
import { animalPhotoIndexRoute, animalPhotoRoutes } from "./animalPhotoRoutes";
import { animalPhotoIndexPath } from "@shared/animalPhotos";
import { readAnimalIssues } from "./animalIssueSource";
import { pool } from "./db";
import { isServiceDate, serviceToday } from "../shared/grazingServices";
import Papa from "papaparse";

const normalizeDateInput = (value: string) => {
  const trimmed = (value || "").trim();
  if (!trimmed) throw new Error("Note date required");
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;

  const mdY = trimmed.match(/^(\d{1,2})[\/-](\d{1,2})[\/-](\d{2,4})$/);
  if (mdY) {
    const month = parseInt(mdY[1], 10);
    const day = parseInt(mdY[2], 10);
    const rawYear = mdY[3];
    const year = rawYear.length === 2 ? 2000 + parseInt(rawYear, 10) : parseInt(rawYear, 10);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (
      Number.isNaN(date.getTime()) ||
      date.getUTCFullYear() !== year ||
      date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day
    ) {
      throw new Error("Invalid note date");
    }
    return date.toISOString().split("T")[0];
  }

  const parsed = new Date(trimmed);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toISOString().split("T")[0];
  }
  throw new Error("Invalid note date");
};

const bulkMoveAnimalsSchema = z.object({
  animalIds: z.array(z.string().min(1)).min(1),
  fieldId: z.string().min(1),
  movementDate: z.string().optional(),
  note: z.string().optional(),
});

const bulkTagsSchema = z.object({
  animalIds: z.array(z.string().min(1)).min(1),
  tags: z.array(z.string()).min(1),
});

const bulkRemoveTagsSchema = z.object({
  animalIds: z.array(z.string().min(1)).min(1),
  tags: z.array(z.string()).min(1),
});

const animalQuerySchema = z.object({
  q: z.string().trim().min(1).optional(),
  tagNumber: z.string().trim().min(1).optional(),
  status: z.string().trim().min(1).optional(),
  type: z.string().trim().min(1).optional(),
  sex: z.string().trim().min(1).optional(),
  fieldId: z.string().trim().min(1).optional(),
  herdName: z.string().trim().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
});

const normalizedEquals = (value: unknown, expected: string) =>
  String(value ?? "").trim().toLowerCase() === expected.toLowerCase();

function sanitizeReturnTo(value: unknown) {
  const returnTo = String(value || "/");
  if (!returnTo.startsWith("/") || returnTo.startsWith("//") || returnTo.includes("\\")) return "/";
  return returnTo;
}

function loginUser(req: any, user: any) {
  return new Promise<void>((resolve, reject) => {
    req.logIn(user, (err: unknown) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

export async function registerRoutes(app: Express): Promise<Server> {
  // Setup authentication
  await setupAuth(app);
  app.use("/api/grazing-services", grazingServiceRoutes());
  app.use("/api/animals/:animalId/photos", animalPhotoRoutes());
  app.get(animalPhotoIndexPath, isAdmin, animalPhotoIndexRoute);
  app.get("/api/reports/animal-issues", isAdmin, async (_req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      res.json(await readAnimalIssues(pool));
    } catch (error) {
      res.status(500).json({ message: String(error) });
    }
  });

  // Auth routes
  app.post('/api/auth/signup', async (req, res) => {
    try {
      const validated = signupSchema.parse(req.body);
      
      // Check if user already exists
      const existingUser = await storage.getUserByEmail(validated.email);
      if (existingUser) {
        return res.status(400).json({ message: "Email already in use" });
      }
      
      // Hash password and create user
      const passwordHash = await hashPassword(validated.password);
      const user = await storage.createUser({
        email: validated.email,
        passwordHash,
        firstName: validated.firstName,
        lastName: validated.lastName,
      });
      
      // Don't send password hash to client
      const { passwordHash: _, passwordResetToken, passwordResetExpires, ...userWithoutSensitive } = user;
      res.status(201).json(userWithoutSensitive);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: "Validation error", errors: error.errors });
      }
      console.error("Signup error:", error);
      res.status(500).json({ message: "Failed to create account" });
    }
  });

  app.post('/api/auth/login', async (req: any, res) => {
    try {
      const validated = loginSchema.parse(req.body);
      const username = validated.username || validated.email || "";
      const user = await loginAgainstTimesheets(username, validated.password);
      await loginUser(req, user);
      res.json(user);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: "Validation error", errors: error.errors });
      }
      console.error("Login error:", error);
      res.status(401).json({ message: error.message || "Login failed" });
    }
  });

  app.get('/api/auth/timesheets-launch', (_req, res) => {
    res.json({
      ok: true,
      message: "Timesheets launch endpoint is available. Launch from Timesheets with a POST request.",
      method: "POST",
    });
  });

  app.post('/api/auth/timesheets-launch', async (req: any, res) => {
    const returnTo = sanitizeReturnTo(req.body?.return_to);
    const origin = req.get("origin");

    if (!isTimesheetsLaunchOriginAllowed(origin)) {
      console.warn(`Rejected timesheets launch from origin: ${origin}`);
      return res.status(403).send("Forbidden");
    }

    try {
      const accessToken = String(req.body?.access_token || "");
      const username = String(req.body?.username || "");
      if (!accessToken) return res.redirect("/");

      const user = await authenticateTimesheetsAccessToken(accessToken, username);
      await loginUser(req, user);
      return res.redirect(returnTo);
    } catch (error) {
      console.error("Timesheets launch exchange failed:", error);
      return res.redirect("/");
    }
  });

    app.post("/api/auth/logout", isAuthenticated, (req, res) => {
    // express-session default cookie name is "connect.sid"
    const cookieName = "connect.sid";

    req.logout((err) => {
      if (err) {
        console.error("Logout error:", err);
        return res.status(500).json({ message: "Logout failed" });
      }

      // Destroy the session in the MySQL store
      req.session?.destroy((destroyErr) => {
        if (destroyErr) {
          console.error("Session destroy error on logout:", destroyErr);
          // we still continue to clear the cookie + respond
        }

        // Clear the browser cookie (options must match auth.ts getSession())
        res.clearCookie(cookieName, {
          httpOnly: true,
          sameSite: "lax",
          secure: process.env.NODE_ENV === "production",
          path: "/", // default cookie path
        });

        return res.json({ message: "Logged out successfully" });
      });
    });
  });
 
  app.get('/api/auth/user', isAuthenticated, async (req: any, res) => {
    try {
      res.json(req.user);
    } catch (error) {
      console.error("Error fetching user:", error);
      res.status(500).json({ message: "Failed to fetch user" });
    }
  });

  app.post('/api/auth/change-password', isAuthenticated, async (req: any, res) => {
    try {
      const validated = changePasswordSchema.parse(req.body);
      const user = await storage.getUser(req.user.id);
      
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }
      
      // Verify current password
      const isValid = await verifyPassword(validated.currentPassword, user.passwordHash);
      if (!isValid) {
        return res.status(401).json({ message: "Current password is incorrect" });
      }
      
      // Hash and update new password
      const newPasswordHash = await hashPassword(validated.newPassword);
      await storage.updateUserPassword(user.id, newPasswordHash);
      
      res.json({ message: "Password changed successfully" });
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: "Validation error", errors: error.errors });
      }
      console.error("Change password error:", error);
      res.status(500).json({ message: "Failed to change password" });
    }
  });

  app.post('/api/auth/request-password-reset', async (req, res) => {
    try {
      const validated = requestPasswordResetSchema.parse(req.body);
      const user = await storage.getUserByEmail(validated.email);
      
      // Always return success even if user doesn't exist (security best practice)
      if (!user) {
        return res.json({ message: "If an account exists with that email, a reset link will be sent" });
      }
      
      // Generate reset token (expires in 1 hour)
      const resetToken = generateResetToken();
      const hashedToken = await hashResetToken(resetToken);
      const expires = new Date(Date.now() + 3600000); // 1 hour
      await storage.setPasswordResetToken(validated.email, hashedToken, expires);
      
      // TODO: In production, send email with reset link
      // For now, log it (in production this would be sent via email)
      console.log(`Password reset token for ${validated.email}: ${resetToken}`);
      console.log(`Reset link: /reset-password?token=${resetToken}`);
      
      res.json({ message: "If an account exists with that email, a reset link will be sent" });
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: "Validation error", errors: error.errors });
      }
      console.error("Request password reset error:", error);
      res.status(500).json({ message: "Failed to process request" });
    }
  });

  app.post('/api/auth/reset-password', async (req, res) => {
    try {
      const validated = resetPasswordSchema.parse(req.body);
      
      // Hash the submitted token to compare with stored hash
      const hashedToken = await hashResetToken(validated.token);
      const user = await storage.getUserByResetToken(hashedToken);
      
      if (!user) {
        return res.status(400).json({ message: "Invalid or expired reset token" });
      }
      
      // Hash new password and update
      const newPasswordHash = await hashPassword(validated.newPassword);
      await storage.updateUserPassword(user.id, newPasswordHash);
      
      // Clear token after use (single-use token)
      await storage.clearPasswordResetToken(user.id);
      
      res.json({ message: "Password reset successfully" });
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: "Validation error", errors: error.errors });
      }
      console.error("Reset password error:", error);
      res.status(500).json({ message: "Failed to reset password" });
    }
  });

  // Admin routes for user management
  app.get('/api/admin/users', isAdmin, async (req, res) => {
    try {
      const users = await storage.getAllUsers();
      // Remove password hashes from response
      const usersWithoutPasswords = users.map(u => {
        const { passwordHash, passwordResetToken, passwordResetExpires, ...user } = u;
        return user;
      });
      res.json(usersWithoutPasswords);
    } catch (error) {
      console.error("Error fetching users:", error);
      res.status(500).json({ message: "Failed to fetch users" });
    }
  });

  app.patch('/api/admin/users/:id', isAdmin, async (req: any, res) => {
    try {
      const { isAdmin: adminStatus } = req.body;
      if (!adminStatus || !["yes", "no"].includes(adminStatus)) {
        return res.status(400).json({ message: "isAdmin must be 'yes' or 'no'" });
      }
      
      const user = await storage.updateUserAdminStatus(req.params.id, adminStatus);
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }
      
      const { passwordHash, passwordResetToken, passwordResetExpires, ...userWithoutSensitive } = user;
      res.json(userWithoutSensitive);
    } catch (error: any) {
      console.error("Error updating user:", error);
      res.status(500).json({ message: error.message });
    }
  });

  // Notes routes
  app.get("/api/notes/latest", isAdmin, async (req, res) => {
    try {
      const latestNotes = await storage.getLatestNotesByAnimal();
      res.json(latestNotes);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/notes/animal/:id", isAdmin, async (req, res) => {
    try {
      const notes = await storage.getNotesByAnimalId(req.params.id);
      res.json(notes);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/notes", isAdmin, async (req, res) => {
    try {
      const validated: InsertNote = insertNoteSchema.parse(req.body);
      const note = await storage.createNote(validated);
      res.status(201).json(note);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ message: "Validation error", errors: error.errors });
      } else {
        res.status(500).json({ message: error.message });
      }
    }
  });

  app.put("/api/notes/:id", isAdmin, async (req, res) => {
    try {
      const validated = insertNoteSchema.partial().parse(req.body);
      const note = await storage.updateNote(req.params.id, validated);
      if (!note) {
        res.status(404).json({ message: "Note not found" });
        return;
      }
      res.json(note);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ message: "Validation error", errors: error.errors });
      } else {
        res.status(500).json({ message: error.message });
      }
    }
  });

  app.delete("/api/notes/:id", isAdmin, async (req, res) => {
    try {
      await storage.deleteNote(req.params.id);
      res.status(204).send();
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Breeding records
  app.get("/api/breeding/animal/:id", isAdmin, async (req, res) => {
    try {
      const records = await storage.getBreedingRecordsByAnimalId(req.params.id);
      res.json(records);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/breeding", isAdmin, async (req, res) => {
    try {
      const validated = insertBreedingRecordSchema.parse(req.body);
      const record = await storage.createBreedingRecord(validated);
      res.status(201).json(record);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ message: "Validation error", errors: error.errors });
      } else {
        res.status(500).json({ message: error.message });
      }
    }
  });

  app.put("/api/breeding/:id", isAdmin, async (req, res) => {
    try {
      const validated = insertBreedingRecordSchema.partial().parse(req.body);
      const record = await storage.updateBreedingRecord(req.params.id, validated);
      if (!record) {
        res.status(404).json({ message: "Breeding record not found" });
        return;
      }
      res.json(record);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ message: "Validation error", errors: error.errors });
      } else {
        res.status(500).json({ message: error.message });
      }
    }
  });

  app.delete("/api/breeding/:id", isAdmin, async (req, res) => {
    try {
      await storage.deleteBreedingRecord(req.params.id);
      res.status(204).send();
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Animals routes (protected by isAdmin)
  app.get("/api/animals", isAdminOrTimesheetsBearer, async (req, res) => {
    try {
      const query = animalQuerySchema.parse(req.query);
      const search = query.q?.toLowerCase();
      const animals = (await storage.getAllAnimals()).filter((animal) => {
        if (query.tagNumber && !normalizedEquals(animal.tagNumber, query.tagNumber)) return false;
        if (query.status && !normalizedEquals(animal.status, query.status)) return false;
        if (query.type && !normalizedEquals(animal.type, query.type)) return false;
        if (query.sex && !normalizedEquals(animal.sex, query.sex)) return false;
        if (query.fieldId && animal.currentFieldId !== query.fieldId) return false;
        if (query.herdName && !normalizedEquals(animal.herdName, query.herdName)) return false;
        if (
          search &&
          ![animal.tagNumber, animal.phenotype, animal.currentFieldName]
            .some((value) => String(value ?? "").toLowerCase().includes(search))
        ) return false;
        return true;
      });
      res.json(query.limit ? animals.slice(0, query.limit) : animals);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: "Invalid animal query", errors: error.errors });
      }
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/animals", isAdmin, async (req, res) => {
    try {
      const { ownerId, ...validatedData } = insertAnimalSchema.extend({
        ownerId: z.string().min(1).max(36).optional(),
        initialLocationDate: locationDateSchema,
      }).parse(req.body);
      const animal = await storage.createAnimal(validatedData, ownerId);
      res.status(201).json(animal);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ message: "Validation error", errors: error.errors });
      } else {
        res.status(error.statusCode || 500).json({ message: error.message });
      }
    }
  });

  app.get("/api/animals/:id", isAdminOrTimesheetsBearer, async (req, res) => {
    try {
      const animal = await storage.getAnimalById(req.params.id);
      if (!animal) {
        res.status(404).json({ message: "Animal not found" });
        return;
      }
      res.json(animal);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.put("/api/animals/:id", isAdmin, async (req, res) => {
    try {
      const { locationChange, ownerChange, ...validatedData } = insertAnimalSchema.partial()
        .extend({
          locationChange: locationChangeSchema.optional(),
          ownerChange: z.object({
            ownerId: z.string().min(1).max(36),
            effectiveDate: z.string().refine((value) => isServiceDate(value) && value <= serviceToday(),
              "Choose a valid owner date through today"),
          }).optional(),
        }).parse(req.body);
      const animal = await storage.updateAnimal(req.params.id, validatedData, locationChange, ownerChange);
      if (!animal) {
        res.status(404).json({ message: "Animal not found" });
        return;
      }
      res.json(animal);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ message: "Validation error", errors: error.errors });
      } else {
        res.status(error.statusCode || 500).json({ message: error.message });
      }
    }
  });

  app.post("/api/animals/bulk-move", isAdmin, async (req, res) => {
    try {
      const { animalIds, fieldId, movementDate, note } = bulkMoveAnimalsSchema.parse(req.body);
      const field = await storage.getFieldById(fieldId);
      if (!field) {
        res.status(400).json({ message: "Invalid field ID" });
        return;
      }
      const parsedDate = movementDate ? new Date(movementDate) : new Date();
      if (isNaN(parsedDate.getTime())) {
        res.status(400).json({ message: "Invalid movement date" });
        return;
      }

      await storage.moveAnimalsToField(animalIds, fieldId, {
        movementDate: parsedDate,
        note: note?.trim() || undefined,
      });
      res.json({ updated: animalIds.length });
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ message: "Validation error", errors: error.errors });
      } else {
        res.status(500).json({ message: error.message });
      }
    }
  });

  app.post("/api/animals/bulk-tags", isAdmin, async (req, res) => {
    try {
      const { animalIds, tags } = bulkTagsSchema.parse(req.body);
      await storage.updateAnimalsTags(animalIds, tags);
      res.json({ updated: animalIds.length });
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ message: "Validation error", errors: error.errors });
      } else {
        res.status(500).json({ message: error.message });
      }
    }
  });

  app.post("/api/animals/bulk-tags/remove", isAdmin, async (req, res) => {
    try {
      const { animalIds, tags } = bulkRemoveTagsSchema.parse(req.body);
      await storage.removeAnimalsTags(animalIds, tags);
      res.json({ updated: animalIds.length });
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ message: "Validation error", errors: error.errors });
      } else {
        res.status(500).json({ message: error.message });
      }
    }
  });

  app.delete("/api/animals/:id", isAdmin, async (req, res) => {
    try {
      await storage.deleteAnimal(req.params.id);
      res.status(204).send();
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/animals/:id/offspring", isAdminOrTimesheetsBearer, async (req, res) => {
    try {
      const offspring = await storage.getOffspringByParentId(req.params.id);
      res.json(offspring);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Livestock settings and lot routes
  app.get("/api/livestock-settings", isAdmin, async (req, res) => {
    try {
      const species = typeof req.query.species === "string" ? req.query.species : undefined;
      const settings = await storage.getLivestockSpeciesSettings(species);
      res.json(settings);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.put("/api/livestock-settings/:species", isAdmin, async (req, res) => {
    try {
      const validated: UpsertLivestockSpeciesSettings = upsertLivestockSpeciesSettingsSchema.parse({
        ...req.body,
        species: req.params.species,
      });
      const settings = await storage.upsertLivestockSpeciesSettings(validated);
      res.json(settings);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ message: "Validation error", errors: error.errors });
      } else {
        res.status(500).json({ message: error.message });
      }
    }
  });

  app.get("/api/lots", isAdmin, async (_req, res) => {
    try {
      const lots = await storage.getAllLivestockLots();
      res.json(lots);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/lots", isAdmin, async (req, res) => {
    try {
      const validated: InsertLivestockLot = insertLivestockLotSchema.parse(req.body);
      const lot = await storage.createLivestockLot(validated);
      res.status(201).json(lot);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ message: "Validation error", errors: error.errors });
      } else {
        res.status(500).json({ message: error.message });
      }
    }
  });

  app.get("/api/lots/recent-movements", isAdmin, async (req, res) => {
    try {
      const limit = req.query.limit ? Number(req.query.limit) : 10;
      const movements = await storage.getRecentLivestockMovements(limit);
      res.json(movements);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/lots/:id", isAdmin, async (req, res) => {
    try {
      const lot = await storage.getLivestockLotById(req.params.id);
      if (!lot) {
        res.status(404).json({ message: "Lot not found" });
        return;
      }
      res.json(lot);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.put("/api/lots/:id", isAdmin, async (req, res) => {
    try {
      const validated: UpdateLivestockLot = updateLivestockLotSchema.parse(req.body);
      const lot = await storage.updateLivestockLot(req.params.id, validated);
      if (!lot) {
        res.status(404).json({ message: "Lot not found" });
        return;
      }
      res.json(lot);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ message: "Validation error", errors: error.errors });
      } else {
        res.status(500).json({ message: error.message });
      }
    }
  });

  app.delete("/api/lots/:id", isAdmin, async (req, res) => {
    try {
      await storage.deleteLivestockLot(req.params.id);
      res.status(204).send();
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/lots/:id/count-events", isAdmin, async (req, res) => {
    try {
      const events = await storage.getLivestockLotCountEvents(req.params.id);
      res.json(events);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/lots/:id/count-events", isAdmin, async (req, res) => {
    try {
      const validated: InsertLivestockLotCountEvent = insertLivestockLotCountEventSchema.parse(req.body);
      const event = await storage.createLivestockLotCountEvent(req.params.id, validated);
      res.status(201).json(event);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ message: "Validation error", errors: error.errors });
      } else {
        res.status(500).json({ message: error.message });
      }
    }
  });

  app.post("/api/lots/:id/move", isAdmin, async (req, res) => {
    try {
      const validated: MoveLivestockLotInput = moveLivestockLotSchema.parse(req.body);
      const movement = await storage.moveLivestockLot(req.params.id, validated);
      res.status(201).json(movement);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ message: "Validation error", errors: error.errors });
      } else {
        res.status(500).json({ message: error.message });
      }
    }
  });

  // Properties routes
  app.get("/api/properties", isAdmin, async (req, res) => {
    try {
      const properties = await storage.getAllProperties();
      res.json(properties);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/properties", isAdmin, async (req, res) => {
    try {
      const validatedData = insertPropertySchema.parse(req.body);
      const property = await storage.createProperty(validatedData);
      res.status(201).json(property);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ message: "Validation error", errors: error.errors });
      } else {
        res.status(500).json({ message: error.message });
      }
    }
  });

  app.get("/api/properties/:id", isAdmin, async (req, res) => {
    try {
      const property = await storage.getPropertyById(req.params.id);
      if (!property) {
        res.status(404).json({ message: "Property not found" });
        return;
      }
      res.json(property);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.put("/api/properties/:id", isAdmin, async (req, res) => {
    try {
      const validatedData = insertPropertySchema.partial().parse(req.body);
      const property = await storage.updateProperty(req.params.id, validatedData);
      if (!property) {
        res.status(404).json({ message: "Property not found" });
        return;
      }
      res.json(property);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ message: "Validation error", errors: error.errors });
      } else {
        res.status(500).json({ message: error.message });
      }
    }
  });

  app.delete("/api/properties/:id", isAdmin, async (req, res) => {
    try {
      await storage.deleteProperty(req.params.id);
      res.status(204).send();
    } catch (error: any) {
      const message = error?.message || "Failed to delete property";
      res.status(400).json({ message });
    }
  });

  // Fields routes
  app.get("/api/fields", isAdminOrTimesheetsBearer, async (req, res) => {
    try {
      const fields = await storage.getAllFields();
      res.json(fields);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/fields", isAdmin, async (req, res) => {
    try {
      const validatedData = insertFieldSchema.parse(req.body);
      const field = await storage.createField(validatedData);
      res.status(201).json(field);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ message: "Validation error", errors: error.errors });
      } else {
        res.status(500).json({ message: error.message });
      }
    }
  });

  app.get("/api/fields/property/:propertyId", isAdmin, async (req, res) => {
    try {
      const fields = await storage.getFieldsByPropertyId(req.params.propertyId);
      res.json(fields);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/hay-records", isAdmin, async (req, res) => {
    try {
      const year = req.query.year ? Number(req.query.year) : new Date().getFullYear();
      if (!Number.isInteger(year) || year < 1900 || year > 9999) {
        res.status(400).json({ message: "Invalid year" });
        return;
      }

      const summaries = await storage.getHayRecordSummaries(year);
      res.json(summaries);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/fields/:fieldId/hay-records", isAdmin, async (req, res) => {
    try {
      const records = await storage.getHayRecordsByFieldId(req.params.fieldId);
      res.json(records);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/fields/:fieldId/hay-records", isAdmin, async (req, res) => {
    try {
      const field = await storage.getFieldById(req.params.fieldId);
      if (!field) {
        res.status(404).json({ message: "Field not found" });
        return;
      }

      const validated: InsertHayRecord = insertHayRecordSchema.parse({
        ...req.body,
        fieldId: req.params.fieldId,
      });
      const record = await storage.createHayRecord(validated);
      res.status(201).json(record);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ message: "Validation error", errors: error.errors });
      } else {
        res.status(500).json({ message: error.message });
      }
    }
  });

  app.put("/api/hay-records/:id", isAdmin, async (req, res) => {
    try {
      const existing = await storage.getHayRecordById(req.params.id);
      if (!existing) {
        res.status(404).json({ message: "Hay record not found" });
        return;
      }

      const patch = updateHayRecordSchema.parse(req.body);
      const validated: InsertHayRecord = insertHayRecordSchema.parse({
        ...existing,
        ...patch,
        fieldId: existing.fieldId,
      });
      const record = await storage.updateHayRecord(req.params.id, validated);
      res.json(record);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ message: "Validation error", errors: error.errors });
      } else {
        res.status(500).json({ message: error.message });
      }
    }
  });

  app.delete("/api/hay-records/:id", isAdmin, async (req, res) => {
    try {
      await storage.deleteHayRecord(req.params.id);
      res.status(204).send();
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/fields/:fieldId/amendment-records", isAdmin, async (req, res) => {
    try {
      const records = await storage.getFieldAmendmentRecordsByFieldId(req.params.fieldId);
      res.json(records);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/fields/:fieldId/amendment-records", isAdmin, async (req, res) => {
    try {
      const field = await storage.getFieldById(req.params.fieldId);
      if (!field) {
        res.status(404).json({ message: "Field not found" });
        return;
      }

      const validated: InsertFieldAmendmentRecord = insertFieldAmendmentRecordSchema.parse({
        ...req.body,
        fieldId: req.params.fieldId,
      });
      const record = await storage.createFieldAmendmentRecord(validated);
      res.status(201).json(record);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ message: "Validation error", errors: error.errors });
      } else {
        res.status(500).json({ message: error.message });
      }
    }
  });

  app.put("/api/amendment-records/:id", isAdmin, async (req, res) => {
    try {
      const existing = await storage.getFieldAmendmentRecordById(req.params.id);
      if (!existing) {
        res.status(404).json({ message: "Amendment record not found" });
        return;
      }

      const patch = updateFieldAmendmentRecordSchema.parse(req.body);
      const validated: InsertFieldAmendmentRecord = insertFieldAmendmentRecordSchema.parse({
        ...existing,
        ...patch,
        fieldId: existing.fieldId,
      });
      const record = await storage.updateFieldAmendmentRecord(req.params.id, validated);
      res.json(record);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ message: "Validation error", errors: error.errors });
      } else {
        res.status(500).json({ message: error.message });
      }
    }
  });

  app.delete("/api/amendment-records/:id", isAdmin, async (req, res) => {
    try {
      await storage.deleteFieldAmendmentRecord(req.params.id);
      res.status(204).send();
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/fields/:id", isAdmin, async (req, res) => {
    try {
      const field = await storage.getFieldById(req.params.id);
      if (!field) {
        res.status(404).json({ message: "Field not found" });
        return;
      }
      res.json(field);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.put("/api/fields/:id", isAdmin, async (req, res) => {
    try {
      const validatedData = insertFieldSchema.partial().parse(req.body);
      const field = await storage.updateField(req.params.id, validatedData);
      if (!field) {
        res.status(404).json({ message: "Field not found" });
        return;
      }
      res.json(field);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ message: "Validation error", errors: error.errors });
      } else {
        res.status(500).json({ message: error.message });
      }
    }
  });

  app.delete("/api/fields/:id", isAdmin, async (req, res) => {
    try {
      await storage.deleteField(req.params.id);
      res.status(204).send();
    } catch (error: any) {
      const message = error?.message || "Failed to delete field";
      res.status(400).json({ message });
    }
  });

  // Movements routes
  app.post("/api/animals/:animalId/movement-history", isAdmin, async (req, res) => {
    try {
      const entry = historyEntrySchema.parse(req.body);
      res.status(201).json(await storage.createHistoricalMovement(req.params.animalId, entry));
    } catch (error: any) {
      res.status(error instanceof z.ZodError ? 400 : error.statusCode || 500)
        .json({ message: error instanceof z.ZodError ? "Choose valid history dates and locations." : error.message });
    }
  });

  app.put("/api/movements/:id", isAdmin, async (req, res) => {
    try {
      const correction = historyCorrectionSchema.parse(req.body);
      res.json(await storage.correctHistoricalMovement(req.params.id, correction));
    } catch (error: any) {
      res.status(error instanceof z.ZodError ? 400 : error.statusCode || 500)
        .json({ message: error instanceof z.ZodError ? "Choose valid history dates and locations." : error.message });
    }
  });

  app.post("/api/movements", isAdmin, async (req, res) => {
    try {
      const validatedData = insertMovementSchema.parse(req.body);
      const movement = await storage.createMovement(validatedData);
      res.status(201).json(movement);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ message: "Validation error", errors: error.errors });
      } else {
        res.status(error.statusCode || 500).json({ message: error.message });
      }
    }
  });

  app.get("/api/movements", isAdminOrTimesheetsBearer, async (_req, res) => {
    try {
      const movements = await storage.getAllMovements();
      res.json(movements);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/movements/animal/:animalId", isAdmin, async (req, res) => {
    try {
      const movements = await storage.getMovementsByAnimalId(req.params.animalId);
      res.json(movements);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/movements/recent", isAdmin, async (req, res) => {
    try {
      const limit = req.query.limit ? parseInt(req.query.limit as string) : 10;
      const movements = await storage.getRecentLivestockMovements(limit);
      res.json(movements);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Vaccinations routes
  app.post("/api/vaccinations", isAdmin, async (req, res) => {
    try {
      const validatedData = insertVaccinationSchema.parse(req.body);
      const vaccination = await storage.createVaccination(validatedData);
      res.status(201).json(vaccination);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ message: "Validation error", errors: error.errors });
      } else {
        res.status(500).json({ message: error.message });
      }
    }
  });

  app.get("/api/vaccinations/animal/:animalId", isAdmin, async (req, res) => {
    try {
      const vaccinations = await storage.getVaccinationsByAnimalId(req.params.animalId);
      res.json(vaccinations);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.put("/api/vaccinations/:id", isAdmin, async (req, res) => {
    try {
      const validatedData = insertVaccinationSchema.partial().parse(req.body);
      const vaccination = await storage.updateVaccination(req.params.id, validatedData);
      if (!vaccination) {
        res.status(404).json({ message: "Vaccination not found" });
        return;
      }
      res.json(vaccination);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ message: "Validation error", errors: error.errors });
      } else {
        res.status(500).json({ message: error.message });
      }
    }
  });

  app.delete("/api/vaccinations/:id", isAdmin, async (req, res) => {
    try {
      await storage.deleteVaccination(req.params.id);
      res.status(204).send();
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Events routes
  app.post("/api/events", isAdmin, async (req, res) => {
    try {
      const validatedData = insertEventSchema.parse(req.body);
      const event = await storage.createEvent(validatedData);
      res.status(201).json(event);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ message: "Validation error", errors: error.errors });
      } else {
        res.status(500).json({ message: error.message });
      }
    }
  });

  app.get("/api/events/animal/:animalId", isAdmin, async (req, res) => {
    try {
      const events = await storage.getEventsByAnimalId(req.params.animalId);
      res.json(events);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.put("/api/events/:id", isAdmin, async (req, res) => {
    try {
      const validatedData = insertEventSchema.partial().parse(req.body);
      const event = await storage.updateEvent(req.params.id, validatedData);
      if (!event) {
        res.status(404).json({ message: "Event not found" });
        return;
      }
      res.json(event);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ message: "Validation error", errors: error.errors });
      } else {
        res.status(500).json({ message: error.message });
      }
    }
  });

  app.delete("/api/events/:id", isAdmin, async (req, res) => {
    try {
      await storage.deleteEvent(req.params.id);
      res.status(204).send();
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Calving Records routes
  app.post("/api/calving-records", isAdmin, async (req, res) => {
    try {
      const validatedData = insertCalvingRecordSchema.parse(req.body);
      const record = await storage.createCalvingRecord(validatedData);
      res.status(201).json(record);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ message: "Validation error", errors: error.errors });
      } else {
        res.status(500).json({ message: error.message });
      }
    }
  });

  app.get("/api/calving-records/dam/:damId", isAdmin, async (req, res) => {
    try {
      const records = await storage.getCalvingRecordsByDamId(req.params.damId);
      res.json(records);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.put("/api/calving-records/:id", isAdmin, async (req, res) => {
    try {
      const validatedData = insertCalvingRecordSchema.partial().parse(req.body);
      const record = await storage.updateCalvingRecord(req.params.id, validatedData);
      if (!record) {
        res.status(404).json({ message: "Calving record not found" });
        return;
      }
      res.json(record);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ message: "Validation error", errors: error.errors });
      } else {
        res.status(500).json({ message: error.message });
      }
    }
  });

  app.delete("/api/calving-records/:id", isAdmin, async (req, res) => {
    try {
      await storage.deleteCalvingRecord(req.params.id);
      res.status(204).send();
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Slaughter/Sold Records routes
  app.get("/api/slaughter-records", isAdminOrTimesheetsBearer, async (req, res) => {
    try {
      const records = await storage.getAllSlaughterRecords();
      res.json(records);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/slaughter-records", isAdmin, async (req, res) => {
    try {
      const validatedData = insertSlaughterRecordSchema.parse(req.body);
      const record = await storage.createSlaughterRecord(validatedData);
      res.status(201).json(record);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ message: "Validation error", errors: error.errors });
      } else {
        res.status(500).json({ message: error.message });
      }
    }
  });

  app.put("/api/slaughter-records/:id", isAdmin, async (req, res) => {
    try {
      const validatedData = insertSlaughterRecordSchema.parse(req.body);
      const record = await storage.updateSlaughterRecord(req.params.id, validatedData);
      if (!record) {
        res.status(404).json({ message: "Slaughter/Sold record not found" });
        return;
      }
      res.json(record);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ message: "Validation error", errors: error.errors });
      } else {
        res.status(500).json({ message: error.message });
      }
    }
  });

  app.get("/api/slaughter-records/:id", isAdmin, async (req, res) => {
    try {
      const record = await storage.getSlaughterRecordById(req.params.id);
      if (!record) {
        res.status(404).json({ message: "Slaughter/Sold record not found" });
        return;
      }
      res.json(record);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.delete("/api/slaughter-records/:id", isAdmin, async (req, res) => {
    try {
      await storage.deleteSlaughterRecord(req.params.id);
      res.status(204).send();
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/slaughter-records/:id/undo", isAdmin, async (req, res) => {
    try {
      const input = slaughterUndoSchema.parse(req.body);
      res.json(await storage.undoSlaughterRecord(req.params.id, input));
    } catch (error: any) {
      res.status(error instanceof z.ZodError ? 400 : error.statusCode || 500)
        .json({ message: error.message });
    }
  });

  // Dashboard routes
  app.get("/api/dashboard/stats", isAdmin, async (req, res) => {
    try {
      const [allAnimals, readyToBreed, lots] = await Promise.all([
        storage.getAllAnimals(),
        storage.getAnimalsReadyToBreed(),
        storage.getAllLivestockLots(),
      ]);

      const activeAnimals = allAnimals.filter((a: any) => (a.status ?? "active") === "active");
      const activeReadyToBreed = readyToBreed.filter((a: any) => (a.status ?? "active") === "active");
      const activeLots = lots.filter((lot: any) => (lot.status ?? "active") === "active");
      const sheepLots = activeLots.filter((lot) => String(lot.species ?? "").trim().toLowerCase() === "sheep");
      const sheepCounts = sheepLots.reduce(
        (acc, lot) => {
          acc.ewes += Number(lot.ewes || 0);
          acc.rams += Number(lot.rams || 0);
          acc.lambs += Number(lot.lambs || 0);
          acc.wethers += Number(lot.wethers || 0);
          acc.unknown += Number(lot.unknown || 0);
          return acc;
        },
        { ewes: 0, rams: 0, lambs: 0, wethers: 0, unknown: 0 },
      );
      const totalLotHead =
        sheepCounts.ewes + sheepCounts.rams + sheepCounts.lambs + sheepCounts.wethers + sheepCounts.unknown;
      const aiCount = activeAnimals.filter(
        (animal) => String(animal.type ?? "").trim().toLowerCase() === "ai",
      ).length;
      const totalLivingAnimals = activeAnimals.length - aiCount + totalLotHead;

      const stats = {
        totalAnimals: activeAnimals.length,
        totalLotHead,
        totalLivestockHead: activeAnimals.length + totalLotHead,
        totalLivingAnimals,
        activeLots: activeLots.length,
        sheepCounts,
        cowsReadyToBreed: activeReadyToBreed.length,
        animalsByType: activeAnimals.reduce((acc, animal) => {
          const normalizedType = String(animal.type ?? "").trim().toLowerCase();
          if (!normalizedType) return acc;
          acc[normalizedType] = (acc[normalizedType] || 0) + 1;
          return acc;
        }, {} as Record<string, number>),
        animalsBySex: activeAnimals.reduce((acc, animal) => {
          acc[animal.sex] = (acc[animal.sex] || 0) + 1;
          return acc;
        }, {} as Record<string, number>),
      };

      res.json(stats);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/dashboard/property-counts", isAdmin, async (req, res) => {
    try {
      const fieldCounts = await storage.getCurrentAnimalCountByField();
      res.json(fieldCounts);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Import endpoint
  app.post("/api/import/:type", isAdmin, async (req, res) => {
    try {
      const { type } = req.params;
      const { csvData } = req.body;

      if (!csvData || typeof csvData !== 'string') {
        res.status(400).json({ message: "CSV data is required" });
        return;
      }

      const result: ImportResult = { success: 0, failed: 0, errors: [] };

      const parsed = Papa.parse(csvData, { header: true, skipEmptyLines: true });
      
      if (parsed.errors.length > 0) {
        res.status(400).json({ 
          message: "CSV parsing error", 
          errors: parsed.errors.map((err: any) => ({ row: err.row, error: err.message, data: {} }))
        });
        return;
      }

      switch (type) {
        case "animals": {
          const validAnimals: Array<InsertAnimal & { initialLocationDate: string }> = [];
          const fieldNames = new Map((await storage.getAllFields()).map((field) => [field.id, field.name]));
          
          for (let i = 0; i < parsed.data.length; i++) {
            const row = parsed.data[i];
            try {
              const csvRow = csvAnimalSchema.parse(row);
              if (!csvRow.currentFieldId)
                throw new Error("Every animal requires currentFieldId in the import.");
              if (!fieldNames.has(csvRow.currentFieldId))
                throw new Error("currentFieldId must refer to an existing location.");
              if (fieldNames.get(csvRow.currentFieldId)?.trim().toLowerCase() === "missing")
                throw new Error("Choose a location other than Missing.");
              if (csvRow.status === "inactive" &&
                (!locationDateSchema.safeParse(csvRow.inactiveSince).success || csvRow.inactiveSince! > locationToday() ||
                  (csvRow.dateOfBirth && csvRow.inactiveSince! < csvRow.dateOfBirth)))
                throw new Error("Inactive animals need a valid inactiveSince date on or after birth and no later than today.");
              requireInitialLocationDate(csvRow.initialLocationDate, csvRow.dateOfBirth, csvRow.inactiveSince);
              
              let sireId: string | undefined;
              let damId: string | undefined;
              
              if (csvRow.sireTag) {
                const sire = await storage.getAnimalByTagNumber(csvRow.sireTag);
                sireId = sire?.id;
              }
              
              if (csvRow.damTag) {
                const dam = await storage.getAnimalByTagNumber(csvRow.damTag);
                damId = dam?.id;
              }
              
              validAnimals.push({
                tagNumber: csvRow.tagNumber,
                initialLocationDate: csvRow.initialLocationDate,
                type: csvRow.type,
                sex: csvRow.sex,
                dateOfBirth: csvRow.dateOfBirth || null,
                tags: [],
                sireId: sireId || null,
                damId: damId || null,
                currentFieldId: csvRow.currentFieldId || null,
                status: csvRow.status || "active",
                inactiveSince: csvRow.status === "inactive" ? csvRow.inactiveSince || null : null,
                herdName: csvRow.herdName || null,
                organic: csvRow.organic || false,
                phenotype: csvRow.phenotype || null,
                betacasein: csvRow.betacasein || null,
                polled: csvRow.polled ?? "not tested",
              });
            } catch (error: any) {
              result.failed++;
              result.errors.push({
                row: i + 1,
                data: row,
                error: error.message || "Validation failed"
              });
            }
          }
          
          if (validAnimals.length > 0) {
            await storage.bulkCreateAnimals(validAnimals);
            result.success = validAnimals.length;
          }
          break;
        }

        case "properties": {
          const validProperties: InsertProperty[] = [];
          
          for (let i = 0; i < parsed.data.length; i++) {
            const row = parsed.data[i];
            try {
              const csvRow = csvPropertySchema.parse(row);
              
              validProperties.push({
                name: csvRow.name,
                isLeased: csvRow.isLeased,
                leaseStartDate: csvRow.leaseStartDate || null,
                leaseEndDate: csvRow.leaseEndDate || null,
                leaseholder: csvRow.leaseholder || null,
                leaseRatePerAcre: csvRow.leaseRatePerAcre || null,
              });
            } catch (error: any) {
              result.failed++;
              result.errors.push({
                row: i + 1,
                data: row,
                error: error.message || "Validation failed"
              });
            }
          }
          
          if (validProperties.length > 0) {
            await storage.bulkCreateProperties(validProperties);
            result.success = validProperties.length;
          }
          break;
        }

        case "fields": {
          const validFields: InsertField[] = [];
          
          for (let i = 0; i < parsed.data.length; i++) {
            const row = parsed.data[i];
            try {
              const csvRow = csvFieldSchema.parse(row);
              
              const property = await storage.getPropertyByName(csvRow.propertyName);
              
              if (!property) {
                throw new Error(`Property "${csvRow.propertyName}" not found`);
              }
              
              validFields.push({
                name: csvRow.name,
                propertyId: property.id,
                capacity: csvRow.capacity,
                acres: csvRow.acres,
              });
            } catch (error: any) {
              result.failed++;
              result.errors.push({
                row: i + 1,
                data: row,
                error: error.message || "Validation failed"
              });
            }
          }
          
          if (validFields.length > 0) {
            await storage.bulkCreateFields(validFields);
            result.success = validFields.length;
          }
          break;
        }

        case "vaccinations": {
          const validVaccinations: InsertVaccination[] = [];
          
          for (let i = 0; i < parsed.data.length; i++) {
            const row = parsed.data[i];
            try {
              const csvRow = csvVaccinationSchema.parse(row);
              
              const animal = await storage.getAnimalByTagNumber(csvRow.animalTag);
              
              if (!animal) {
                throw new Error(`Animal with tag "${csvRow.animalTag}" not found`);
              }
              
              validVaccinations.push({
                animalId: animal.id,
                vaccineName: csvRow.vaccineName,
                administeredDate: csvRow.administeredDate,
                administeredBy: csvRow.administeredBy || null,
                nextDueDate: csvRow.nextDueDate || null,
              });
            } catch (error: any) {
              result.failed++;
              result.errors.push({
                row: i + 1,
                data: row,
                error: error.message || "Validation failed"
              });
            }
          }
          
          if (validVaccinations.length > 0) {
            await storage.bulkCreateVaccinations(validVaccinations);
            result.success = validVaccinations.length;
          }
          break;
        }

        case "events": {
          const validEvents: InsertEvent[] = [];
          
          for (let i = 0; i < parsed.data.length; i++) {
            const row = parsed.data[i];
            try {
              const csvRow = csvEventSchema.parse(row);
              
              const animal = await storage.getAnimalByTagNumber(csvRow.animalTag);
              
              if (!animal) {
                throw new Error(`Animal with tag "${csvRow.animalTag}" not found`);
              }
              
              validEvents.push({
                animalId: animal.id,
                eventType: csvRow.eventType,
                eventDate: csvRow.eventDate,
                description: csvRow.description || null,
              });
            } catch (error: any) {
              result.failed++;
              result.errors.push({
                row: i + 1,
                data: row,
                error: error.message || "Validation failed"
              });
            }
          }
          
          if (validEvents.length > 0) {
            await storage.bulkCreateEvents(validEvents);
            result.success = validEvents.length;
          }
          break;
        }

        case "calving-records": {
          const validRecords: InsertCalvingRecord[] = [];
          
          for (let i = 0; i < parsed.data.length; i++) {
            const row = parsed.data[i];
            try {
              const csvRow = csvCalvingRecordSchema.parse(row);
              
              const dam = await storage.getAnimalByTagNumber(csvRow.damTag);
              
              if (!dam) {
                throw new Error(`Dam with tag "${csvRow.damTag}" not found`);
              }
              
              let calfId: string | undefined;
              if (csvRow.calfTag) {
                const calf = await storage.getAnimalByTagNumber(csvRow.calfTag);
                calfId = calf?.id;
              }
              
              validRecords.push({
                damId: dam.id,
                calvingDate: csvRow.calvingDate,
                calfId: calfId || null,
                calfTagNumber: csvRow.calfTag || null,
                calfSex: csvRow.calfSex || null,
                notes: csvRow.notes || null,
              });
            } catch (error: any) {
              result.failed++;
              result.errors.push({
                row: i + 1,
                data: row,
                error: error.message || "Validation failed"
              });
            }
          }
          
          if (validRecords.length > 0) {
            await storage.bulkCreateCalvingRecords(validRecords);
            result.success = validRecords.length;
          }
          break;
        }

        case "slaughter-records": {
          const validRecords: InsertSlaughterRecord[] = [];

          for (let i = 0; i < parsed.data.length; i++) {
            const row = parsed.data[i];
            try {
              const csvRow = csvSlaughterRecordSchema.parse(row);
              
              const animal = await storage.getAnimalByTagNumber(csvRow.animalTag);
              
              if (!animal) {
                throw new Error(`Animal with tag "${csvRow.animalTag}" not found`);
              }

              if (csvRow.recordType === "sold") {
                if (!csvRow.liveWeight) {
                  throw new Error("liveWeight is required when recordType is sold");
                }
                if (!csvRow.buyer) {
                  throw new Error("buyer is required when recordType is sold");
                }
              }
              
              validRecords.push({
                animalId: animal.id,
                recordType: csvRow.recordType,
                slaughterDate: csvRow.slaughterDate,
                ageMonths: csvRow.ageMonths ?? null,
                liveWeight: csvRow.liveWeight || null,
                hangingWeight: csvRow.hangingWeight || null,
                processor: csvRow.processor || null,
                buyer: csvRow.buyer || null,
                pricePerLb: csvRow.pricePerLb || null,
              });
            } catch (error: any) {
              result.failed++;
              result.errors.push({
                row: i + 1,
                data: row,
                error: error.message || "Validation failed"
              });
            }
          }
          
          if (validRecords.length > 0) {
            await storage.bulkCreateSlaughterRecords(validRecords);
            result.success = validRecords.length;
          }
          break;
        }

        case "notes": {
          const validNotes: InsertNote[] = [];

          for (let i = 0; i < parsed.data.length; i++) {
            const row = parsed.data[i];
            try {
              const csvRow: CsvNoteRow = csvNoteSchema.parse(row);
              const animal = await storage.getAnimalByTagNumber(csvRow.tagNumber);
              if (!animal) {
                throw new Error("Animal not found for tagNumber");
              }
              const normalizedNoteDate = normalizeDateInput(csvRow.noteDate);
              validNotes.push({
                animalId: animal.id,
                note: csvRow.note,
                noteDate: normalizedNoteDate,
              });
            } catch (error: any) {
              result.failed++;
              result.errors.push({
                row: i + 1,
                data: row,
                error: error.message || "Validation failed",
              });
            }
          }

          if (validNotes.length > 0) {
            await storage.bulkCreateNotes(validNotes);
            result.success = validNotes.length;
          }
          break;
        }

        default:
          res.status(400).json({ message: "Invalid import type" });
          return;
      }

      res.json(result);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  const httpServer = createServer(app);

  return httpServer;
}
