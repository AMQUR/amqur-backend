import { createHash, randomUUID } from 'node:crypto';
import Redis from 'ioredis';

const RETRY_WINDOW_MS = 60_000;
const DELIVERED_WINDOW_MS = 60 * 60_000;
const MAX_LOCAL_INCIDENTS = 200;

const EXTEND_IF_OWNED =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end";

type AlertLease = (delivered: boolean) => Promise<void>;

export class VAutoAlertCooldown {
  private readonly local = new Map<string, number>();

  async claim(
    incident: string,
    redisUrl: string | undefined,
  ): Promise<AlertLease | null> {
    const now = Date.now();
    for (const [key, until] of this.local) {
      if (until <= now) this.local.delete(key);
    }
    if (this.local.has(incident)) return null;
    if (this.local.size >= MAX_LOCAL_INCIDENTS) {
      const oldest = this.local.keys().next().value;
      if (oldest !== undefined) this.local.delete(oldest);
    }
    this.local.set(incident, now + RETRY_WINDOW_MS);
    const markLocal = async (delivered: boolean) => {
      if (delivered) {
        this.local.set(incident, Date.now() + DELIVERED_WINDOW_MS);
      }
    };

    // Redis coordinates delivery across processes. A local cooldown still allows
    // the worker to report the Redis outage itself.
    if (!redisUrl?.trim()) return markLocal;
    const key = `amqur:ops-alert:vauto:${createHash('sha256').update(incident).digest('hex')}`;
    const token = randomUUID();
    const redis = new Redis(redisUrl, {
      lazyConnect: true,
      retryStrategy: () => null,
      connectTimeout: 1_500,
      commandTimeout: 2_000,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
    });
    try {
      await redis.connect();
      if ((await redis.set(key, token, 'PX', RETRY_WINDOW_MS, 'NX')) !== 'OK') {
        redis.disconnect();
        return null;
      }
    } catch {
      redis.disconnect();
      return markLocal;
    }

    return async (delivered) => {
      await markLocal(delivered);
      try {
        if (delivered) {
          await redis.eval(EXTEND_IF_OWNED, 1, key, token, DELIVERED_WINDOW_MS);
        }
      } catch {
        // Preserve the bounded initial lease when Redis becomes unavailable.
      } finally {
        redis.disconnect();
      }
    };
  }
}
