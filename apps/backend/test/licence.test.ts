/**
 * Unit tests for reading the licence document sent at sign-up. No database
 * or keys needed:
 *   npx tsx --test test/licence.test.ts
 * Storing it is the shared ImageStore, tested in storage.test.ts.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { MAX_LICENCE_BYTES, parseLicenceFile } from "../src/auth/licence-file";

const dataUrl = (type: string, content: string | Buffer) => `data:${type};base64,${Buffer.from(content).toString("base64")}`;

const PDF = "%PDF-1.4\n%%EOF\n";
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 ")]);

describe("parseLicenceFile", () => {
  test("accepts PDFs and photos, and reads the type from the bytes", () => {
    const cases: [string, string | Buffer, string, string][] = [
      ["application/pdf", PDF, "application/pdf", "pdf"],
      ["image/jpeg", JPEG, "image/jpeg", "jpg"],
      ["image/png", PNG, "image/png", "png"],
      ["image/webp", WEBP, "image/webp", "webp"],
      ["application/octet-stream", PDF, "application/pdf", "pdf"], // what the browser claims doesn't matter
    ];
    for (const [claimed, content, type, extension] of cases) {
      const result = parseLicenceFile(dataUrl(claimed, content));
      assert.ok("file" in result, claimed);
      assert.equal(result.file.type, type);
      assert.equal(result.file.extension, extension);
      assert.deepEqual(result.file.bytes, Buffer.from(content));
    }
  });

  test("refuses anything else", () => {
    const cases = {
      "plain text": dataUrl("application/pdf", "hello"),
      "an HTML page": dataUrl("image/png", "<html><script>alert(1)</script>"),
      "not a data URL": "licence.pdf",
      "not base64": "data:application/pdf;base64,@@@@",
      "no base64 marker": `data:application/pdf,${PDF}`,
      empty: "data:application/pdf;base64,",
      "over 5 MB": dataUrl("application/pdf", Buffer.concat([Buffer.from(PDF), Buffer.alloc(MAX_LICENCE_BYTES)])),
    };
    for (const [name, value] of Object.entries(cases)) {
      assert.ok("error" in parseLicenceFile(value), name);
    }
  });
});
