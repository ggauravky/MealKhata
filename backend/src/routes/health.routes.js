import { Router } from 'express';
import { isDraining } from '../config/lifecycle.js';
import { checkReadiness, initializationState } from '../config/readiness.js';
import { APP_VERSION } from '../config/version.js';

export function createHealthRouter({ readiness = checkReadiness,
  drainingCheck = isDraining, version = APP_VERSION, setupState = initializationState } = {}) {
  const router = Router();

  router.get('/health', (req, res) => {
    res.json({
      success: true,
      service: 'MealKhata',
      status: 'ok',
      version,
      uptimeSeconds: Math.floor(process.uptime()),
    });
  });

  // Lightweight public flag for the login page: has the one-time setup run? Uses the
  // cached initialization state instead of the full readiness probe.
  router.get('/setup-status', async (_req, res) => {
    let initialized = false;
    try { initialized = await setupState.isInitialized(); } catch { /* reported as not set up */ }
    res.json({ success: true, initialized });
  });

  router.get('/ready', async (req, res) => {
    if (drainingCheck()) {
      return res.status(503).json({
        success: false,
        status: 'draining',
      });
    }

    let result = { ready: false, checks: {} };
    try { result = await readiness(); }
    catch { /* A readiness observer failure must never make the service ready. */ }
    const ready = result?.ready === true;
    return res.status(ready ? 200 : 503).json({
      success: ready,
      status: ready ? 'ready' : 'unavailable',
      checks: result?.checks ?? {},
    });
  });

  return router;
}

export const healthRouter = createHealthRouter();
