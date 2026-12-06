import { createHash } from 'crypto';
import { createConnection, type Socket } from 'node:net';
import SftpClient from 'ssh2-sftp-client';
import { assertAllowedRemotePath } from '../dial-difference-feed-map';
import { hostKeyMatches, sshHostFingerprintSha256 } from './host-key';
import type {
  InventorySftpTransport,
  SftpDownloadedFile,
  SftpListedFile,
} from './sftp-transport';

export type SftpGoClientConfig = {
  host: string;
  port: number;
  username: string;
  password: string;
  /** Required — connection refuses if the server key does not match. */
  hostFingerprintSha256: string;
  readyTimeoutMs?: number;
  operationTimeoutMs?: number;
};

/**
 * Read-only SFTPGo client with strict host-key pinning.
 * Password is held only in memory for the connection lifetime; never logged.
 */
export class SftpGoClient implements InventorySftpTransport {
  private client: SftpClient | null = null;
  private socket: Socket | null = null;

  constructor(private readonly cfg: SftpGoClientConfig) {
    if (!cfg.hostFingerprintSha256?.trim()) {
      throw new Error('sftp_host_fingerprint_required');
    }
  }

  private async ensureConnected(): Promise<SftpClient> {
    if (this.client) return this.client;
    const client = new SftpClient();
    const socket = createConnection({
      host: this.cfg.host,
      port: this.cfg.port,
    });
    const readyTimeoutMs = this.cfg.readyTimeoutMs ?? 20_000;
    try {
      await this.bounded(
        client.connect({
          sock: socket,
          algorithms: { serverHostKey: ['ssh-ed25519'] },
          host: this.cfg.host,
          port: this.cfg.port,
          username: this.cfg.username,
          password: this.cfg.password,
          readyTimeout: readyTimeoutMs,
          // Fail closed on host-key mismatch — never accept a changed key silently.
          hostVerifier: (key: Buffer) => {
            const ok = hostKeyMatches(key, this.cfg.hostFingerprintSha256);
            if (!ok) {
              // Log fingerprint only (not the password).

              console.warn(
                `sftp_host_key_mismatch actual=${sshHostFingerprintSha256(key)}`,
              );
            }
            return ok;
          },
        }),
        'sftp_connect_timeout',
        { socket, timeoutMs: readyTimeoutMs },
      );
    } catch (error) {
      socket.destroy();
      throw error;
    }
    this.client = client;
    this.socket = socket;
    return client;
  }

  async list(remoteDir: string): Promise<SftpListedFile[]> {
    const dir = assertAllowedRemotePath(remoteDir);
    const client = await this.ensureConnected();
    const entries = await this.listDirectory(client, dir);
    return (
      entries
        // Regular files only — never follow remote symlinks (escape risk).
        .filter((e) => e.type === '-')
        .filter((e) => {
          const n = e.name;
          return (
            !n.startsWith('.') &&
            !n.endsWith('.tmp') &&
            !n.endsWith('.partial') &&
            !n.endsWith('~') &&
            !n.endsWith('.filepart')
          );
        })
        .map((e) => ({
          name: e.name,
          remotePath: `${dir.replace(/\/$/, '')}/${e.name}`,
          size: Number(e.size) || 0,
          modifyTimeMs: Number(e.modifyTime) || 0,
        }))
    );
  }

  async download(
    remotePath: string,
    maxBytes: number,
  ): Promise<SftpDownloadedFile> {
    const safe = assertAllowedRemotePath(remotePath);
    const client = await this.ensureConnected();
    const parent = safe.slice(0, safe.lastIndexOf('/')) || '/';
    const name = safe.slice(safe.lastIndexOf('/') + 1);
    const stat = async () =>
      (await this.listDirectory(client, parent)).find(
        (entry) => entry.name === name && entry.type === '-',
      );
    const before = await stat();
    if (!before) throw new Error('sftp_file_missing');
    if (before.size > maxBytes) throw new Error('sftp_file_too_large');
    const unchanged = (observed: typeof before | undefined) =>
      observed?.size === before.size &&
      observed.modifyTime === before.modifyTime;
    await new Promise((resolve) => setTimeout(resolve, 750));
    if (!unchanged(await stat())) throw new Error('sftp_partial_upload');

    const chunks: Buffer[] = [];
    let bytes = 0;
    const stream = client.createReadStream(safe);
    const timer = setTimeout(() => {
      stream.destroy(new Error('sftp_download_timeout'));
      this.socket?.destroy();
    }, 30_000);
    try {
      for await (const chunk of stream) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bytes += buffer.length;
        if (bytes > maxBytes) throw new Error('sftp_file_too_large');
        chunks.push(buffer);
      }
    } finally {
      clearTimeout(timer);
      stream.destroy();
    }
    if (bytes !== before.size || !unchanged(await stat())) {
      throw new Error('sftp_partial_upload');
    }
    const body = Buffer.concat(chunks, bytes);
    return {
      remotePath: safe,
      name,
      size: body.length,
      modifyTimeMs: Number(before.modifyTime) || 0,
      checksumSha256: createHash('sha256').update(body).digest('hex'),
      body,
    };
  }

  private listDirectory(client: SftpClient, path: string) {
    return this.bounded(client.list(path), 'sftp_list_timeout');
  }

  private async bounded<T>(
    operation: Promise<T>,
    code: string,
    {
      socket = this.socket,
      timeoutMs = this.cfg.operationTimeoutMs ?? 10_000,
    } = {},
  ): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        operation,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(code));
            socket?.destroy();
          }, timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async dispose(): Promise<void> {
    if (!this.client) return;
    try {
      await this.bounded(this.client.end(), 'sftp_close_timeout');
    } finally {
      this.socket?.destroy();
      this.socket = null;
      this.client = null;
    }
  }
}
