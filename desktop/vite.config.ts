import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The packaged app loads the renderer from disk (file://) and talks to the
// local backend on a fixed loopback port. `base: './'` keeps asset URLs
// relative so the same build works from file:// and from the dev server.
export default defineConfig({
  plugins: [react()],
  base: './',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    assetsDir: 'assets',
    sourcemap: false,
  },
  server: {
    port: 5173,
    strictPort: true,
  },
});
