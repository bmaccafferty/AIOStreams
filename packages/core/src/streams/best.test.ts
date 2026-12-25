import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  bestStreamUserData,
  describeBestStream,
  qxrLabel,
  rankBestStreams,
  scoreBestStream,
  snapshotForBest,
} from './best.js';
import type { ParsedStream, UserData } from '../db/schemas.js';

const RUNTIME = 120;
let n = 0;
/** gb is chosen against a two-hour film: 9 GB = 10 Mbps. */
function make(
  filename: string,
  gb: number,
  file: Record<string, unknown> = {},
  extra: Record<string, unknown> = {}
): ParsedStream {
  return {
    id: String(n),
    url: `https://addon.test/${n++}`,
    type: 'debrid',
    service: { id: 'torbox', cached: true },
    filename,
    size: gb * 1e9,
    parsedFile: {
      resolution: '2160p',
      quality: 'BluRay',
      encode: 'HEVC',
      visualTags: ['HDR10'],
      audioTags: [],
      audioChannels: ['5.1'],
      languages: ['English'],
      ...file,
    },
    ...extra,
  } as unknown as ParsedStream;
}
const first = (...streams: ParsedStream[]) =>
  rankBestStreams(streams, RUNTIME)[0]?.filename;

describe('best stream', () => {
  it('recognises QxR by tag and by encoder signature', () => {
    const label = (name: string) => qxrLabel(make(name, 10));
    assert.equal(
      label('Dune (2021) (2160p BluRay x265 10bit HDR Tigole).mkv'),
      'QxR (Tigole)'
    );
    assert.equal(
      label(
        'Show (2014) S01 (1080p WEB-DL x265 10bit EAC3 5.1 Celdra) REPACK [QxR]'
      ),
      'QxR (Celdra)'
    );
    assert.equal(label('Film.2020.2160p.x265-QxR.mkv'), 'QxR');
    assert.equal(
      label('Silence.2016.2160p.UHD.BluRay.x265-IAMABLE.mkv'),
      undefined
    );
    assert.equal(label('Ghost 1990 2160p BluRay x265 HDR.mkv'), undefined);
    assert.equal(label('Joy.2015.2160p.WEB-DL.H265-FLUX.mkv'), undefined);
  });

  it('never picks remuxes, oversized, tiny or altered files', () => {
    for (const bad of [
      make('A.2160p.REMUX.mkv', 30, { quality: 'BluRay REMUX' }),
      make('A.2160p.UHD.BluRay.REMUX.mkv', 30),
      make('A.2160p.BluRay.x265.mkv', 60),
      make('A.2160p.WEB.mkv', 1),
      make('A.2160p.AI.Enhanced.60FPS.mkv', 20),
      make('A.2160p.UPSCALE.WEB.mkv', 20),
      make('A.2160p.Full.SBS.mkv', 20),
      make('[X] A - 01 (BD 3840x2160 HEVC-YUV444P10 FLACx2).mkv', 20),
      make('A.1080p.Hi10P.mkv', 8, { resolution: '1080p', encode: 'AVC' }),
    ]) {
      assert.equal(scoreBestStream(bad, RUNTIME), null, bad.filename);
    }
  });

  it('does not mistake titles for altered files', () => {
    assert.notEqual(
      scoreBestStream(
        make('AI.Artificial.Intelligence.2001.2160p.mkv', 15),
        RUNTIME
      ),
      null
    );
    assert.notEqual(
      scoreBestStream(make('Step.Up.3.2010.2160p.mkv', 15), RUNTIME),
      null
    );
  });

  it('accepts Dolby Vision only with an HDR base layer', () => {
    assert.equal(
      scoreBestStream(
        make('A.2160p.DV.mkv', 15, { visualTags: ['DV'] }),
        RUNTIME
      ),
      null
    );
    assert.equal(
      scoreBestStream(
        make('A.2160p.DoVi.P5.HDR.mp4', 15, { visualTags: ['DV', 'HDR'] }),
        RUNTIME
      ),
      null
    );
    assert.equal(
      scoreBestStream(
        make('A.2160p.x265.DVp5.mp4', 15, { visualTags: ['DV', 'HDR'] }),
        RUNTIME
      ),
      null
    );
    assert.notEqual(
      scoreBestStream(
        make('A.2160p.DV.HDR10.mkv', 15, { visualTags: ['DV', 'HDR10'] }),
        RUNTIME
      ),
      null
    );
    assert.equal(
      first(make('dv', 15, { visualTags: ['DV', 'HDR10'] }), make('hdr', 15)),
      'hdr'
    );
  });

  it('prefers 4K HDR, then QxR, then a healthy bitrate', () => {
    const qxr = make('A (2020) (2160p BluRay x265 10bit HDR Tigole).mkv', 11);
    const other = make('A.2020.2160p.BluRay.x265.HDR-GRP.mkv', 24);
    const sdr = make('A.2020.2160p.SDR.mkv', 20, { visualTags: ['SDR'] });
    const hd = make('A (2020) (1080p BluRay x265 10bit SAMPA).mkv', 7, {
      resolution: '1080p',
    });
    const thin = make('A.2020.2160p.HDR-tiny.mkv', 5);
    assert.deepEqual(
      rankBestStreams([hd, thin, sdr, other, qxr], RUNTIME).map(
        (s) => s.filename
      ),
      [qxr, other, thin, sdr, hd].map((s) => s.filename)
    );
  });

  it('prefers signed MKV releases over unsigned Dolby Vision MP4 files', () => {
    const tags = { visualTags: ['DV', 'HDR'] };
    const mp4 = make('Show.DV.HDR[X].mp4', 20, {
      ...tags,
      subtitles: ['English'],
    });
    const mkv = make('Show.DV.HDR-FLUX.mkv', 20, {
      ...tags,
      releaseGroup: 'FLUX',
    });
    assert.equal(first(mp4, mkv), 'Show.DV.HDR-FLUX.mkv');
  });

  it('avoids foreign-only audio and prefers plain English releases', () => {
    const spanish = make('es', 20, { languages: ['Spanish'] });
    const dual = make('dual', 20, { languages: ['Italian', 'English'] });
    const english = make('en', 14);
    assert.equal(first(spanish, dual, english), 'en');
    assert.equal(first(spanish, dual), 'dual');
  });

  it('judges dubs against the original language', () => {
    const none = { languages: [] };
    const dub = make('葬送的芙莉莲.中配版.Frieren.S01E01.2160p.mkv', 15, none);
    const dual = make('Frieren.S01E01.1080p.mkv', 7, {
      resolution: '1080p',
      languages: ['Japanese', 'English'],
    });
    const rank = (list: ParsedStream[], original: string) =>
      rankBestStreams(list, RUNTIME, original)[0].filename;
    assert.equal(rank([dub, dual], 'Japanese'), dual.filename);
    const original = make('ja', 15, { languages: ['Japanese'] });
    const italian = make('it', 18, { languages: ['Italian', 'Japanese'] });
    assert.equal(rank([italian, original], 'Japanese'), 'ja');
    const native = make('流浪地球.2019.2160p.mkv', 15, none);
    assert.equal(
      scoreBestStream(native, RUNTIME, 'Chinese'),
      scoreBestStream(make('x.mkv', 15, none), RUNTIME, 'Chinese')
    );
  });

  it('falls back to 1080p and ignores uncached or unplayable entries', () => {
    const hd = make('hd', 8, { resolution: '1080p' });
    const uncached = make(
      'uncached',
      15,
      {},
      { service: { id: 'torbox', cached: false } }
    );
    const torrent = make('p2p', 15, {}, { type: 'p2p' });
    assert.equal(first(uncached, torrent, hd), 'hd');
    assert.equal(first(), undefined);
  });

  it('snapshots are isolated from later filter edits', () => {
    const source = make('a', 15);
    const [copy] = snapshotForBest([source]);
    source.parsedFile!.visualTags.push('DV Only');
    assert.deepEqual(copy.parsedFile!.visualTags, ['HDR10']);
  });

  it('keeps user rules but relaxes size and Dolby Vision', () => {
    const data = {
      excludedVisualTags: ['DV', 'HDR+DV', '3D'],
      excludedEncodes: ['AV1'],
      size: { global: { movies: [0, 1] } },
    } as unknown as UserData;
    const relaxed = bestStreamUserData(data);
    assert.deepEqual(relaxed.excludedVisualTags, ['3D', 'DV Only']);
    assert.deepEqual(relaxed.excludedEncodes, ['AV1']);
    assert.equal(relaxed.size, undefined);
    assert.equal(relaxed.titleMatching?.enabled, true);
    assert.ok(data.size);
  });

  it('describes the pick', () => {
    const text = describeBestStream(
      make('A (2160p BluRay x265 HDR Tigole).mkv', 13.5, {
        visualTags: ['DV', 'HDR10'],
        subtitles: ['English'],
      }),
      RUNTIME
    );
    assert.match(text, /4K · DV\+HDR10 · BluRay · HEVC/);
    assert.match(text, /QxR \(Tigole\) · 13\.5 GB · 15 Mbps · EN subs/);
  });
});
