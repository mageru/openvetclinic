export const photoTypes = 'image/jpeg,image/png,image/webp';

export async function readPhoto(file: File) {
  if (!photoTypes.split(',').includes(file.type) || file.size > 250 * 1024) {
    throw new Error('Choose a JPEG, PNG or WebP image no larger than 250 KB.');
  }
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('The image could not be read.'));
    reader.readAsDataURL(file);
  });
}
