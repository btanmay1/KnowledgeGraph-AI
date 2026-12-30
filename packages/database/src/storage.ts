import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectsCommand, ListObjectsV2Command, HeadBucketCommand } from '@aws-sdk/client-s3';
import type { Config } from '@kg/shared';

export interface ObjectStore {
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  get(key: string): Promise<Buffer>;
  deletePrefix(prefix: string): Promise<void>;
  health(): Promise<void>;
}

/** Keys are built by the server from UUIDs, but are checked again here. */
function safeKey(key: string) {
  if (!/^[A-Za-z0-9/_.-]+$/.test(key) || key.split('/').some((p) => p === '..' || p === '.' || p === '')) throw new Error('Invalid object key');
  return key;
}

export class FilesystemStore implements ObjectStore {
  private root: string;
  constructor(root: string) { this.root = path.resolve(root); }
  async put(key: string, body: Buffer) {
    const file = path.join(this.root, safeKey(key));
    await mkdir(path.dirname(file), { recursive: true, mode: 0o750 });
    const tmp = `${file}.${randomUUID()}.tmp`;
    await writeFile(tmp, body, { mode: 0o640 });
    await rename(tmp, file); // readers never see a partial object
  }
  get(key: string) { return readFile(path.join(this.root, safeKey(key))); }
  async deletePrefix(prefix: string) { await rm(path.join(this.root, safeKey(prefix)), { recursive: true, force: true }); }
  async health() { await mkdir(this.root, { recursive: true }); }
}

export class S3Store implements ObjectStore {
  private client: S3Client;
  constructor(private bucket: string, region: string, endpoint?: string) {
    this.client = new S3Client({ region, endpoint, forcePathStyle: !!endpoint });
  }
  async put(key: string, body: Buffer, contentType: string) {
    await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: safeKey(key), Body: body, ContentType: contentType }));
  }
  async get(key: string) {
    const r = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: safeKey(key) }));
    return Buffer.from(await r.Body!.transformToByteArray());
  }
  async deletePrefix(prefix: string) {
    for (;;) {
      const l = await this.client.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: `${safeKey(prefix)}/` }));
      if (!l.Contents?.length) return;
      await this.client.send(new DeleteObjectsCommand({ Bucket: this.bucket, Delete: { Objects: l.Contents.map((o) => ({ Key: o.Key! })) } }));
    }
  }
  async health() { await this.client.send(new HeadBucketCommand({ Bucket: this.bucket })); }
}

export function createStore(c: Config): ObjectStore {
  return c.STORAGE_DRIVER === 's3' ? new S3Store(c.S3_BUCKET, c.S3_REGION, c.S3_ENDPOINT) : new FilesystemStore(c.STORAGE_PATH);
}
export const versionPrefix = (org: string, kb: string, doc: string, version: string) => `${org}/${kb}/${doc}/${version}`;
export const docPrefix = (org: string, kb: string, doc: string) => `${org}/${kb}/${doc}`;
