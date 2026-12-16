/**
 * Shape of the Yjs documents that hold all workspace data.
 *
 * - One *workspace doc* (guid `WORKSPACE_DOC_ID`) holds the metadata of every page:
 *   title, icon, position in the page tree and trash state. The sidebar, search index
 *   and page tree read only this doc, so they never have to load page content.
 * - One *page doc* per page (guid = page id) holds the page content as a ProseMirror
 *   XML fragment under `PAGE_CONTENT_FIELD`.
 * - A page of kind `database` has a *database doc* instead (same guid; its layout is
 *   defined in `@workspace/database`). Each database row's content is a page doc too.
 */
export const WORKSPACE_DOC_ID = 'workspace';

/** Top-level Y.Map in the workspace doc: pageId -> Y.Map of page fields. */
export const PAGES_MAP = 'pages';

/** Top-level Y.Map in the workspace doc: userId -> Y.Map of user fields. */
export const USERS_MAP = 'users';

/** Someone who edits the workspace. Until accounts exist, the local user. */
export interface User {
  id: string;
  name: string;
}

/** A plain page, or a database (whose rows are pages too). */
export type PageKind = 'page' | 'database';

/** Y.XmlFragment in a page doc that the editor binds to. */
export const PAGE_CONTENT_FIELD = 'content';

export type PageId = string;

/** Plain-object snapshot of a page's metadata. */
export interface PageMeta {
  id: PageId;
  kind: PageKind;
  /** Parent page, or `null` for a top-level page. */
  parentId: PageId | null;
  title: string;
  /** Emoji or image reference; `null` for the default icon. */
  icon: string | null;
  /** Fractional index ordering the page among its siblings. */
  sortKey: string;
  createdAt: number;
  updatedAt: number;
  /**
   * Who made the page (a user id), when known: pages made before Phase 8 N4 don't say. Database
   * rows have it too (the same field).
   */
  createdBy?: string | null;
  /** When the page itself was moved to the trash, or `null`. */
  trashedAt: number | null;
  cover: PageCover | null;
  /** Content uses the full window width instead of a reading column. */
  fullWidth: boolean;
  smallText: boolean;
  font: PageFont;
  /** Locked pages can't be edited until unlocked (guards against accidental edits). */
  locked: boolean;
  /** Someone vouched for the page (a wiki's "verified"), until a time or for good; or `null`. */
  verified: PageVerification | null;
  /** The workspace's tags on the page (ids, see `listTags`); missing when it has none. */
  tags?: string[];
  /** In a forest (see `Forest`): the tree doc the page lives in. */
  tree?: string;
  /** In a forest: the tree it shows in (where its stub is, or its own). */
  home?: string;
}

export type PageFont = 'default' | 'serif' | 'mono';

/** A page's verification (Phase 8 N7): who, when, and until when (`null`: indefinitely). */
export interface PageVerification {
  by: string;
  at: number;
  until: number | null;
}

/** Whether a page is verified now: not at all, still, or no longer. */
export type VerificationState = 'none' | 'valid' | 'expired';

export function verificationState(
  verified: PageVerification | null,
  now: number,
): VerificationState {
  if (!verified) return 'none';
  return verified.until !== null && verified.until <= now ? 'expired' : 'valid';
}

/** Banner image above the title. */
export interface PageCover {
  /**
   * `color`: a palette name; `gradient`: a gradient id; `file`: a stored image id; `url`: an
   * image on the web (Unsplash's, which are shown from Unsplash).
   */
  kind: 'color' | 'gradient' | 'file' | 'url';
  value: string;
  /** Vertical focus of an image cover, 0 (top) to 100 (bottom). */
  positionY: number;
  /** Who made a `url` image, shown on the cover (Unsplash asks for it). */
  credit?: { name: string; url: string };
}

/** Options set from the page menu (see `setPageOptions`). */
export type PageOptions = Pick<
  PageMeta,
  'cover' | 'fullWidth' | 'smallText' | 'font' | 'locked' | 'verified'
>;

/**
 * An icon is an emoji, or `file:<id>` for an uploaded image. Missing on older
 * pages means the default document icon.
 */
export const FILE_ICON_PREFIX = 'file:';

/** Keys stored in each page's Y.Map inside the workspace doc. */
export const PageField = {
  id: 'id',
  kind: 'kind',
  parentId: 'parentId',
  title: 'title',
  icon: 'icon',
  sortKey: 'sortKey',
  createdAt: 'createdAt',
  updatedAt: 'updatedAt',
  createdBy: 'createdBy',
  trashedAt: 'trashedAt',
  cover: 'cover',
  fullWidth: 'fullWidth',
  smallText: 'smallText',
  font: 'font',
  locked: 'locked',
  verified: 'verified',
  /** The ids of the page's tags (a plain array; missing when none). */
  tags: 'tags',
  /**
   * Only on a *stub*: the page lives in another scope (this id), and this tree keeps just
   * its place (id, parent, position). Readers of both see it here.
   */
  scope: 'scope',
} as const;
