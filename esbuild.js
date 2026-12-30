const esbuild = require('esbuild');

const watch = process.argv.includes('--watch');

const context = {
  entryPoints: ['src/main.ts'],
  bundle: true,
  outfile: 'main.js',
  external: ['obsidian'],
  format: 'cjs',
  target: 'es2018',
  // Released builds don't ship the map, so they must not point at one.
  sourcemap: watch,
  logLevel: 'info',
};

if (watch) {
  esbuild.context(context).then((ctx) => ctx.watch());
} else {
  esbuild.build(context).catch(() => process.exit(1));
}
