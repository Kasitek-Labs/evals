export interface StoredArtifact {
  key: string;
  uri: string;
  size: number;
  sha256: string;
}

export interface ArtifactStore {
  put(key: string, content: Uint8Array | string): Promise<StoredArtifact>;
  get(key: string): Promise<Uint8Array>;
  list(prefix?: string): Promise<string[]>;
  remove(key: string): Promise<void>;
  uri(key: string): string;
}
