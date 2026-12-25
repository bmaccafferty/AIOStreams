import { createLogger, Cache } from '../utils/index.js';
import { config as appConfig } from '../config/index.js';
import type { AIOStream, ParsedStream } from '../db/index.js';
import { PLAYBACK_PATH_PREFIX } from '../debrid/utils.js';
import { describeBestStream } from '../streams/best.js';
import { resolveExternalTarget } from './failover.js';

const logger = createLogger('best-stream');

/** Ranked playback URLs of one title, kept for as long as a film lasts. */
type Candidates = { url: string; filename?: string }[];
const candidateCache = Cache.getInstance<string, Candidates>(
  'best-stream-candidates',
  2000,
  'memory'
);
const CANDIDATE_TTL = 6 * 60 * 60;

/** The copy a viewer is playing. Players reopen the link on every seek. */
type Playing = { url: string; index: number; checkedAt: number };
const playingCache = Cache.getInstance<string, Playing>(
  'best-stream-playing',
  2000,
  'memory'
);
const PLAYING_TTL = 6 * 60 * 60;
const RECHECK_MS = 2 * 60 * 1000;

const keyOf = (uuid: string | undefined, type: string, id: string) =>
  `${uuid}:${type}:${id}`;

const inFlight = new Map<string, Promise<string | undefined>>();

/** Builds the row shown above the normal list, or undefined without a pick. */
export async function createBestStreamRow(
  picks: ParsedStream[] | undefined,
  options: {
    uuid?: string;
    encryptedPassword?: string;
    type: string;
    id: string;
    runtimeMinutes?: number;
    autoPlay: boolean;
  }
): Promise<AIOStream | undefined> {
  const [best] = picks ?? [];
  const { uuid, encryptedPassword, type, id } = options;
  if (!best || !uuid || !encryptedPassword) return undefined;

  await candidateCache.set(
    keyOf(uuid, type, id),
    picks!.map(({ url, filename }) => ({ url: url!, filename })),
    CANDIDATE_TTL
  );
  return {
    name: '⭐ Best Stream',
    description: describeBestStream(best, options.runtimeMinutes),
    // Ends in .json so it stays inside the usual /stream/*.json proxy rules.
    url: `${appConfig.bootstrap.baseUrl}/stremio/${uuid}/${encodeURIComponent(
      encryptedPassword
    )}/stream/best/${encodeURIComponent(type)}/${encodeURIComponent(id)}.json`,
    behaviorHints: {
      // One shared group, so the next episode starts with its own best stream.
      bingeGroup: options.autoPlay
        ? `${appConfig.branding.addonId}|best`
        : undefined,
      filename: best.filename,
      videoSize: best.size,
      videoHash: best.videoHash,
      notWebReady: best.notWebReady,
    },
  } as AIOStream;
}

export const getBestCandidates = (
  uuid: string | undefined,
  type: string,
  id: string
) => candidateCache.get(keyOf(uuid, type, id));

async function open(url: string, clientIp?: string) {
  // Our own playback links already have failover behind them.
  if (url.includes(PLAYBACK_PATH_PREFIX)) return url;
  return resolveExternalTarget(url, { clientIp });
}

/** First candidate that really opens. Stays on the same file while it works. */
export function resolveBestStream(
  uuid: string | undefined,
  type: string,
  id: string,
  candidates: Candidates,
  clientIp?: string
): Promise<string | undefined> {
  const key = `${keyOf(uuid, type, id)}:${clientIp ?? ''}`;
  const running = inFlight.get(key);
  if (running) return running;

  const job = (async () => {
    const playing = await playingCache.get(key);
    if (playing) {
      if (Date.now() - playing.checkedAt < RECHECK_MS) return playing.url;
      try {
        await open(playing.url, clientIp);
        await playingCache.set(
          key,
          { ...playing, checkedAt: Date.now() },
          PLAYING_TTL
        );
        return playing.url;
      } catch {
        // The direct link expired. The loop below asks for a fresh one.
      }
    }
    // Same file first: switching mid-film would lose the viewer's place.
    const order = candidates.map((_, index) => index);
    if (playing && playing.index < candidates.length) {
      order.splice(order.indexOf(playing.index), 1);
      order.unshift(playing.index);
    }
    for (const index of order) {
      const { url, filename } = candidates[index];
      try {
        const target = await open(url, clientIp);
        if (!target) continue;
        await playingCache.set(
          key,
          { url: target, index, checkedAt: Date.now() },
          PLAYING_TTL
        );
        logger.info({ type, id, filename, index }, 'best stream opened');
        return target;
      } catch (error) {
        logger.warn(
          {
            type,
            id,
            filename,
            error: error instanceof Error ? error.message : String(error),
          },
          'best stream candidate failed, trying the next one'
        );
      }
    }
    return undefined;
  })().finally(() => inFlight.delete(key));

  inFlight.set(key, job);
  return job;
}
