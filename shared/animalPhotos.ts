export const animalPhotoMaxBytes = 25 * 1024 * 1024;
export const animalPhotoIndexPath = "/api/animal-photos/animal-ids";

export interface AnimalPhoto {
  id: string;
  filename: string;
  uploadedAt: string;
}
