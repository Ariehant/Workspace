/**
 * The PostgreSQL the built-in server runs (builtin-server.ts), in the builds the
 * embedded-postgres project publishes on npm (MIT; PostgreSQL's own licence for PostgreSQL).
 * PostgreSQL 17, for its built-in C.UTF-8 locale: case and search work in every language
 * without depending on the computer's locales (the Docker setup's PostgreSQL 16 has them). Each is downloaded once, the first time the server is set up,
 * and checked against the hash below before anything in it runs.
 *
 * To move to a newer build: the `dist.tarball` and `dist.integrity` of each package at the new
 * version (`npm view @embedded-postgres/windows-x64@<version> dist`), here and in the test.
 */

export const POSTGRES_VERSION = '17.12.0-beta.19';

export interface PostgresBuild {
  url: string;
  /** Subresource-integrity form: `sha512-` and the base64 digest. */
  integrity: string;
  /** About how big the download is, for the progress line (bytes). */
  size: number;
}

const npm = (name: string) =>
  `https://registry.npmjs.org/@embedded-postgres/${name}/-/${name}-${POSTGRES_VERSION}.tgz`;

const BUILDS: Record<string, PostgresBuild> = {
  'win32-x64': {
    url: npm('windows-x64'),
    integrity:
      'sha512-BAbR0nRsyJZs/4wO7b5fyF3HsrhTevEo74zUr5nmFS+zX1s7MbrIOVSos0fGQoLNmpP1Ljj+Jik0B3JDz6xx9w==',
    size: 39_391_554,
  },
  'darwin-arm64': {
    url: npm('darwin-arm64'),
    integrity:
      'sha512-9JObUQ/ocZG31vGTi6dRppA98Y5SaYFs2xfyEtioMTs2V79aO+kb5l2U7ElnVNcmKr+/uXLzsVkAiNEwD81BMw==',
    size: 119_342_957,
  },
  'darwin-x64': {
    url: npm('darwin-x64'),
    integrity:
      'sha512-zHseOdcPUfHkbUfvqSzsblUZYucSdPGUxDLOHUX4yGVpyD5r4UcWceQNaRd66URZYjhPGguL2FBRLLIQbT4C2g==',
    size: 119_342_958,
  },
  // Linux sets its server up in Docker; these are for the tests (and WORKSPACE_SERVER_ENGINE).
  'linux-x64': {
    url: npm('linux-x64'),
    integrity:
      'sha512-8N6O9R9fadbb8Fnab2DUwhjVr4zKck8+Z1kTuEKiMdPvlzySv1vVNZLCttsv3ErkIkDwvHq0eWBNi9kAmfrPcw==',
    size: 23_534_101,
  },
  'linux-arm64': {
    url: npm('linux-arm64'),
    integrity:
      'sha512-bPk8zsRrSSTxWR8Hd2UMeurcEHVmebpA870mbHBkFLN8VoxRURrj3sZ0ab/KksI6AsBa0QTedHxjensGjyBokQ==',
    size: 22_799_231,
  },
};

/** The build for this computer, or null when there's none. */
export function postgresBuild(platform: string, arch: string): PostgresBuild | null {
  return BUILDS[`${platform}-${arch}`] ?? null;
}
