import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { ApiError } from "../errors";

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export type ImageType = "image/jpeg" | "image/png" | "image/webp";
export const EXTENSION: Record<ImageType, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
/** What a store can hold: images, and PDFs for pharmacists' licence documents. */
export type StoredType = ImageType | "application/pdf";

/**
 * Prescriptions are health data, so images are never public. Both stores only
 * hand out links that stop working after a few minutes.
 */
export interface ImageStore {
  put(key: string, bytes: Buffer, type: StoredType): Promise<void>;
  signedUrl(key: string, seconds: number): Promise<string>;
  remove(key: string): Promise<void>;
}

/**
 * What the file really is, from its first bytes. The browser's "image/jpeg"
 * label is just text anyone can write, so it isn't trusted.
 */
export function sniffImage(bytes: Buffer): ImageType | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (bytes.length >= 12 && bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return null;
}

/** "data:image/jpeg;base64,/9j/4AAQ..." → the bytes and their real type. */
export function decodeImage(dataUrl: string): { bytes: Buffer; type: ImageType } {
  const match = /^data:[\w/+.-]+;base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl);
  if (!match) throw new ApiError(400, "validation_failed", "image: expected a base64 data URL");

  const bytes = Buffer.from(match[1], "base64");
  if (bytes.length > MAX_IMAGE_BYTES) throw new ApiError(413, "too_large", "image: 5 MB at most");
  const type = sniffImage(bytes);
  if (!type) throw new ApiError(400, "validation_failed", "image: only JPEG, PNG or WebP");
  return { bytes, type };
}

/**
 * For development and tests: files in a folder, served by GET /files/... with
 * an HMAC in the link, the same idea as Chargily's signature.
 */
export class LocalImageStore implements ImageStore {
  constructor(
    private readonly dir: string,
    private readonly secret: string,
  ) {}

  async put(key: string, bytes: Buffer): Promise<void> {
    const file = this.file(key);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }

  async signedUrl(key: string, seconds: number): Promise<string> {
    const expires = Math.floor(Date.now() / 1000) + seconds;
    return `/files/${key}?expires=${expires}&sig=${this.sign(key, expires)}`;
  }

  async remove(key: string): Promise<void> {
    await rm(this.file(key), { force: true });
  }

  /** The file behind a link, or null if the link is wrong or too old. */
  async read(key: string, expires: number, sig: string): Promise<Buffer | null> {
    if (!Number.isInteger(expires) || expires < Date.now() / 1000) return null;
    const expected = Buffer.from(this.sign(key, expires), "hex");
    const given = Buffer.from(sig, "hex");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    return readFile(this.file(key)).catch(() => null);
  }

  private sign(key: string, expires: number): string {
    return createHmac("sha256", this.secret).update(`${key}\n${expires}`).digest("hex");
  }

  // keys are made by our code (prescriptions/<uuid>.jpg), but never let one climb out of the folder
  private file(key: string): string {
    const file = path.resolve(this.dir, key);
    if (!file.startsWith(path.resolve(this.dir) + path.sep)) throw new Error(`bad storage key: ${key}`);
    return file;
  }
}

/**
 * Supabase Storage, private bucket, through its REST API with the service role
 * key. That key bypasses all access rules, so it lives only on the server.
 */
export class SupabaseImageStore implements ImageStore {
  constructor(
    private readonly projectUrl: string,
    private readonly serviceKey: string,
    private readonly bucket: string,
  ) {}

  async put(key: string, bytes: Buffer, type: StoredType): Promise<void> {
    await this.call("POST", `/object/${this.bucket}/${key}`, bytes, { "Content-Type": type, "x-upsert": "false" });
  }

  async signedUrl(key: string, seconds: number): Promise<string> {
    const res = await this.call("POST", `/object/sign/${this.bucket}/${key}`, JSON.stringify({ expiresIn: seconds }), {
      "Content-Type": "application/json",
    });
    const data = (await res.json().catch(() => ({}))) as { signedURL?: string };
    if (!data.signedURL) throw new ApiError(502, "storage_error", "Storage returned no signed link");
    return `${this.projectUrl}/storage/v1${data.signedURL}`;
  }

  async remove(key: string): Promise<void> {
    await this.call("DELETE", `/object/${this.bucket}`, JSON.stringify({ prefixes: [key] }), { "Content-Type": "application/json" });
  }

  private async call(method: string, route: string, body: Buffer | string, headers: Record<string, string>): Promise<Response> {
    let res: Response;
    try {
      res = await fetch(`${this.projectUrl}/storage/v1${route}`, {
        method,
        body,
        headers: { Authorization: `Bearer ${this.serviceKey}`, apikey: this.serviceKey, ...headers },
      });
    } catch {
      throw new ApiError(502, "storage_error", "Storage could not be reached");
    }
    if (!res.ok) throw new ApiError(502, "storage_error", `Storage answered ${res.status}`);
    return res;
  }
}

/** `bucket` lets another kind of file (licence documents) use its own private bucket. */
export function imageStoreFromEnv(env = process.env, bucket = env.PRESCRIPTIONS_BUCKET ?? "prescriptions"): ImageStore {
  if (env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY) {
    return new SupabaseImageStore(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, bucket);
  }
  // without FILES_SECRET the links only work until the API restarts, which is fine on a laptop
  return new LocalImageStore(
    env.UPLOADS_DIR ?? path.resolve(__dirname, "../../.uploads"),
    env.FILES_SECRET ?? randomBytes(32).toString("hex"),
  );
}
