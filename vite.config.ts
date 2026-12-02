/// <reference types="node" />
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { defineConfig, type Plugin } from 'vite';
import basicSsl from '@vitejs/plugin-basic-ssl';

// `npm run dev`        -> http://localhost (desktop; localhost counts as a secure context)
// `npm run dev:phone`  -> https on the LAN with a self-signed certificate, because
//                         iPhone Safari only exposes WebGPU and the motion sensors over HTTPS.

/** What this build is: the version in package.json, when it was built and from which commit. */
const build = {
  version: (JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string }).version,
  built: new Date().toISOString(),
  commit: (process.env.GITHUB_SHA ?? gitCommit()).slice(0, 7),
};

function gitCommit(): string {
  try {
    return execSync('git rev-parse HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    return 'unknown';
  }
}

/**
 * Writes version.json next to index.html. The page fetches it (past every cache) each time it
 * is opened and compares it with the build it is running: a phone that kept an old copy
 * finds out, and reloads. See src/ui/Updates.ts.
 */
function versionFile(): Plugin {
  return {
    name: 'version-file',
    apply: 'build',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'version.json', source: JSON.stringify(build, null, 2) + '\n' });
    },
  };
}

export default defineConfig(({ mode }) => ({
  // Relative asset paths, so the build works under any GitHub Pages repo name.
  base: './',
  plugins: [versionFile(), ...(mode === 'phone' ? [basicSsl()] : [])],
  define: {
    __APP_VERSION__: JSON.stringify(build.version),
    __APP_BUILT__: JSON.stringify(build.built),
    __APP_COMMIT__: JSON.stringify(build.commit),
  },
  build: { target: 'es2022' },
}));
