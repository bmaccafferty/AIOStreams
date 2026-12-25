import type { ParsedStream, UserData } from '../db/schemas.js';

/**
 * Best Stream (fork feature): picks one dependable release per title.
 *
 * Wanted: 2160p at a solid bitrate that is well below a remux, HDR preferred,
 * Dolby Vision only when the release also carries an HDR10 base layer, English
 * audio and subtitles preferred, QxR encodes favoured.
 *
 * Environment:
 *   BEST_STREAM=off            hide the row
 *   BEST_STREAM_MAX_MBPS=45    2160p releases above this are never picked
 *   BEST_STREAM_GROUPS=A,B     extra favoured release groups
 */
export const bestStreamEnabled = () =>
  !/^(off|false|0|no)$/i.test(process.env.BEST_STREAM?.trim() ?? '');

export const BEST_STREAM_LIMIT = 6;

type BitrateBand = { min: number; low: number; high: number; max: number };

/** Mbps. Full marks between low and high, never outside min..max. */
const bitrateBand = (resolution: string | undefined): BitrateBand => {
  if (resolution === '2160p') {
    const max = Number(process.env.BEST_STREAM_MAX_MBPS) || 45;
    return { min: 5, low: 10, high: Math.min(30, max), max };
  }
  if (resolution === '1440p') return { min: 3, low: 7, high: 20, max: 30 };
  if (resolution === '1080p') return { min: 1.5, low: 4, high: 15, max: 25 };
  return { min: 0.5, low: 1.5, high: 8, max: 15 };
};

const RESOLUTION_SCORE: Record<string, number> = {
  '2160p': 1000,
  '1440p': 550,
  '1080p': 500,
  '720p': 100,
};

const QUALITY_SCORE: Record<string, number> = {
  BluRay: 60,
  'WEB-DL': 50,
  WEBRip: 15,
};

// QxR encoders sign with their own name, usually as the last word:
// "Dune (2021) (2160p BluRay x265 10bit HDR Tigole).mkv"
const QXR_ENCODERS =
  'afm72|Bandi|Bluespots|Celdra|FreetheFish|Garshasp|Ghost|ImE|Joy|Kappa|Langbard|LION|Panda|MONOLITH|Natty|r00t|RCVR|RZeroX|SAMPA|Silence|t3nzin|Tigole|YOGI';
const QXR_TAG = /(?:^|[\s.\-_[(])QxR(?=$|[\s.\-_\])])/i;
const QXR_SIGNATURE = new RegExp(
  `x265.*[\\s.\\-_]((?:${QXR_ENCODERS}))\\)?(?:[\\s._]*(?:REPACK|PROPER))?(?:[\\s._]*\\[?QxR\\]?)?(?:\\.(?:mkv|mp4))?$`,
  'i'
);

const names = (stream: ParsedStream) =>
  [stream.filename, stream.folderName].filter((n): n is string => !!n);

/** "QxR", "QxR (Tigole)" or undefined. */
export function qxrLabel(stream: ParsedStream): string | undefined {
  for (const name of names(stream)) {
    const encoder = name.match(QXR_SIGNATURE)?.[1];
    if (encoder) return `QxR (${encoder})`;
  }
  const tagged =
    names(stream).some((name) => QXR_TAG.test(name)) ||
    /^qxr$/i.test(stream.parsedFile?.releaseGroup ?? '');
  return tagged ? 'QxR' : undefined;
}

const has = (list: string[] | undefined, ...wanted: string[]) =>
  !!list?.some((item) => wanted.includes(item));

const hdrTag = (tags: string[] | undefined) =>
  ['HDR10+', 'HDR10', 'HDR', 'HLG'].find((tag) => tags?.includes(tag));

/** Profile 5 (and anything Dolby Vision without an HDR tag) has no HDR10 base. */
const NO_FALLBACK_DV =
  /(?:do?vi?|dolby[ ._-]?vision)[ ._-]*(?:p|profile)[ ._-]*5\b/i;

// Altered pictures and side-by-side 3D: large files that are not better ones.
const ALTERED =
  /(?:^|[^a-z0-9])(?:up-?scaled?|ai[ ._-]?enhanced|ai[ ._-]?upscaled?|regraded?|open[ ._-]?matte|60[ ._-]?fps|hfr|(?:h|half|full|f)[ ._-]?(?:sbs|ou)|3d|fan[ ._-]?edit|sample|trailer)(?![a-z0-9])/i;
