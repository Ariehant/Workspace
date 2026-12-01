/**
 * The `/v1` API (Notion's shape) over a workspace's docs, for any host: the Workspace server
 * and the local hub. Pages, databases, search and people; blocks, comments and Markdown are
 * in `@workspace/api-core/content` (they bring the editor's schema).
 */
export * from './host';
export * from './router';
export { ApiView, rememberRow, type DatabaseLocated, type Located } from './view';
export { databaseRoutes } from './databases';
export { pageRoutes } from './pages';
export { searchRoutes } from './search';
export { userRoutes } from './users';
