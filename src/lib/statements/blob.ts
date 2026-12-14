// Where the original PDFs are kept: a PRIVATE Vercel Blob store (BLOB_READ_WRITE_TOKEN). Keys are random, so a key says
// nothing about the tenant or the account. Nothing here logs.
import { randomBytes } from "node:crypto";
import { del, get, put } from "@vercel/blob";

export interface FileStore {
  put(key: string, bytes: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  delete(key: string): Promise<void>;
}

export const newBlobKey = () => `statements/${randomBytes(24).toString("hex")}.pdf`;

export class StorageNotConfigured extends Error {
  constructor() {
    super("File storage is not set up (BLOB_READ_WRITE_TOKEN is missing).");
    this.name = "StorageNotConfigured";
  }
}

function token(): string {
  const t = process.env.BLOB_READ_WRITE_TOKEN?.trim();
  if (!t) throw new StorageNotConfigured();
  return t;
}

export const blobStore: FileStore = {
  async put(key, bytes) {
    await put(key, Buffer.from(bytes), { access: "private", contentType: "application/pdf", addRandomSuffix: false, token: token() });
  },
  async get(key) {
    const found = await get(key, { access: "private", useCache: false, token: token() });
    if (!found || found.statusCode !== 200) return null;
    return new Uint8Array(await new Response(found.stream).arrayBuffer());
  },
  async delete(key) {
    await del(key, { token: token() });
  },
};
