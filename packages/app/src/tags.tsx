/**
 * Page tags (see `@workspace/core`'s tags): the workspace's tags, kept current, a dot in a
 * tag's color, and the dialog where they're made, renamed, recolored and deleted.
 */
import {
  TAG_COLORS,
  createTag,
  deleteTag,
  getPage,
  listTags,
  observeTags,
  setPageTags,
  tagNameProblem,
  updateTag,
  type PageId,
  type PageTag,
  type PageTree,
  type TagColor,
} from '@workspace/core';
import { Button, Dialog, DialogContent, IconButton, cn } from '@workspace/ui';
import { Trash2 } from 'lucide-react';
import { useCallback, useMemo, useState, useSyncExternalStore, type FormEvent } from 'react';

/** The workspace's tags, by name, kept current. */
export function useTags(workspace: PageTree): PageTag[] {
  const subscribe = useCallback(
    (listener: () => void) => observeTags(workspace, listener),
    [workspace],
  );
  // A string snapshot, stable while nothing changes.
  const key = useSyncExternalStore(subscribe, () => JSON.stringify(listTags(workspace)));
  return useMemo(() => JSON.parse(key) as PageTag[], [key]);
}

export const TAG_COLOR_LABEL: Record<TagColor, string> = {
  gray: 'Gray',
  brown: 'Brown',
  orange: 'Orange',
  yellow: 'Yellow',
  green: 'Green',
  blue: 'Blue',
  purple: 'Purple',
  pink: 'Pink',
  red: 'Red',
};

/** A small dot in a tag's color (the select options' palette). */
export function TagDot({ color, className }: { color: TagColor; className?: string }) {
  return (
    <span
      aria-hidden
      data-color={color}
      className={cn('ws-option inline-block size-2.5 shrink-0 rounded-full p-0', className)}
    />
  );
}

const input =
  'h-8 min-w-0 rounded-md border border-line bg-transparent px-2 text-sm text-fg outline-none placeholder:text-faint focus:border-accent';
const select =
  'h-8 rounded-md border border-line bg-surface px-1.5 text-sm text-fg outline-none focus:border-accent';
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function ColorSelect(props: { label: string; value: TagColor; onChange(color: TagColor): void }) {
  return (
    <select
      aria-label={props.label}
      value={props.value}
      onChange={(e) => props.onChange(e.target.value as TagColor)}
      className={select}
    >
      {TAG_COLORS.map((c) => (
        <option key={c} value={c}>
          {TAG_COLOR_LABEL[c]}
        </option>
      ))}
    </select>
  );
}

/** One tag in the dialog: its name (saved on Enter or leaving the field), color, delete. */
function TagRow({ workspace, tag }: { workspace: PageTree; tag: PageTag }) {
  const [name, setName] = useState(tag.name);
  const [error, setError] = useState<string | null>(null);
  const save = () => {
    if (name.trim() === tag.name) return setError(null);
    try {
      updateTag(workspace, tag.id, { name });
      setError(null);
    } catch (e) {
      setError(message(e));
    }
  };
  return (
    <li data-testid="tag-row" className="flex flex-col gap-1">
      <div className="flex items-center gap-2">
        <TagDot color={tag.color} />
        <input
          aria-label={`Name of ${tag.name}`}
          aria-invalid={!!error}
          value={name}
          maxLength={64}
          onChange={(e) => setName(e.target.value)}
          onBlur={save}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              save();
            }
          }}
          className={cn(input, 'flex-1')}
        />
        <ColorSelect
          label={`Color of ${tag.name}`}
          value={tag.color}
          onChange={(color) => updateTag(workspace, tag.id, { color })}
        />
        <IconButton
          label={`Delete ${tag.name}`}
          size="sm"
          onClick={() => {
            if (window.confirm(`Delete the tag “${tag.name}”? It comes off every page.`)) {
              deleteTag(workspace, tag.id);
            }
          }}
        >
          <Trash2 size={14} />
        </IconButton>
      </div>
      {error && (
        <p role="alert" className="pl-5 text-xs text-danger">
          {error}
        </p>
      )}
    </li>
  );
}

/**
 * The workspace's tags: add one, rename, recolor or delete the others. With `applyTo`, a tag
 * added here also goes on that page (from a page's Tags menu).
 */
export function TagsDialog(props: {
  workspace: PageTree;
  applyTo?: PageId | null;
  onClose(): void;
}) {
  const { workspace, applyTo, onClose } = props;
  const tags = useTags(workspace);
  const [name, setName] = useState('');
  const [color, setColor] = useState<TagColor>('blue');
  const [error, setError] = useState<string | null>(null);
  const page = applyTo ? getPage(workspace, applyTo) : null;

  const add = (event: FormEvent) => {
    event.preventDefault();
    const problem = tagNameProblem(workspace, name);
    if (problem) return setError(problem);
    const id = createTag(workspace, name, color);
    if (page) setPageTags(workspace, page.id, [...(page.tags ?? []), id]);
    setName('');
    setError(null);
    if (page) onClose();
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        title={page ? `New tag for “${page.title || 'Untitled'}”` : 'Tags'}
        data-testid="tags-dialog"
        className="w-[28rem]"
      >
        <div className="flex flex-col gap-3 p-4 pt-3">
          <p className="text-xs text-muted">
            Everyone in the workspace has the same tags. Put one on a page from its ••• menu in the
            sidebar, and show only those pages with the filter above the pages.
          </p>
          <form onSubmit={add} className="flex flex-col gap-1">
            <div className="flex items-center gap-2">
              <input
                aria-label="New tag name"
                aria-invalid={!!error}
                value={name}
                maxLength={64}
                placeholder="Research"
                autoFocus
                onChange={(e) => {
                  setName(e.target.value);
                  setError(null);
                }}
                className={cn(input, 'flex-1')}
              />
              <ColorSelect label="New tag color" value={color} onChange={setColor} />
              <Button type="submit" variant="primary" disabled={!name.trim()}>
                {page ? 'Add and tag' : 'Add'}
              </Button>
            </div>
            {error && (
              <p role="alert" className="text-xs text-danger">
                {error}
              </p>
            )}
          </form>
          {!page &&
            (tags.length > 0 ? (
              <ul className="flex max-h-72 flex-col gap-2 overflow-y-auto">
                {tags.map((tag) => (
                  <TagRow key={tag.id} workspace={workspace} tag={tag} />
                ))}
              </ul>
            ) : (
              <p className="text-sm text-faint">No tags yet.</p>
            ))}
          <div className="flex justify-end">
            <Button type="button" variant="ghost" onClick={onClose}>
              Done
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
