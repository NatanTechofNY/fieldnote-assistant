import type { Db } from "./types.ts";

// Local databases keep using their directory. A Worker registers a durable
// outbox, so sync transactions never suspend halfway through saving a message.
export interface PictureStorage {
  size(name: string): number | undefined;
  write(name: string, bytes: Buffer): void;
  read(name: string): Promise<Buffer | undefined>;
  remove(name: string): void;
  sweep(graceMs: number): number;
}
export const pictureStores = new WeakMap<Db, PictureStorage>();
