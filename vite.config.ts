import { defineConfig } from 'vite';
import basicSsl from '@vitejs/plugin-basic-ssl';

// `npm run dev`        -> http://localhost (desktop; localhost counts as a secure context)
// `npm run dev:phone`  -> https on the LAN with a self-signed certificate, because
//                         iPhone Safari only exposes WebGPU and the motion sensors over HTTPS.
export default defineConfig(({ mode }) => ({
  // Relative asset paths, so the build works under any GitHub Pages repo name.
  base: './',
  plugins: mode === 'phone' ? [basicSsl()] : [],
  build: { target: 'es2022' },
}));
