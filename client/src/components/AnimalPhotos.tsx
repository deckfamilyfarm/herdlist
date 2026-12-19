import { useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Camera, Trash2 } from "lucide-react";
import { animalPhotoIndexPath, animalPhotoMaxBytes, type AnimalPhoto } from "@shared/animalPhotos";
import { queryClient } from "@/lib/queryClient";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";

async function photoRequest(url: string, options?: RequestInit) {
  const response = await fetch(url, { ...options, credentials: "include" });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(body?.message || "The photo request failed. Please try again.");
  }
  return response;
}

const animalPhotosUrl = (animalId: string) => `/api/animals/${encodeURIComponent(animalId)}/photos`;
const photoUrl = (animalId: string, photo: AnimalPhoto) => `${animalPhotosUrl(animalId)}/${encodeURIComponent(photo.id)}`;

function useAnimalPhotos(animalId: string) {
  const url = animalPhotosUrl(animalId);
  return useQuery<AnimalPhoto[]>({
    queryKey: [url],
    queryFn: async () => (await photoRequest(url)).json(),
    staleTime: 30_000,
  });
}

function AnimalPhotoPreview({ animalId, tagNumber, photo, compact = false }: {
  animalId: string;
  tagNumber: string;
  photo: AnimalPhoto;
  compact?: boolean;
}) {
  const [previewFailed, setPreviewFailed] = useState(false);
  const url = photoUrl(animalId, photo);

  return (
    <Dialog onOpenChange={(open) => { if (open) setPreviewFailed(false); }}>
      <DialogTrigger asChild>
        <button
          type="button"
          className={cn(
            "block bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            compact ? "h-14 w-14 shrink-0 overflow-hidden rounded-md border sm:h-16 sm:w-16" : "aspect-square w-full",
          )}
          aria-label={compact ? `Enlarge photo of tag ${tagNumber}` : `Enlarge ${photo.filename}`}
        >
          <img
            loading={compact ? "eager" : "lazy"}
            className={cn("h-full w-full", compact ? "object-cover" : "object-contain")}
            src={`${url}/thumbnail`}
            alt=""
          />
        </button>
      </DialogTrigger>
      <DialogContent className="w-[calc(100%-1rem)] max-w-[1080px] p-4">
        <DialogTitle className="pr-8">Tag {tagNumber}</DialogTitle>
        <DialogDescription>{photo.filename}</DialogDescription>
        {previewFailed ? <p role="alert">Could not load the photo.</p> : (
          <img className="mx-auto max-h-[75vh] max-w-full object-contain" alt={`Photo of tag ${tagNumber}`}
            src={`${url}/full`} onError={() => setPreviewFailed(true)} />
        )}
      </DialogContent>
    </Dialog>
  );
}

export function AnimalPhotoThumbnail({ animalId, tagNumber }: { animalId: string; tagNumber: string }) {
  const { data: photos } = useAnimalPhotos(animalId);
  const photo = photos?.[0];
  return photo ? <AnimalPhotoPreview key={photo.id} animalId={animalId} tagNumber={tagNumber} photo={photo} compact /> : null;
}