const REMUX =
  /(?:^|[^a-z0-9])(?:remux|bdmv|complete[ ._-]?(?:uhd[ ._-]?)?blu-?ray)(?![a-z0-9])/i;

// TVs and streaming sticks only decode 4:2:0 HEVC and 8-bit AVC in hardware.
const UNDECODABLE =
  /yuv4(?:44|22)|4[:.]4[:.]4|4[:.]2[:.]2|(?:^|[^a-z0-9])hi10p?(?![a-z0-9])/i;

export function mbps(
  stream: ParsedStream,
  runtimeMinutes?: number
): number | undefined {
  if (stream.bitrate && Number.isFinite(stream.bitrate)) {
    return stream.bitrate / 1_000_000;
  }
  if (stream.size && runtimeMinutes) {
    return (stream.size * 8) / (runtimeMinutes * 60) / 1_000_000;
  }
  return undefined;
}

// Dub notes the filename parser does not turn into a language.
const CHINESE_DUB = /[中国粤台][配语語]|配音/;
const RUSSIAN_DUB = /дубл|озвуч|многоголос/i;
const OTHER_SCRIPT = /[\u0400-\u04ff\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af]/;

/** English or original audio is fine; dubs into anything else are not. */
function audioScore(stream: ParsedStream, originalLanguage?: string): number {
  const text = names(stream).join(' ');
  if (
    (CHINESE_DUB.test(text) && originalLanguage !== 'Chinese') ||
    (RUSSIAN_DUB.test(text) && originalLanguage !== 'Russian')
  ) {
    return -700;
  }
  const audio = stream.parsedFile!.languages.filter(
    (lang) => lang !== 'Unknown'
  );
  const wanted = ['English', 'Original', originalLanguage];
  const mixed = ['Multi', 'Dual Audio'];
  const good = audio.some((lang) => wanted.includes(lang));
  if (audio.length === 0) {
    const native = ['Chinese', 'Japanese', 'Korean', 'Russian'];
    return OTHER_SCRIPT.test(text) && !native.includes(originalLanguage ?? '')
      ? -300
      : 0;
  }
  if (!good) return has(audio, ...mixed) ? -140 : -450;
  // Extra dubs often come first in the file, so fewer languages is safer.
  return audio.some((lang) => !wanted.includes(lang) && !mixed.includes(lang))
    ? -70
    : 0;
}

/** Score of a release, or null when it must never be the best stream. */
export function scoreBestStream(
  stream: ParsedStream,
  runtimeMinutes?: number,
  originalLanguage?: string
): number | null {
  const file = stream.parsedFile;
  if (!file || !stream.url) return null;
  if (!['debrid', 'usenet', 'http'].includes(stream.type)) return null;
  if (stream.service && !stream.service.cached) return null;
  if (stream.error) return null;

  const tags = file.visualTags;
  const text = names(stream);
  if (
    has(
      ['BluRay REMUX', 'DVD REMUX', 'CAM', 'TS', 'TC', 'SCR'],
      file.quality ?? ''
    )
  )
    return null;
  if (text.some((name) => REMUX.test(name) || ALTERED.test(name))) return null;
  if (text.some((name) => UNDECODABLE.test(name))) return null;
  if (file.encode === 'AVC' && has(tags, '10bit')) return null;
  if (file.upscaled || file.regraded) return null;
  if (has(tags, '3D', 'AI', 'Upscaled', 'H-OU', 'H-SBS')) return null;

  const hdr = hdrTag(tags);
  const dolbyVision = has(tags, 'DV');
  if (dolbyVision && (!hdr || text.some((name) => NO_FALLBACK_DV.test(name)))) {
    return null;
  }

  const band = bitrateBand(file.resolution);
  const rate = mbps(stream, runtimeMinutes);
  if (rate !== undefined && (rate < band.min || rate > band.max)) return null;

  let score = RESOLUTION_SCORE[file.resolution ?? ''] ?? 0;

  if (hdr) score += hdr === 'HLG' ? 80 : 200;
  // Plain HDR behaves the same on every display, so it wins a tie.
  if (dolbyVision) score -= 10;

  if (qxrLabel(stream)) score += 150;
  const extra = (process.env.BEST_STREAM_GROUPS ?? '')
    .split(',')
    .map((group) => group.trim().toLowerCase())
    .filter(Boolean);
  if (extra.includes(file.releaseGroup?.toLowerCase() ?? '')) score += 100;

  if (rate === undefined) score -= 60;
  else if (rate < band.low) {
    score += 120 * ((rate - band.min) / (band.low - band.min)) - 20;
  } else if (rate <= band.high) {
    // Gently prefer the richer encode inside the comfortable range.
    score += 100 + 30 * ((rate - band.low) / (band.high - band.low));
  } else {
    score += 100 * (1 - (rate - band.high) / (band.max - band.high));
  }

  score += audioScore(stream, originalLanguage);
  if (has(file.subtitles, 'English') || qxrLabel(stream)) score += 50;

  score += QUALITY_SCORE[file.quality ?? ''] ?? 0;
  if (has(file.audioTags, 'Atmos')) score += 10;
  if (has(file.audioChannels, '5.1', '6.1', '7.1')) score += 15;
  if (file.encode === 'AVC' && file.resolution === '2160p') score -= 40;

  // Unsigned files, and MP4 repacks whose Dolby Vision base layer is often not
  // what the name claims, lose to an otherwise similar scene or P2P release.
  if (!file.releaseGroup && !qxrLabel(stream)) score -= 30;
  if (dolbyVision && /\.mp4$/i.test(stream.filename ?? '')) score -= 80;

  return score;
}

