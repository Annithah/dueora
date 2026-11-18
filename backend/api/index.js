// Vercel function: every request is rewritten here (vercel.json). The app is compiled to dist/ by
// scripts/vercel-build.mjs before Vercel bundles this file. See DECISIONS.md D42.
export { default } from '../dist/vercel.js';
