import { chmod, mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = fileURLToPath(new URL('..', import.meta.url))
const outfile = path.join(root, 'dist', 'server.mjs')
const wrapper = path.join(root, 'bin', 'deveco-mcp')

const dshLlmAttributionShim = {
  name: 'dsh-llm-attribution-shim',
  setup(buildContext) {
    buildContext.onLoad(
      { filter: /@deepseek-ai[\\/]dsh-llm[\\/]lib[\\/]index\.js$/ },
      async (args) => {
        const source = await readFile(args.path, 'utf8')
        const runtimeManifestRead =
          /(?:const|var)\s*\{\s*version\s*\}\s*=\s*createRequire\(import\.meta\.url\)\("\.\.\/package\.json"\);/
        if (!runtimeManifestRead.test(source)) {
          throw new Error(
            `Expected a ../package.json version lookup in ${args.path}; update the bundle shim for the installed dependency`,
          )
        }

        const manifestPath = path.resolve(path.dirname(args.path), '..', 'package.json')
        const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
        if (typeof manifest.version !== 'string' || manifest.version === '') {
          throw new Error(`Missing package version in ${manifestPath}`)
        }

        return {
          contents: source.replace(
            runtimeManifestRead,
            `const version = ${JSON.stringify(manifest.version)};`,
          ),
          loader: 'js',
        }
      },
    )
  },
}

await mkdir(path.dirname(outfile), { recursive: true })
await build({
  entryPoints: [path.join(root, 'src', 'server.mjs')],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  banner: {
    js: [
      '#!/usr/bin/env node',
      'import { createRequire as __bundleCreateRequire } from "node:module";',
      'const require = __bundleCreateRequire(import.meta.url);',
    ].join('\n'),
  },
  legalComments: 'eof',
  logLevel: 'info',
  plugins: [dshLlmAttributionShim],
})

const bundle = await readFile(outfile, 'utf8')
if (bundle.includes('createRequire(import.meta.url)')) {
  throw new Error('Bundle contains a runtime createRequire(import.meta.url) lookup')
}
if (!bundle.includes('__bundleCreateRequire(import.meta.url)')) {
  throw new Error('Bundle is missing the built-in CommonJS require bridge')
}
await chmod(outfile, 0o755)
await chmod(wrapper, 0o755)
