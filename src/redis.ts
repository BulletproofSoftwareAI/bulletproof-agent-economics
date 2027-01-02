// =============================================================================
// src/redis.ts — Redis connection with econ: key prefix
// =============================================================================

import { Redis } from 'ioredis';
import { config } from './config.js';

let redis: Redis | null = null;
let subscriber: Redis | null = null;

export function getRedis(): Redis {
  if (!redis) {
    redis = new Redis(config.redisUrl, {
      keyPrefix: config.redisKeyPrefix,
      maxRetriesPerRequest: 3,
      retryStrategy(times: number) {
        const delay = Math.min(times * 200, 3000);
        return delay;
      },
      lazyConnect: false,
    });

    redis.on('error', (err: Error) => {
      console.error('[redis] Connection error:', err.message);
    });
  }
  return redis;
}

/**
 * Get a separate Redis instance for pub/sub subscriber.
 * ioredis requires a dedicated connection for subscriptions.
 */
export function getSubscriber(): Redis {
  if (!subscriber) {
    subscriber = new Redis(config.redisUrl, {
      keyPrefix: config.redisKeyPrefix,
      maxRetriesPerRequest: 3,
      lazyConnect: false,
    });

    subscriber.on('error', (err: Error) => {
      console.error('[redis:subscriber] Connection error:', err.message);
    });
  }
  return subscriber;
}

export async function closeRedis(): Promise<void> {
  if (redis) {
    redis.disconnect();
    redis = null;
  }
  if (subscriber) {
    subscriber.disconnect();
    subscriber = null;
  }
}
