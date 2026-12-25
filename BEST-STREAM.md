# Best Stream

Fork of [AIOStreams](https://github.com/Viren070/AIOStreams) v2.37.0 that adds one row, `⭐ Best Stream`, above the normal list. The normal list is not changed.

## How it picks

Ranking is in `packages/core/src/streams/best.ts`.

- 4K first, then 1440p and 1080p. 4K must be 5 to 45 Mbps; 10 to 30 scores best. Remuxes are never picked.
- HDR is preferred. Dolby Vision needs an HDR base layer; profile 5 and "DV only" files are never picked.
- QxR releases get a bonus, recognised by tag or by the encoder's signature (Tigole, SAMPA, Silence and others).
- English or original audio, then English subtitles. Foreign dubs are avoided.
- Upscales, 3D, 60 fps conversions and formats TVs cannot decode (4:4:4, 10-bit AVC) are skipped.
- Only cached files, and only files whose title, year and episode match.

Your own filters still apply, except the size limit and the Dolby Vision exclusion. If nothing passes, it ranks the normal list.

## How it plays

The row links to `/stremio/<id>/<password>/stream/best/<type>/<id>.json`. Opening it checks the pick, falls back through up to six releases, and redirects to the first that works. It stays on the same file while you seek.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `BEST_STREAM` | on | `off` hides the row |
| `BEST_STREAM_MAX_MBPS` | `45` | 4K releases above this are never picked |
| `BEST_STREAM_GROUPS` | empty | extra favoured release groups, comma separated |

## Build

```
pnpm install --frozen-lockfile
pnpm -F core build && pnpm -F server build
docker build -f Dockerfile.best -t aiostreams-best .
```

Tests: `cd packages/core && npx tsx --test --import ./test/setup.ts src/streams/best.test.ts`
