import { raw, Router, type Request, type Response } from "express";
import { isAdmin } from "./auth";
import { storage } from "./storage";
import { animalPhotoMaxBytes } from "@shared/animalPhotos";
import { AnimalPhotoError, listAnimalPhotos, listAnimalsWithPhotos, readAnimalPhoto, removeAnimalPhoto, saveAnimalPhoto } from "./animalPhotoStorage";

const handle = (action: (req: Request, res: Response) => Promise<void>) => async (req: Request, res: Response) => {
  try {
    await action(req, res);
  } catch (error) {
    if (error instanceof AnimalPhotoError) {
      res.status(error.status).json({ message: error.message });
    } else {
      console.error("Animal photo request failed", error);
      res.status(502).json({ message: "Animal photo storage is unavailable. Please try again." });
    }
  }
};

export const animalPhotoIndexRoute = handle(async (_req, res) => {
  res.set("Cache-Control", "private, no-store").json(await listAnimalsWithPhotos());
});

export function animalPhotoRoutes() {
  const router = Router({ mergeParams: true });
  router.use(isAdmin);
  router.use(async (req, res, next) => {
    try {
      if (!await storage.getAnimalById(req.params.animalId)) {
        return res.status(404).json({ message: "Animal not found." });
      }
      next();
    } catch (error) {
      next(error);
    }
  });

  router.get("/", handle(async (req, res) => {
    res.set("Cache-Control", "private, no-store").json(await listAnimalPhotos(req.params.animalId));
  }));

  router.post("/", raw({ type: "application/octet-stream", limit: animalPhotoMaxBytes, inflate: false }), handle(async (req, res) => {
    if (!Buffer.isBuffer(req.body)) {
      throw new AnimalPhotoError(400, "Choose a photo to upload.");
    }
    const filename = typeof req.query.filename === "string" ? req.query.filename : "photo.jpg";
    const id = await saveAnimalPhoto(req.params.animalId, filename, req.body);
    res.status(201).json({ id });
  }));

  router.get("/:photoId/:size", handle(async (req, res) => {
    const { animalId, photoId, size } = req.params;
    if (size !== "full" && size !== "thumbnail") throw new AnimalPhotoError(404, "Photo not found.");
    const image = await readAnimalPhoto(animalId, photoId, size === "thumbnail");
    res.type("jpeg").set({ "Cache-Control": "private, no-cache", "X-Content-Type-Options": "nosniff" }).send(image);
  }));

  router.delete("/:photoId", handle(async (req, res) => {
    await removeAnimalPhoto(req.params.animalId, req.params.photoId);
    res.status(204).end();
  }));

  return router;
}
