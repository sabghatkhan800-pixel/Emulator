import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    host: true,
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:3001',
        changeOrigin: true,
      },
      '/health': {
        target: 'http://localhost:3001',
        changeOrigin: true,
      },
      '/stream/1': {
        target: 'http://localhost:6090',
        changeOrigin: true,
        ws: true,
        rewrite: (path) => path.replace(/^\/stream\/1/, ''),
      },
      '/stream/2': {
        target: 'http://localhost:6091',
        changeOrigin: true,
        ws: true,
        rewrite: (path) => path.replace(/^\/stream\/2/, ''),
      },
      '/stream/3': {
        target: 'http://localhost:6092',
        changeOrigin: true,
        ws: true,
        rewrite: (path) => path.replace(/^\/stream\/3/, ''),
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
