import { bindings, defineConfig } from 'cf/config';

export default defineConfig(({ mode }) => {
  const production = mode === 'production';
  return {
    worker: {
      name: production ? 'hn-reader-sync' : 'hn-reader-sync-local',
      entrypoint: './worker.mjs',
      compatibilityDate: '2026-11-13',
      workersDev: true,
      ...(production && { domains: ['hn-reader.fytriht.com'] }),
      previewUrls: false,
      env: {
        DB: bindings.d1({
          name: 'hn-reader-sync',
          id: production
            ? process.env.HN_READ_SYNC_D1_ID || '7ace80d1-3d17-4053-afe8-df5508d3cc90'
            : '00000000-0000-4000-8000-000000000001',
        }),
        READ_SYNC_HMAC_KEY: bindings.secret(),
        SOURCE_LIMIT: bindings.rateLimit({ namespace: '1001', simple: { limit: 120, period: 60 } }),
        ACCOUNT_LIMIT: bindings.rateLimit({ namespace: '1002', simple: { limit: 30, period: 60 } }),
      },
      observability: {
        enabled: true,
        redactQueryString: true,
        logs: { enabled: true, invocationLogs: false },
        traces: { enabled: true, headSamplingRate: 0.01 },
      },
    },
  };
});
