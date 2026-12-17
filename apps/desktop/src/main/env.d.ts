/// <reference types="electron-vite/node" />

/** The project's update key (base64 SPKI), from UPDATE_PUBLIC_KEY at build time; empty without it. */
declare const __UPDATE_PUBLIC_KEY__: string;

/** A file's text, bundled (Vite's `?raw`): infra's compose file and scripts. */
declare module '*?raw' {
  const text: string;
  export default text;
}
