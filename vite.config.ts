import { defineConfig } from 'vite';

// base: './' — все пути относительные, сборку можно выложить в корень домена или в любую подпапку.
export default defineConfig({
  base: './',
  server: { port: 5190 },
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 800, // three.js весит ~600 КБ, это ожидаемо
  },
});
