import { createHash } from 'crypto';
import type { Actor } from '../../authz/types';
import { fetchHtml, fetchImage } from '../../lib/safeFetch';
import { presignDownload, putObject } from '../../lib/storage';
import { makeThumbnail } from '../../lib/thumbnail';
import { parseImageUrl, parsePreview, type Preview } from './linkPreview.parse';
import { loadFor } from './messageAction.service';
import { limitPreview } from './rateLimits';
import { linksIn } from './shared.service';

// A preview is a title, a description and the page's image, read by the server from the page the link points
// to. No markup or script from that page reaches the browser, and the browser never loads the outside image:
// the server fetches it (same guards, raster images only, at most 1 MB), shrinks it to a 600 px WebP without
// metadata, stores that in S3 and hands out a short
// presigned link (T-146). Results are kept 24 hours (an answer of "no preview" for 1 hour), so a link shared
// in a busy group is fetched once.
const HIT_MS = 24 * 60 * 60 * 1000;
const MISS_MS = 60 * 60 * 1000;
const MAX_ENTRIES = 500;

export type PreviewView = Preview & { imageUrl: string | null };

type Cached = { preview: Preview; imageKey: string | null } | null;
type Entry = { at: number; ttl: number; value: Cached };
const cache = new Map<string, Entry>();

export const clearPreviewCache = () => cache.clear();

const remember = (url: string, value: Cached) => {
  if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value as string); // the oldest
  cache.set(url, { at: Date.now(), ttl: value ? HIT_MS : MISS_MS, value });
};

/**
 * Fetches the page's image, shrinks it to a small WebP thumbnail and stores that. Any failure (blocked, not an
 * image, too big, unreadable, S3 down) gives null: text only. The original bytes are never stored.
 */
const storeImage = async (imageUrl: string | null): Promise<string | null> => {
  if (!imageUrl) return null;
  const image = await fetchImage(imageUrl);
  if (!image) return null;
  const thumb = await makeThumbnail(image.bytes);
  if (!thumb) return null;
  const key = `LINK_PREVIEW/${createHash('sha256').update(image.url).digest('hex')}.webp`;
  try {
    await putObject(key, thumb, 'image/webp');
    return key;
  } catch (err) {
    console.warn('Link preview image not stored', (err as Error).message);
    return null;
  }
};

const view = async (value: Cached): Promise<PreviewView | null> => {
  if (!value) return null;
  let imageUrl: string | null = null;
  if (value.imageKey) imageUrl = await presignDownload(value.imageKey).catch(() => null);
  return { ...value.preview, imageUrl };
};

/** The preview of the first link in a message the caller can read, or null. */
export const getLinkPreview = async (actor: Actor, messageId: string): Promise<{ preview: PreviewView | null }> => {
  const { row } = await loadFor(actor, messageId); // a non-member gets the same 404 as a missing message
  if (row.deletedAt || !row.body) return { preview: null };
  const url = linksIn(row.body)[0];
  if (!url) return { preview: null };

  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < hit.ttl) return { preview: await view(hit.value) };

  await limitPreview(actor.id); // only a real fetch counts against the person
  const page = await fetchHtml(url);
  const preview = page ? parsePreview(page.html, page.url) : null;
  const value: Cached = preview && page ? { preview, imageKey: await storeImage(parseImageUrl(page.html, page.url)) } : null;
  remember(url, value);
  return { preview: await view(value) };
};
