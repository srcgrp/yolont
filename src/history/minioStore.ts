import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import type { AuthorHistory } from "./types.js";

export interface MinioConfig {
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  region?: string;
}

// Stable storage path (existing objects live here) — not renamed with the project.
const KEY_PREFIX = "pr-score/authors/";

/**
 * MinIO is a cache in front of the GitLab-notes history rebuild — it is never
 * the sole source of truth. Any failure here (unreachable endpoint, bad
 * creds) degrades to a cache miss, not a crash; the caller falls back to
 * rebuild.ts.
 */
export class MinioHistoryStore {
  private client: S3Client;

  constructor(private cfg: MinioConfig) {
    this.client = new S3Client({
      endpoint: cfg.endpoint,
      region: cfg.region ?? "us-east-1",
      forcePathStyle: true,
      credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
    });
  }

  private key(author: string): string {
    return `${KEY_PREFIX}${author}.json`;
  }

  async get(author: string): Promise<AuthorHistory | null> {
    try {
      const res = await this.client.send(new GetObjectCommand({ Bucket: this.cfg.bucket, Key: this.key(author) }));
      const body = await res.Body?.transformToString();
      if (!body) return null;
      return JSON.parse(body) as AuthorHistory;
    } catch {
      return null;
    }
  }

  async put(author: string, history: AuthorHistory): Promise<void> {
    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.cfg.bucket,
          Key: this.key(author),
          Body: JSON.stringify(history),
          ContentType: "application/json",
        }),
      );
    } catch (err) {
      console.error(`[yolont] MinIO write failed for author '${author}': ${(err as Error).message}`);
    }
  }
}
