import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { makeThumbnail, THUMBNAIL_MAX_SIDE } from '../../src/lib/thumbnail';

// T-146 follow-up: link preview images are shrunk on the server before they are stored.

const image = (width: number, height: number, format: 'png' | 'jpeg' | 'gif' = 'png') =>
  sharp({ create: { width, height, channels: 3, background: '#25d366' } })[format]().toBuffer();

describe('makeThumbnail', () => {
  it('shrinks a large image to a WebP no bigger than 600 px on its longest side', async () => {
    const out = await makeThumbnail(await image(2400, 1200));
    expect(out).not.toBeNull();
    const meta = await sharp(out!).metadata();
    expect(meta.format).toBe('webp');
    expect(meta.width).toBe(THUMBNAIL_MAX_SIDE);
    expect(meta.height).toBe(300);
  });

  it('never enlarges a small image', async () => {
    const meta = await sharp((await makeThumbnail(await image(120, 80, 'jpeg')))!).metadata();
    expect([meta.width, meta.height]).toEqual([120, 80]);
  });

  it('drops metadata such as EXIF', async () => {
    const withExif = await sharp(await image(200, 200, 'jpeg'))
      .withMetadata({ exif: { IFD0: { Copyright: 'secret-location' } } })
      .jpeg()
      .toBuffer();
    expect((await sharp(withExif).metadata()).exif).toBeDefined();
    const meta = await sharp((await makeThumbnail(withExif))!).metadata();
    expect(meta.exif).toBeUndefined();
  });

  it('gives null for bytes that are not an image', async () => {
    expect(await makeThumbnail(Buffer.from('definitely not an image'))).toBeNull();
    expect(await makeThumbnail(Buffer.alloc(0))).toBeNull();
  });

  it('refuses an image whose decoded size is far too large (decompression bomb)', async () => {
    // 10000 x 10000 = 100 megapixels, well over the 24 megapixel limit, yet a tiny PNG file.
    const bomb = await sharp({ create: { width: 10000, height: 10000, channels: 3, background: '#000000' } })
      .png({ compressionLevel: 9 })
      .toBuffer();
    expect(await makeThumbnail(bomb)).toBeNull();
  });
});
