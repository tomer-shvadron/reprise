import { fileURLToPath } from 'node:url';

import { preview } from 'vite';

import { METER_MODULE } from './player/test/meter-module.ts';

// The Playwright web server: `vite preview` plus the one route the e2e level meter needs. The
// meter is an AudioWorklet, and the shipped policy (`script-src 'self'`, merged in from
// vite.config.ts) refuses a Blob URL while Playwright's `route` does not see worklet fetches, so
// the preview itself serves the module. The test route stays out of the app's build config.
const port = Number(process.argv[2]);
if (!Number.isInteger(port) || port <= 0) throw new Error('usage: preview-server.ts <port>');

const server = await preview({
  root: fileURLToPath(new URL('..', import.meta.url)),
  // `--strictPort --host 127.0.0.1`, as the CLI command had them.
  preview: { port, strictPort: true, host: '127.0.0.1' },
  plugins: [
    {
      name: 'reprise-e2e-meter',
      configurePreviewServer(preview) {
        preview.middlewares.use('/__e2e-meter.js', (_request, response) => {
          response.setHeader('Content-Type', 'text/javascript');
          response.end(METER_MODULE);
        });
      },
    },
  ],
});

// Playwright stops the server with a signal; close it so the port is free for the next run.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void server.close().finally(() => process.exit(0));
  });
}
