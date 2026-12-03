import { EXTENSION, MAX_IMAGE_BYTES, sniffImage, type StoredType } from "../storage/images";

/** Same limit as the frontend's sign-up form and as prescription photos. */
export const MAX_LICENCE_BYTES = MAX_IMAGE_BYTES;

/** The length of a data URL holding MAX_LICENCE_BYTES, with room for its "data:…;base64," prefix. */
export const MAX_LICENCE_DATA_URL_LENGTH = Math.ceil(MAX_LICENCE_BYTES / 3) * 4 + 200;

export interface LicenceFile {
  bytes: Buffer;
  type: StoredType;
  extension: string;
}

/**
 * Reads the licence document the frontend sends as a data URL
 * ("data:application/pdf;base64,…", what FileReader.readAsDataURL gives).
 * A licence can be a PDF or a photo; the type comes from the file's first
 * bytes (sniffImage for photos), never from its name or the browser's label.
 */
export function parseLicenceFile(dataUrl: string): { file: LicenceFile } | { error: string } {
  const comma = dataUrl.indexOf(",");
  const header = comma === -1 ? "" : dataUrl.slice(0, comma);
  if (!header.startsWith("data:") || !header.endsWith(";base64")) return { error: "must be a base64 data URL" };

  const base64 = dataUrl.slice(comma + 1);
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) return { error: "is not valid base64" };

  const bytes = Buffer.from(base64, "base64");
  if (bytes.length === 0) return { error: "is empty" };
  if (bytes.length > MAX_LICENCE_BYTES) return { error: "must be under 5 MB" };

  if (bytes.subarray(0, 5).toString("latin1") === "%PDF-") return { file: { bytes, type: "application/pdf", extension: "pdf" } };
  const image = sniffImage(bytes);
  if (image) return { file: { bytes, type: image, extension: EXTENSION[image] } };
  return { error: "must be a PDF, JPEG, PNG or WebP file" };
}
