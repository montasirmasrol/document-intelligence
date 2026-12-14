import { mkdir, readFile, writeFile, unlink, access } from "node:fs/promises";
import path from "node:path";

const root = path.resolve(process.env.STORAGE_DIR ?? "./data/uploads");

export interface StorageProvider {
  saveObject(key: string, data: Buffer): Promise<string>;
  readObject(key: string): Promise<Buffer>;
  deleteObject(key: string): Promise<void>;
  healthCheck(): Promise<void>;
}

export class LocalStorageProvider implements StorageProvider {
  private resolve(key: string) {
    const target = path.resolve(root, key);
    if (!target.startsWith(root + path.sep)) throw new Error("Invalid storage key");
    return target;
  }

  async saveObject(key: string, data: Buffer) {
    const target = this.resolve(key);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, data, { flag: "wx", mode: 0o600 });
    return key;
  }

  async readObject(key: string) { return readFile(this.resolve(key)); }

  async deleteObject(key: string) {
    await unlink(this.resolve(key)).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
  }

  async healthCheck() { await mkdir(root, { recursive: true }); await access(root); }
}

export const storageProvider: StorageProvider = new LocalStorageProvider();
export const saveObject = (key: string, data: Buffer) => storageProvider.saveObject(key, data);
export const readObject = (key: string) => storageProvider.readObject(key);
export const deleteObject = (key: string) => storageProvider.deleteObject(key);
export const storageHealthCheck = () => storageProvider.healthCheck();
