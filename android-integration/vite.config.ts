import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export default defineConfig({
  plugins: [react()],
  publicDir: path.resolve(__dirname, '../public'),
  resolve: {
    alias: {
      '@': path.resolve(__dirname, '../'),
      '@shared': path.resolve(__dirname, '../src'),
      '@mobile': path.resolve(__dirname, './src'),
    },
    dedupe: [
      'react',
      'react-dom',
      'react-router-dom',
      'firebase',
      'motion',
      'sonner',
      'lucide-react',
    ],
  },
  server: {
    fs: {
      allow: ['..'],
    },
    port: 3001,
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
