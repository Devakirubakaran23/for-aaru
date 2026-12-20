import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import {defineConfig} from 'vite';
import {viteSingleFile} from 'vite-plugin-singlefile';

export default defineConfig(({mode}) => {
  const isSingle = mode === 'single' || mode === 'production';
  const rootDir = import.meta.dirname ?? path.resolve();
  return {
    plugins: [
      react(),
      tailwindcss(),
      ...(isSingle ? [viteSingleFile()] : []),
      // Copies src/assets into dist/ when not inlined into single HTML
      ...(!isSingle
        ? [
            {
              name: 'copy-unbundled-src-assets',
              apply: 'build' as const,
              closeBundle(error?: Error): void {
                if (error) {
                  return;
                }
                const distDir = path.resolve(rootDir, 'dist');
                const srcAssets = path.resolve(rootDir, 'src/assets');
                const distAssets = path.resolve(distDir, 'src/assets');
                if (fs.existsSync(distDir) && fs.existsSync(srcAssets)) {
                  fs.cpSync(srcAssets, distAssets, {recursive: true, force: true});
                }
              },
            },
          ]
        : []),
    ],
    build: {
      assetsInlineLimit: isSingle ? 100_000_000 : 4096,
    },
    optimizeDeps: {
      include: [
        'react',
        'react-dom',
        'react-dom/client',
        'lucide-react',
        'three',
        '@react-three/fiber',
        '@react-three/postprocessing',
        'postprocessing',
        'gsap',
        'zustand',
      ],
    },
    resolve: {
      dedupe: ['react', 'react-dom', 'three'],
      alias: {
        '@': path.resolve(rootDir, '.'),
      },
    },
    server: {
      host: '0.0.0.0',
      port: 3000,
      allowedHosts: true,
      hmr: process.env.DISABLE_HMR !== 'true',
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
