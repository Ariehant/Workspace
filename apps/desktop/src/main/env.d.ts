/// <reference types="electron-vite/node" />

/** Workspace's own Google client and Picker key, filled in at build time (electron.vite.config.ts). */
declare const __GOOGLE_CLIENT_ID__: string;
declare const __GOOGLE_CLIENT_SECRET__: string;
declare const __GOOGLE_API_KEY__: string;
declare const __GOOGLE_PROJECT_NUMBER__: string;

/** The project's update key (base64 SPKI), from UPDATE_PUBLIC_KEY at build time; empty without it. */
declare const __UPDATE_PUBLIC_KEY__: string;
