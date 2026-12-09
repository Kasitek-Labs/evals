import { createHash } from "node:crypto";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import type { ArtifactStore, StoredArtifact } from "./types.js";

export interface S3ArtifactStoreOptions {
  bucket?: string;
  region?: string;
  endpoint?: string;
  prefix?: string;
  forcePathStyle?: boolean;
  accessKeyId?: string;
  secretAccessKey?: string;
  sessionToken?: string;
  client?: S3Client;
}

function trimPrefix(value: string | undefined): string {
  return String(value ?? "").replace(/^\/+|\/+$/g, "");
}

export class S3ArtifactStore implements ArtifactStore {
  readonly bucket: string;
  readonly prefix: string;
  private readonly client: S3Client;

  constructor(options: S3ArtifactStoreOptions = {}) {
    const bucket = options.bucket ?? process.env.EVALS_S3_BUCKET;
    if (!bucket) throw new Error("S3ArtifactStore requires EVALS_S3_BUCKET");
    this.bucket = bucket;
    this.prefix = trimPrefix(options.prefix ?? process.env.EVALS_S3_PREFIX);
    const endpoint = options.endpoint ?? process.env.EVALS_S3_ENDPOINT;
    const accessKeyId = options.accessKeyId ?? process.env.EVALS_S3_ACCESS_KEY_ID;
    const secretAccessKey = options.secretAccessKey ?? process.env.EVALS_S3_SECRET_ACCESS_KEY;
    this.client = options.client ?? new S3Client({
      region: options.region ?? process.env.EVALS_S3_REGION ?? "auto",
      ...(endpoint ? { endpoint } : {}),
      forcePathStyle: options.forcePathStyle ?? process.env.EVALS_S3_FORCE_PATH_STYLE === "true",
      ...(accessKeyId && secretAccessKey
        ? { credentials: { accessKeyId, secretAccessKey, ...(options.sessionToken ?? process.env.EVALS_S3_SESSION_TOKEN ? { sessionToken: options.sessionToken ?? process.env.EVALS_S3_SESSION_TOKEN } : {}) } }
        : {}),
    });
  }

  private fullKey(key: string): string {
    const normalized = key.replaceAll("\\", "/").replace(/^\/+/, "");
    if (!normalized || normalized.includes("..")) throw new Error(`invalid artifact key: ${key}`);
    return this.prefix ? `${this.prefix}/${normalized}` : normalized;
  }

  private relativeKey(key: string): string {
    return this.prefix && key.startsWith(`${this.prefix}/`) ? key.slice(this.prefix.length + 1) : key;
  }

  uri(key: string): string {
    return `s3://${this.bucket}/${this.fullKey(key)}`;
  }

  async put(key: string, content: Uint8Array | string): Promise<StoredArtifact> {
    const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
    const fullKey = this.fullKey(key);
    await this.client.send(new PutObjectCommand({
      Bucket: this.bucket,
      Key: fullKey,
      Body: bytes,
      ContentLength: bytes.byteLength,
    }));
    return {
      key: this.relativeKey(fullKey),
      uri: this.uri(key),
      size: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  }

  async get(key: string): Promise<Uint8Array> {
    const response = await this.client.send(new GetObjectCommand({
      Bucket: this.bucket,
      Key: this.fullKey(key),
    }));
    const body = response.Body as { transformToByteArray(): Promise<Uint8Array> } | undefined;
    if (!body) throw new Error(`artifact not found: ${key}`);
    return new Uint8Array(await body.transformToByteArray());
  }

  async list(prefix = ""): Promise<string[]> {
    const searchPrefix = prefix
      ? `${this.fullKey(prefix)}${prefix.endsWith("/") ? "" : "/"}`
      : this.prefix ? `${this.prefix}/` : "";
    const keys: string[] = [];
    let continuationToken: string | undefined;
    do {
      const response = await this.client.send(new ListObjectsV2Command({
        Bucket: this.bucket,
        Prefix: searchPrefix,
        ...(continuationToken ? { ContinuationToken: continuationToken } : {}),
      }));
      for (const item of response.Contents ?? []) {
        if (item.Key) keys.push(this.relativeKey(item.Key));
      }
      continuationToken = response.IsTruncated ? response.NextContinuationToken : undefined;
    } while (continuationToken);
    return keys.sort();
  }

  async remove(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({
      Bucket: this.bucket,
      Key: this.fullKey(key),
    }));
  }
}
