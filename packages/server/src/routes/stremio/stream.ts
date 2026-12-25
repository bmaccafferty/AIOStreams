import { Router, Request, Response, NextFunction } from 'express';
import {
  AIOStreams,
  AIOStreamResponse,
  config as appConfig,
  createLogger,
  StremioTransformer,
  createBestStreamRow,
  getBestCandidates,
  resolveBestStream,
} from '@aiostreams/core';
import { trackResource } from '../../middlewares/analytics.js';

const router: Router = Router();

const logger = createLogger('server');

router.use(trackResource('stream'));

interface StreamParams {
  type: string;
  id: string;
}

router.get(
  '/:type/:id.json',
  async (
    req: Request<StreamParams>,
    res: Response<AIOStreamResponse>,
    next: NextFunction
  ) => {
    // Check if we have user data (set by middleware in authenticated routes)
    if (!req.userData) {
      // Return a response indicating configuration is needed
      res.status(200).json(
        StremioTransformer.createDynamicError('stream', {
          errorDescription: 'Please configure the addon first',
        })
      );
      return;
    }
    const transformer = new StremioTransformer(req.userData);

    const provideSetting = appConfig.api.provideStreamData;
    const provideStreamData =
      provideSetting === null
        ? (req.headers['user-agent']?.startsWith('AIO') ?? false)
        : typeof provideSetting === 'boolean'
          ? provideSetting
          : provideSetting.includes(req.requestIp || '');

    try {
      const { type, id } = req.params;

      const aiostreams = await new AIOStreams(req.userData).initialise();

      const disableAutoplay = await aiostreams.shouldStopAutoPlay(type, id);

      const response = await aiostreams.getStreams(id, type);
      const streamContext = aiostreams.getStreamContext();

      if (!streamContext) {
        throw new Error('Stream context not available');
      }

      const formatterContext = streamContext.toFormatterContext(
        response.data.streams
      );
      const body = await transformer.transformStreams(
        response,
        formatterContext,
        { provideStreamData, disableAutoplay }
      );
      const bestRow = await createBestStreamRow(response.data.best, {
        uuid: req.userData.uuid,
        encryptedPassword: req.userData.encryptedPassword,
        type,
        id,
        runtimeMinutes:
          formatterContext.episodeRuntime ?? formatterContext.runtime,
        autoPlay: !disableAutoplay && (req.userData.autoPlay?.enabled ?? true),
      });
      if (bestRow) body.streams.unshift(bestRow);

      res.status(200).json(body);
    } catch (error) {
      let errorMessage =
        error instanceof Error ? error.message : 'Unknown error';
      let errors = [
        {
          description: errorMessage,
        },
      ];
      if (transformer.showError('stream', errors)) {
        logger.error(
          `Unexpected error during stream retrieval: ${errorMessage}`,
          error
        );
        res.status(200).json(
          StremioTransformer.createDynamicError('stream', {
            errorDescription: errorMessage,
          })
        );
        return;
      }
      next(error);
    }
  }
);

/** Opens the best release that works right now. See core/streams/best.ts. */
router.get(
  '/best/:type/:id.json',
  async (req: Request<StreamParams>, res: Response, next: NextFunction) => {
    if (!req.userData) {
      res.status(401).send('Please configure the addon first');
      return;
    }
    try {
      const { type, id } = req.params;
      const { uuid } = req.userData;
      let candidates = await getBestCandidates(uuid, type, id);
      if (!candidates) {
        // Restarted or expired since the list was opened: pick again.
        const aiostreams = await new AIOStreams(req.userData).initialise();
        const { data } = await aiostreams.getStreams(id, type);
        await createBestStreamRow(data.best, {
          uuid,
          encryptedPassword: req.userData.encryptedPassword,
          type,
          id,
          autoPlay: false,
        });
        candidates = await getBestCandidates(uuid, type, id);
      }
      const target =
        candidates &&
        (await resolveBestStream(uuid, type, id, candidates, req.userIp));
      res.setHeader('Cache-Control', 'no-store');
      if (!target) {
        res.status(404).send('No working stream right now');
        return;
      }
      res.redirect(302, target);
    } catch (error) {
      next(error);
    }
  }
);

export default router;
