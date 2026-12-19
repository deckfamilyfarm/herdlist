import { createHash } from "node:crypto";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
  paginateListObjectsV2,
} from "@aws-sdk/client-s3";
import sharp from "sharp";
import type { AnimalPhoto } from "@shared/animalPhotos";
import { animalPhotoMaxBytes } from "@shared/animalPhotos";

const photoIdPattern = /^[0-9a-f]{64}_[a-zA-Z0-9_.-]{1,120}$/;
const photoFormats = new Set(["jpeg", "png", "webp", "heif", "avif"]);
const animalPhotosPrefix = "herdlist/animals/";
const photoPrefix = (animalId: string) => `${animalPhotosPrefix}${animalId}/`;
let client: S3Client | undefined;

export class AnimalPhotoError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

function photoStorage() {
  const { DO_SPACES_ENDPOINT, DO_SPACES_KEY, DO_SPACES_SECRET } = process.env;
  if (!DO_SPACES_ENDPOINT || !DO_SPACES_KEY || !DO_SPACES_SECRET) {
    throw new AnimalPhotoError(503, "Animal photo storage is not configured.");
  }
  client ??= new S3Client({
    region: process.env.DO_SPACES_REGION || "sfo3",
    endpoint: DO_SPACES_ENDPOINT,
    credentials: { accessKeyId: DO_SPACES_KEY, secretAccessKey: DO_SPACES_SECRET },
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
  return { client, Bucket: process.env.HERDLIST_PHOTOS_BUCKET || "herdlist" };
}

function photoKey(animalId: string, photoId: string) {
  if (!photoIdPattern.test(photoId)) throw new AnimalPhotoError(404, "Photo not found.");
  return photoPrefix(animalId) + photoId;
}

export async function listAnimalsWithPhotos(): Promise<string[]> {
  const { client, Bucket } = photoStorage();
  const animalIds = new Set<string>();
  for await (const page of paginateListObjectsV2({ client }, { Bucket, Prefix: animalPhotosPrefix })) {
    for (const object of page.Contents ?? []) {
      if (!object.Key || !object.LastModified) continue;
      const [animalId, photoId, extra] = object.Key.slice(animalPhotosPrefix.length).split("/");
      if (animalId && photoId && extra === undefined && photoIdPattern.test(photoId)) {
        animalIds.add(animalId);
      }
    }
  }
  return Array.from(animalIds);
}

export async function listAnimalPhotos(animalId: string): Promise<AnimalPhoto[]> {
  const { client, Bucket } = photoStorage();
  const Prefix = photoPrefix(animalId);
  const photos: AnimalPhoto[] = [];
  for await (const page of paginateListObjectsV2({ client }, { Bucket, Prefix })) {
    for (const object of page.Contents ?? []) {
      const id = object.Key?.slice(Prefix.length);
      if (id && photoIdPattern.test(id) && object.LastModified) {
        photos.push({ id, filename: id.slice(65), uploadedAt: object.LastModified.toISOString() });
      }
    }
  }
  return photos.sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt) || a.filename.localeCompare(b.filename));
}

export async function saveAnimalPhoto(animalId: string, originalName: string, bytes: Buffer) {
  if (!bytes.length) throw new AnimalPhotoError(400, "Choose a photo to upload.");
  if (bytes.length > animalPhotoMaxBytes) throw new AnimalPhotoError(413, "Photos must be 25 MB or smaller.");
  const { client, Bucket } = photoStorage();
  let image: Buffer;
  try {
    const source = sharp(bytes, { limitInputPixels: 60_000_000 });
    const { format } = await source.metadata();
    if (!format || !photoFormats.has(format)) throw new Error("Unsupported image format");
    image = await source.autoOrient().resize(1024, 1024, { fit: "inside", withoutEnlargement: true })
      .flatten({ background: "#ffffff" }).jpeg({ quality: 86, mozjpeg: true }).toBuffer();
  } catch {
    throw new AnimalPhotoError(422, "Could not read this photo. Try a JPEG, PNG, WebP or AVIF image.");
  }
  const filename = originalName.split(/[\\/]/).pop()?.replace(/[^a-zA-Z0-9_.-]/g, "_").slice(0, 120) || "photo.jpg";
  const id = `${createHash("sha256").update(bytes).digest("hex")}_${filename}`;
  await client.send(new PutObjectCommand({
    Bucket, Key: photoKey(animalId, id), Body: image, ContentType: "image/jpeg", ACL: "private",
  }));
  return id;
}

export async function readAnimalPhoto(animalId: string, photoId: string, thumbnail: boolean) {
  const Key = photoKey(animalId, photoId);
  const { client, Bucket } = photoStorage();
  try {
    const { Body } = await client.send(new GetObjectCommand({ Bucket, Key }));
    if (!Body) throw new AnimalPhotoError(404, "Photo not found.");
    const image = Buffer.from(await Body.transformToByteArray());
    return thumbnail
      ? sharp(image).resize(240, 240, { fit: "inside", withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer()
      : image;
  } catch (error) {
    if (error instanceof Error && error.name === "NoSuchKey") {
      throw new AnimalPhotoError(404, "Photo not found.");
    }
    throw error;
  }
}

export async function removeAnimalPhoto(animalId: string, photoId: string) {
  const Key = photoKey(animalId, photoId);
  const { client, Bucket } = photoStorage();
  await client.send(new DeleteObjectCommand({ Bucket, Key }));
}
