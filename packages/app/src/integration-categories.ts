/**
 * What each directory app is for, to narrow Settings → Integrations → Browse ("All
 * categories"). Every app in the catalog has one (integration-categories.test.ts).
 */
export const CATEGORIES = [
  'Docs and files',
  'Mail and chat',
  'Calendars and tasks',
  'Projects',
  'Developer tools',
  'Sales',
  'Other workspaces',
] as const;

export type Category = (typeof CATEGORIES)[number];

const BY_KEY: Readonly<Record<string, Category>> = {
  'google-docs': 'Docs and files',
  'google-sheets': 'Docs and files',
  'google-slides': 'Docs and files',
  'google-drive': 'Docs and files',
  dropbox: 'Docs and files',
  box: 'Docs and files',
  onedrive: 'Docs and files',
  sharepoint: 'Docs and files',
  onenote: 'Docs and files',
  notion: 'Docs and files',
  airtable: 'Docs and files',
  gmail: 'Mail and chat',
  outlook: 'Mail and chat',
  'google-chat': 'Mail and chat',
  teams: 'Mail and chat',
  slack: 'Mail and chat',
  'google-calendar': 'Calendars and tasks',
  'google-tasks': 'Calendars and tasks',
  'outlook-calendar': 'Calendars and tasks',
  'microsoft-todo': 'Calendars and tasks',
  clickup: 'Projects',
  monday: 'Projects',
  asana: 'Projects',
  linear: 'Projects',
  atlassian: 'Projects',
  github: 'Developer tools',
  gitlab: 'Developer tools',
  sentry: 'Developer tools',
  huggingface: 'Developer tools',
  hubspot: 'Sales',
  workspace: 'Other workspaces',
};

/** A directory app's category (undefined for one the catalog doesn't know). */
export function categoryOf(key: string): Category | undefined {
  return BY_KEY[key];
}