// Keep browser transfers below the reverse proxy's 1 MiB request limit.
async function prepareUpload(file: File): Promise<Blob> {
  const uploadLimit = 950 * 1024;
  if (file.size <= uploadLimit) return file;
  const image = await createImageBitmap(file).catch(() => {
    throw new Error("Could not read this photo. Try a JPEG, PNG, WebP or AVIF image.");
  });
  try {
    const scale = Math.min(1, 1024 / Math.max(image.width, image.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Could not resize this photo.");
    context.fillStyle = "white";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    for (const quality of [0.9, 0.75]) {
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
      if (blob && blob.size <= uploadLimit) return blob;
    }
    throw new Error("Could not resize this photo.");
  } finally {
    image.close();
  }
}

export function AnimalPhotos({ animalId, tagNumber }: { animalId: string; tagNumber: string }) {
  const url = animalPhotosUrl(animalId);
  const queryKey = [url];
  const input = useRef<HTMLInputElement>(null);
  const [remove, setRemove] = useState<AnimalPhoto | null>(null);
  const [progress, setProgress] = useState("");
  const [uploadErrors, setUploadErrors] = useState<string[]>([]);
  const { data: photos = [], isLoading, error, refetch } = useAnimalPhotos(animalId);
  const refreshPhotos = () => Promise.all([
    queryClient.invalidateQueries({ queryKey }),
    queryClient.invalidateQueries({ queryKey: [animalPhotoIndexPath] }),
  ]);

  const upload = useMutation({
    mutationFn: async (files: File[]) => {
      const failures: string[] = [];
      for (let index = 0; index < files.length; index++) {
        const file = files[index];
        setProgress(`Uploading photo ${index + 1} of ${files.length}…`);
        try {
          if (file.size > animalPhotoMaxBytes) throw new Error("Photos must be 25 MB or smaller.");
          await photoRequest(`${url}?${new URLSearchParams({ filename: file.name })}`, {
            method: "POST",
            headers: { "Content-Type": "application/octet-stream" },
            body: await prepareUpload(file),
          });
        } catch (error) {
          failures.push(`${file.name} — ${error instanceof Error ? error.message : "Upload failed."}`);
        }
      }
      setUploadErrors(failures);
      setProgress(failures.length === files.length ? "" : `${files.length - failures.length} photo(s) uploaded.`);
    },
    onSettled: refreshPhotos,
  });

  const deletePhoto = useMutation({
    mutationFn: (photo: AnimalPhoto) => photoRequest(photoUrl(animalId, photo), { method: "DELETE" }),
    onSuccess: async () => {
      setRemove(null);
      await refreshPhotos();
    },
  });

  return (
    <section aria-label="Animal photos" className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <input
          ref={input}
          type="file"
          accept="image/jpeg,image/png,image/webp,image/avif"
          multiple
          hidden
          onChange={(event) => {
            const files = Array.from(event.target.files ?? []);
            event.target.value = "";
            if (!files.length) return;
            setUploadErrors([]);
            upload.mutate(files);
          }}
        />
        <Button type="button" onClick={() => input.current?.click()} disabled={upload.isPending || !!error}>
          <Camera className="mr-2 h-4 w-4" /> Add photos
        </Button>
        <p role="status" className="text-sm text-muted-foreground">{progress}</p>
      </div>
      {uploadErrors.length > 0 && (
        <ul role="alert" className="list-disc space-y-1 pl-5 text-sm text-destructive">
          {uploadErrors.map((message, index) => <li key={index}>{message}</li>)}
        </ul>
      )}
      {isLoading && <p role="status" className="text-sm text-muted-foreground">Loading photos…</p>}
      {error && (
        <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="text-sm text-destructive">{error.message}</p>
          <Button type="button" variant="outline" size="sm" onClick={() => void refetch()}>Retry</Button>
        </div>
      )}
      {!isLoading && !error && photos.length === 0 && (
        <p className="text-sm text-muted-foreground">No photos yet.</p>
      )}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4">
        {photos.map((photo) => (
          <figure className="min-w-0 overflow-hidden rounded-lg border bg-card" key={photo.id}>
            <AnimalPhotoPreview animalId={animalId} tagNumber={tagNumber} photo={photo} />
            <figcaption className="flex items-center justify-between gap-1 p-1 pl-2">
              <span className="truncate text-xs" title={photo.filename}>{photo.filename}</span>
              <Button
                type="button" size="icon" variant="ghost" className="h-8 w-8 shrink-0"
                aria-label={`Remove ${photo.filename}`}
                onClick={() => { deletePhoto.reset(); setRemove(photo); }}
              >
                <Trash2 className="h-4 w-4" />
              </Button>
            </figcaption>
          </figure>
        ))}
      </div>
      <AlertDialog open={!!remove} onOpenChange={(open) => { if (!open && !deletePhoto.isPending) setRemove(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove photo?</AlertDialogTitle>
            <AlertDialogDescription>{remove?.filename} will be removed from tag {tagNumber}.</AlertDialogDescription>
          </AlertDialogHeader>
          {deletePhoto.error && <p role="alert" className="text-sm text-destructive">{deletePhoto.error.message}</p>}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deletePhoto.isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction disabled={deletePhoto.isPending} onClick={(event) => {
              event.preventDefault();
              if (remove) deletePhoto.mutate(remove);
            }}>
              {deletePhoto.isPending ? "Removing…" : "Remove photo"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
