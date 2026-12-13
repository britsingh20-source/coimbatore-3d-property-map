import worker from './main-meta-webhooks-public-reply.js';

async function runPollCycle(controller, env) {
  let pending = null;
  const pollCtx = {
    waitUntil(promise) {
      pending = pending ? Promise.all([pending, promise]) : promise;
    }
  };
  await worker.scheduled(controller, env, pollCtx);
  if (pending) await pending;
}

export default {
  async fetch(request, env, ctx) {
    return worker.fetch(request, env, ctx);
  },

  async scheduled(controller, env, ctx) {
    const task = (async () => {
      // Cloudflare Cron starts once per minute. Run once per minute (was every 10s, which
      // used up the D1 free daily read limit).
      for (let i = 0; i < 1; i++) {
        if (i > 0) await scheduler.wait(10000);
        try {
          await runPollCycle(controller, env);
        } catch (error) {
          console.log('Fast Instagram poll cycle failed', error?.message || error);
        }
      }
    })();
    ctx.waitUntil(task);
  }
};