/** Best release first, without repeats of the same file. */
export function rankBestStreams(
  streams: ParsedStream[],
  runtimeMinutes?: number,
  originalLanguage?: string,
  limit = BEST_STREAM_LIMIT
): ParsedStream[] {
  const seen = new Set<string>();
  return streams
    .map((stream) => ({
      stream,
      score: scoreBestStream(stream, runtimeMinutes, originalLanguage),
    }))
    .filter(
      (entry): entry is { stream: ParsedStream; score: number } =>
        entry.score !== null
    )
    .sort((a, b) => b.score - a.score)
    .filter(({ stream }) => {
      if (seen.has(stream.url!)) return false;
      seen.add(stream.url!);
      return true;
    })
    .slice(0, limit)
    .map(({ stream }) => stream);
}

/**
 * Copies worth considering, taken before the user's filters run. The filterer
 * edits parsedFile in place, so its arrays are copied.
 */
export function snapshotForBest(streams: ParsedStream[]): ParsedStream[] {
  return streams
    .filter(
      (stream) =>
        stream.url &&
        stream.parsedFile &&
        stream.service?.cached !== false &&
        ['2160p', '1440p', '1080p'].includes(stream.parsedFile.resolution ?? '')
    )
    .map((stream) => ({
      ...stream,
      parsedFile: {
        ...stream.parsedFile!,
        visualTags: [...stream.parsedFile!.visualTags],
        languages: [...stream.parsedFile!.languages],
      },
    }));
}

/**
 * The user's own rules, minus size and Dolby Vision limits (judged more finely
 * above) and plus strict checks that the file really is the requested title.
 */
export function bestStreamUserData(userData: UserData): UserData {
  return {
    ...userData,
    excludedVisualTags: [
      ...(userData.excludedVisualTags ?? []).filter(
        (tag) => !['DV', 'HDR+DV'].includes(tag)
      ),
      'DV Only',
    ],
    size: undefined,
    excludedStreamExpressions: [],
    titleMatching: { enabled: true, mode: 'exact', similarityThreshold: 0.9 },
    yearMatching: { enabled: true, tolerance: 1 },
    seasonEpisodeMatching: { enabled: true, strict: false },
  } as UserData;
}

/** Text shown under the Best Stream row. */
export function describeBestStream(
  stream: ParsedStream,
  runtimeMinutes?: number
): string {
  const file = stream.parsedFile;
  const tags = file?.visualTags;
  const rate = mbps(stream, runtimeMinutes);
  const picture = [
    file?.resolution === '2160p' ? '4K' : file?.resolution,
    [has(tags, 'DV') && 'DV', hdrTag(tags) ?? 'SDR'].filter(Boolean).join('+'),
    file?.quality,
    file?.encode,
  ];
  const details = [
    stream.size && `${(stream.size / 1e9).toFixed(1)} GB`,
    rate && `${rate.toFixed(0)} Mbps`,
    has(file?.subtitles, 'English') && 'EN subs',
  ];
  const line = (parts: unknown[]) => parts.filter(Boolean).join(' · ');
  return [
    line(picture),
    line([qxrLabel(stream) ?? file?.releaseGroup, ...details]),
    stream.filename,
  ]
    .filter(Boolean)
    .join('\n');
}
