import type { CapacitorConfig } from '@capacitor/cli';

/**
 * The phone apps: the web app's app build (`pnpm --filter @workspace/web build:app`) served from
 * inside the app, https://localhost on Android. It talks to the server the person connects to.
 */
const config: CapacitorConfig = {
  appId: 'io.github.ariehant.workspace',
  appName: 'Workspace',
  webDir: '../web/dist-app',
  server: {
    androidScheme: 'https',
    // Servers at home are often plain http://192.168.…: the app may reach them (the address is
    // the person's choice, and the sign-in screen says when it isn't encrypted).
    cleartext: true,
  },
  android: {
    allowMixedContent: true,
  },
};

export default config;
