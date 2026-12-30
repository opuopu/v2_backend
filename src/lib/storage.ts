import { CopyObjectCommand, DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import config from '../config';

// S3 behind one small adapter. MinIO needs a custom endpoint and path-style addressing.
const client = new S3Client({
  region: config.s3_region,
  credentials: { accessKeyId: config.s3_access_key_id, secretAccessKey: config.s3_secret_access_key },
  ...(config.s3_endpoint ? { endpoint: config.s3_endpoint, forcePathStyle: true } : {}),
});

export const UPLOAD_URL_TTL_SECONDS = 300;
// 10 minutes: 2 minutes was too tight when the server's and the file store's clocks differ a little, and a file
// opened then showed "Access Denied". Every link is still made only after the access check, per person.
export const DOWNLOAD_URL_TTL_SECONDS = 600;

/** A presigned PUT. The type and exact size are signed, so S3 refuses a different file. */
export const presignUpload = (key: string, contentType: string, size: number): Promise<string> =>
  getSignedUrl(
    client,
    new PutObjectCommand({ Bucket: config.s3_bucket, Key: key, ContentType: contentType, ContentLength: size }),
    { expiresIn: UPLOAD_URL_TTL_SECONDS },
  );

export const presignDownload = (key: string): Promise<string> =>
  getSignedUrl(client, new GetObjectCommand({ Bucket: config.s3_bucket, Key: key }), {
    expiresIn: DOWNLOAD_URL_TTL_SECONDS,
  });

/** The stored size and type of an object, or null when it does not exist. */
export const headObject = async (key: string): Promise<{ size: number; contentType: string | null } | null> => {
  try {
    const res = await client.send(new HeadObjectCommand({ Bucket: config.s3_bucket, Key: key }));
    return { size: res.ContentLength ?? 0, contentType: res.ContentType ?? null };
  } catch (err) {
    const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
    if (e.name === 'NotFound' || e.$metadata?.httpStatusCode === 404) return null;
    throw err;
  }
};

/** Copies an object inside the bucket. The type and the rest of its metadata are kept. */
export const copyObject = async (sourceKey: string, destKey: string): Promise<void> => {
  await client.send(
    new CopyObjectCommand({ Bucket: config.s3_bucket, Key: destKey, CopySource: `${config.s3_bucket}/${encodeURIComponent(sourceKey).replace(/%2F/g, '/')}` }),
  );
};

/** Stores bytes the server itself produced (link preview images, T-146). */
export const putObject = async (key: string, bytes: Buffer, contentType: string): Promise<void> => {
  await client.send(new PutObjectCommand({ Bucket: config.s3_bucket, Key: key, Body: bytes, ContentType: contentType, ContentLength: bytes.length }));
};

/** One page (up to 1000) of the objects under a prefix; `next` continues the list. */
export const listObjects = async (prefix: string, next?: string): Promise<{ items: { key: string; lastModified: Date }[]; next?: string }> => {
  const res = await client.send(new ListObjectsV2Command({ Bucket: config.s3_bucket, Prefix: prefix, ContinuationToken: next }));
  return {
    items: (res.Contents ?? []).filter((o) => o.Key && o.LastModified).map((o) => ({ key: o.Key!, lastModified: o.LastModified! })),
    next: res.IsTruncated ? res.NextContinuationToken : undefined,
  };
};

export const deleteObject =async (key: string): Promise<void> => {
  await client.send(new DeleteObjectCommand({ Bucket: config.s3_bucket, Key: key }));
};

/**
 * The bytes and stored type of an object, read on the server (T-315 delivery proof). Null when it does not exist.
 * Throws when the stored size is over maxBytes, before the body is read.
 */
export const getObjectBytes = async (key: string, maxBytes: number): Promise<{ bytes: Buffer; contentType: string | null } | null> => {
  try {
    const res = await client.send(new GetObjectCommand({ Bucket: config.s3_bucket, Key: key }));
    if ((res.ContentLength ?? 0) > maxBytes) throw new Error('object too large');
    const bytes = Buffer.from((await res.Body?.transformToByteArray()) ?? new Uint8Array());
    if (bytes.length > maxBytes) throw new Error('object too large');
    return { bytes, contentType: res.ContentType ?? null };
  } catch (err) {
    const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
    if (e.name === 'NoSuchKey' || e.name === 'NotFound' || e.$metadata?.httpStatusCode === 404) return null;
    throw err;
  }
};
