import { fileURLToPath } from 'node:url';

import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

import { METER_MODULE } from './e2e/player/test/meter-module';
import { CONTENT_SECURITY_POLICY } from './src/csp';

// The e2e level meter is an AudioWorklet. The shipped policy has `script-src 'self'`, which refuses
// a Blob URL, and Playwright's `route` does not see worklet fetches, so the preview the suite runs
// against serves the module itself, only when the suite asks (`REPRISE_E2E_METER`). The policy
// stays as shipped.
const e2eMeter: Plugin = {
  name: 'reprise-e2e-meter',
  configurePreviewServer(server) {
    if (process.env['REPRISE_E2E_METER'] !== '1') return;
    server.middlewares.use('/__e2e-meter.js', (_request, response) => {
      response.setHeader('Content-Type', 'text/javascript');
      response.end(METER_MODULE);
    });
  },
};

export default defineConfig({
  plugins: [react(), tailwindcss(), e2eMeter],
  // The e2e suite runs against `vite preview`, so every flow runs under the shipped policy. `vite
  // dev` stays without one: its client injects inline scripts.
  preview: { headers: { 'Content-Security-Policy': CONTENT_SECURITY_POLICY } },
  resolve: {
    alias: { '@': fileURLToPath(new URL('src', import.meta.url)) },
  },
});
