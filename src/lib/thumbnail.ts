import sharp from 'sharp';

/** Largest side of a link preview image, in pixels. */
export const THUMBNAIL_MAX_SIDE = 600;
// A decoded image larger than this is refused before any work, so a small file that expands hugely
// (a "decompression bomb") cannot use up memory.
const MAX_INPUT_PIXELS = 24_000_000;

/**
 * Shrinks an untrusted image to a small WebP: at most 600 px on its longest side, never enlarged, first frame
 * only, turned upright, with every piece of metadata (EXIF, location, colour profile) dropped. Anything the
 * decoder cannot read gives null, and the caller then shows the preview as text only.
 */
export const makeThumbnail = async (bytes: Buffer): Promise<Buffer | null> => {
  try {
    return await sharp(bytes, { limitInputPixels: MAX_INPUT_PIXELS, animated: false, failOn: 'error' })
      .rotate()
      .resize({ width: THUMBNAIL_MAX_SIDE, height: THUMBNAIL_MAX_SIDE, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 75 })
      .toBuffer();
  } catch {
    return null;
  }
};
