import type pg from 'pg';

/**
 * Schema migrations, applied in order; the index + 1 is the version each one produces.
 * Never edit one that has shipped: add another.
 */
export const MIGRATIONS: string[] = [
  `
  CREATE TABLE users (
    id uuid PRIMARY KEY,
    email text NOT NULL UNIQUE,
    name text NOT NULL,
    password_hash text,
    is_admin boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),
    disabled_at timestamptz
  );

  CREATE TABLE sessions (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
    token_hash bytea NOT NULL UNIQUE,
    kind text NOT NULL CHECK (kind IN ('web', 'desktop')),
    device_name text NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL DEFAULT now(),
    last_seen_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz
  );
  CREATE INDEX sessions_user ON sessions (user_id);

  -- Sign-in through OIDC providers: (provider, subject) is the provider's account.
  CREATE TABLE identities (
    provider text NOT NULL,
    subject text NOT NULL,
    user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
    email text,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (provider, subject)
  );

  CREATE TABLE workspaces (
    id uuid PRIMARY KEY,
    name text NOT NULL,
    created_by uuid REFERENCES users ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    -- The workspace's update log counter (see doc_updates.seq).
    last_seq bigint NOT NULL DEFAULT 0
  );

  CREATE TABLE workspace_members (
    workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
    role text NOT NULL CHECK (role IN ('owner', 'admin', 'member', 'guest')),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, user_id)
  );
  CREATE INDEX workspace_members_user ON workspace_members (user_id);

  -- Every Yjs update of every doc of a workspace, in the order the server stored them.
  -- seq is per workspace and only grows, so devices catch up with "everything after N".
  CREATE TABLE doc_updates (
    workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
    seq bigint NOT NULL,
    doc_id text NOT NULL,
    data bytea NOT NULL,
    device_id text,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, seq)
  );
  CREATE INDEX doc_updates_doc ON doc_updates (workspace_id, doc_id, seq);

  -- Attachments: content-addressed ids (sha256 + extension), like on the desktop.
  CREATE TABLE files (
    workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
    id text NOT NULL,
    name text NOT NULL,
    mime text NOT NULL,
    size bigint NOT NULL,
    uploaded_by uuid REFERENCES users ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, id)
  );
  `,
  `
  -- Invites for sign-up when it's invite-only: the code is stored only as a hash.
  CREATE TABLE invites (
    id uuid PRIMARY KEY,
    code_hash bytea NOT NULL UNIQUE,
    email text,
    created_by uuid REFERENCES users ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    used_by uuid REFERENCES users ON DELETE SET NULL,
    used_at timestamptz
  );

  -- An OIDC sign-in in progress (between leaving for the provider and coming back).
  CREATE TABLE oidc_states (
    state text PRIMARY KEY,
    provider text NOT NULL,
    code_verifier text NOT NULL,
    nonce text NOT NULL,
    client text NOT NULL CHECK (client IN ('web', 'desktop')),
    -- The desktop's loopback port, to send the one-time code to.
    desktop_port int,
    device_name text NOT NULL DEFAULT '',
    -- S256 challenge from the desktop app: only it can exchange the one-time code.
    desktop_challenge text,
    -- An invite to use if this sign-in creates the account.
    invite text,
    expires_at timestamptz NOT NULL
  );

  -- One-time codes the desktop exchanges for a session after signing in in the browser.
  CREATE TABLE auth_codes (
    code_hash bytea PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
    device_name text NOT NULL DEFAULT '',
    challenge text NOT NULL,
    expires_at timestamptz NOT NULL
  );
  `,
  `
  -- The search index: derived from the docs (rebuildable), like the desktop's.
  -- kind is null for content that arrived before its page or row is known.
  CREATE TABLE search_index (
    workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
    id text NOT NULL,
    kind text CHECK (kind IN ('page', 'row')),
    database_id text,
    title text NOT NULL DEFAULT '',
    icon text,
    props text NOT NULL DEFAULT '',
    body text NOT NULL DEFAULT '',
    in_trash boolean NOT NULL DEFAULT false,
    updated_at bigint NOT NULL DEFAULT 0,
    -- 'simple': no stemming, so mixed languages and code-ish words match as typed.
    tsv tsvector GENERATED ALWAYS AS (
      setweight(to_tsvector('simple', title), 'A') ||
      setweight(to_tsvector('simple', props), 'B') ||
      setweight(to_tsvector('simple', left(body, 500000)), 'C')
    ) STORED,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX search_index_tsv ON search_index USING gin (tsv);
  CREATE INDEX search_index_db ON search_index (workspace_id, database_id);

  -- How far into each workspace's update log the index is.
  CREATE TABLE search_state (
    workspace_id uuid PRIMARY KEY REFERENCES workspaces ON DELETE CASCADE,
    indexed_seq bigint NOT NULL DEFAULT 0
  );
  `,
  `
  -- The web app's settings (theme, sidebar, tabs...), per user.
  CREATE TABLE user_settings (
    user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
    key text NOT NULL,
    value jsonb NOT NULL,
    PRIMARY KEY (user_id, key)
  );
  `,
  `
  -- A small profile picture (a data: URL the client already resized).
  ALTER TABLE users ADD COLUMN avatar text;

  -- Invitations to join a workspace, for one email address. The token is in the link
  -- the invitee gets, and stored only as a hash.
  CREATE TABLE workspace_invites (
    id uuid PRIMARY KEY,
    workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
    email text NOT NULL,
    role text NOT NULL CHECK (role IN ('admin', 'member', 'guest')),
    token_hash bytea NOT NULL UNIQUE,
    invited_by uuid REFERENCES users ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    accepted_by uuid REFERENCES users ON DELETE SET NULL,
    accepted_at timestamptz,
    revoked_at timestamptz
  );
  CREATE INDEX workspace_invites_workspace ON workspace_invites (workspace_id);

  -- Named sets of a workspace's members, to share pages with (Phase 5 M2).
  CREATE TABLE groups (
    id uuid PRIMARY KEY,
    workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
    name text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (workspace_id, name)
  );

  CREATE TABLE group_members (
    group_id uuid NOT NULL REFERENCES groups ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
    PRIMARY KEY (group_id, user_id)
  );
  CREATE INDEX group_members_user ON group_members (user_id);
  `,
  `
  -- Scopes: sets of pages with the same access (a teamspace, someone's private pages, a
  -- shared page). Each has a tree doc with its pages' titles and order.
  CREATE TABLE scopes (
    id uuid PRIMARY KEY,
    workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
    kind text NOT NULL CHECK (kind IN ('teamspace', 'private', 'shared')),
    name text NOT NULL DEFAULT '',
    tree_doc text NOT NULL,
    -- A shared page's scope: the scope it was split from (its access is inherited).
    parent_id uuid REFERENCES scopes ON DELETE SET NULL,
    inherit boolean NOT NULL DEFAULT true,
    -- Whose private pages these are.
    owner_id uuid REFERENCES users ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (workspace_id, tree_doc)
  );
  CREATE INDEX scopes_workspace ON scopes (workspace_id);

  -- Who gets what in a scope: 'user:<id>', 'group:<id>' or 'workspace' (every member).
  CREATE TABLE scope_access (
    scope_id uuid NOT NULL REFERENCES scopes ON DELETE CASCADE,
    principal text NOT NULL,
    role text NOT NULL CHECK (role IN ('full', 'edit', 'comment', 'view')),
    PRIMARY KEY (scope_id, principal)
  );

  -- Which scope each doc is in: access is decided here, never by what docs contain.
  CREATE TABLE doc_scopes (
    workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
    doc_id text NOT NULL,
    scope_id uuid NOT NULL REFERENCES scopes ON DELETE CASCADE,
    PRIMARY KEY (workspace_id, doc_id)
  );
  CREATE INDEX doc_scopes_scope ON doc_scopes (scope_id);

  -- Docs moved between scopes, at a point of the log (so devices that were away learn
  -- about the docs they gained or lost).
  CREATE TABLE doc_moves (
    workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
    seq bigint NOT NULL,
    doc_id text NOT NULL,
    from_scope uuid,
    to_scope uuid
  );
  CREATE INDEX doc_moves_seq ON doc_moves (workspace_id, seq);

  ALTER TABLE doc_updates ADD COLUMN user_id uuid;
  -- Where a doc goes when a client doesn't say (and where the workspace doc lives).
  ALTER TABLE workspaces ADD COLUMN default_scope_id uuid REFERENCES scopes ON DELETE SET NULL;

  -- Existing workspaces: their pages become their owner's private pages (inviting
  -- someone shows them nothing until the owner shares), with every doc placed there.
  INSERT INTO scopes (id, workspace_id, kind, name, tree_doc, owner_id)
  SELECT gen_random_uuid(), w.id, 'private', 'Private', 'workspace',
    (SELECT m.user_id FROM workspace_members m
     WHERE m.workspace_id = w.id AND m.role = 'owner' ORDER BY m.created_at LIMIT 1)
  FROM workspaces w;
  INSERT INTO scope_access (scope_id, principal, role)
  SELECT id, 'user:' || owner_id, 'full' FROM scopes WHERE owner_id IS NOT NULL;
  UPDATE workspaces w SET default_scope_id = s.id FROM scopes s WHERE s.workspace_id = w.id;
  INSERT INTO doc_scopes (workspace_id, doc_id, scope_id)
  SELECT DISTINCT u.workspace_id, u.doc_id, w.default_scope_id
  FROM doc_updates u JOIN workspaces w ON w.id = u.workspace_id
  WHERE u.doc_id <> 'members';

  -- Search results are filtered by scope: each page and row is indexed with its scope.
  ALTER TABLE search_index ADD COLUMN scope_id uuid;
  UPDATE search_index s SET scope_id = w.default_scope_id FROM workspaces w
  WHERE w.id = s.workspace_id;
  `,

  // 7: teamspace details, and private pages for every member.
  `
  -- A teamspace's icon and description; who can find it (open: anyone in the workspace
  -- can join; closed: listed, joined by being added; private: only its members see it);
  -- and the role joining it gives.
  ALTER TABLE scopes ADD COLUMN icon text;
  ALTER TABLE scopes ADD COLUMN description text NOT NULL DEFAULT '';
  ALTER TABLE scopes ADD COLUMN visibility text NOT NULL DEFAULT 'open'
    CHECK (visibility IN ('open', 'closed', 'private'));
  ALTER TABLE scopes ADD COLUMN join_role text NOT NULL DEFAULT 'edit'
    CHECK (join_role IN ('full', 'edit', 'comment', 'view'));

  -- Every member but guests has private pages: make the missing ones (with their tree).
  CREATE TEMP TABLE new_private ON COMMIT DROP AS
  SELECT gen_random_uuid() AS id, m.workspace_id, m.user_id
  FROM workspace_members m
  WHERE m.role <> 'guest' AND NOT EXISTS (
    SELECT 1 FROM scopes s
    WHERE s.workspace_id = m.workspace_id AND s.kind = 'private' AND s.owner_id = m.user_id
  );
  INSERT INTO scopes (id, workspace_id, kind, name, tree_doc, owner_id, inherit)
  SELECT id, workspace_id, 'private', 'Private', 'tree:' || id, user_id, false FROM new_private;
  INSERT INTO scope_access (scope_id, principal, role)
  SELECT id, 'user:' || user_id, 'full' FROM new_private;
  INSERT INTO doc_scopes (workspace_id, doc_id, scope_id)
  SELECT workspace_id, 'tree:' || id, id FROM new_private;
  `,
  `
  -- Phase 5 M6: notifications. The time zone reminders are computed in (IANA name).
  ALTER TABLE users ADD COLUMN time_zone text;

  -- Each person's notifications in a workspace. doc_id is the doc that has to stay
  -- readable for it to be shown; key makes a notification happen once.
  CREATE TABLE notifications (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
    kind text NOT NULL CHECK (kind IN ('mention', 'comment', 'reply', 'reminder', 'access')),
    page_id text,
    title text NOT NULL DEFAULT '',
    block_id text,
    thread_id text,
    actor_id uuid REFERENCES users ON DELETE SET NULL,
    text text NOT NULL DEFAULT '',
    doc_id text,
    key text,
    created_at timestamptz NOT NULL DEFAULT now(),
    read_at timestamptz,
    archived_at timestamptz
  );
  CREATE INDEX notifications_user ON notifications (user_id, workspace_id, created_at DESC);
  CREATE UNIQUE INDEX notifications_once ON notifications (user_id, workspace_id, key)
    WHERE key IS NOT NULL;

  -- Who follows a page (replies and new comments on it). following = false records an
  -- unfollow, so editing the page again doesn't follow it again.
  CREATE TABLE page_follows (
    workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
    page_id text NOT NULL,
    user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
    following boolean NOT NULL,
    PRIMARY KEY (workspace_id, page_id, user_id)
  );

  -- Reminders found in docs (@remind mentions, date properties), each for one person.
  CREATE TABLE reminders (
    workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
    doc_id text NOT NULL,
    key text NOT NULL,
    user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
    page_id text NOT NULL,
    block_id text NOT NULL,
    fire_at timestamptz NOT NULL,
    text text NOT NULL DEFAULT '',
    fired_at timestamptz,
    PRIMARY KEY (workspace_id, doc_id, key)
  );
  CREATE INDEX reminders_due ON reminders (fire_at) WHERE fired_at IS NULL;

  -- How far into each workspace's log a follower of it (the notifier) has read. Existing
  -- workspaces start now: history doesn't notify anyone.
  CREATE TABLE log_followers (
    workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
    name text NOT NULL,
    seq bigint NOT NULL DEFAULT 0,
    PRIMARY KEY (workspace_id, name)
  );
  INSERT INTO log_followers (workspace_id, name, seq) SELECT id, 'notify', last_seq FROM workspaces;
  `,
  `
  -- Phase 5 M7. Links in page content (backlinks), kept by the search indexer.
  CREATE TABLE page_links (
    workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
    source_id text NOT NULL,
    target_id text NOT NULL,
    kind text NOT NULL,
    block_id text,
    snippet text NOT NULL DEFAULT ''
  );
  CREATE INDEX page_links_target ON page_links (workspace_id, target_id);
  CREATE INDEX page_links_source ON page_links (workspace_id, source_id);

  -- Page history: a doc's state once it has been quiet a while, with who changed it.
  CREATE TABLE doc_snapshots (
    id bigserial PRIMARY KEY,
    workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
    doc_id text NOT NULL,
    seq bigint NOT NULL,
    state bytea NOT NULL,
    reason text NOT NULL DEFAULT 'edit',
    authors uuid[] NOT NULL DEFAULT '{}',
    created_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX doc_snapshots_doc ON doc_snapshots (workspace_id, doc_id, created_at DESC);
  -- Docs changed since their last snapshot, and when they last changed.
  CREATE TABLE history_pending (
    workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
    doc_id text NOT NULL,
    last_change timestamptz NOT NULL,
    PRIMARY KEY (workspace_id, doc_id)
  );
  INSERT INTO log_followers (workspace_id, name, seq) SELECT id, 'history', last_seq FROM workspaces;

  -- Pages published to the web (/p/<slug>).
  CREATE TABLE published_pages (
    workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
    page_id text NOT NULL,
    slug text NOT NULL UNIQUE,
    include_subpages boolean NOT NULL DEFAULT true,
    allow_indexing boolean NOT NULL DEFAULT false,
    title text NOT NULL DEFAULT '',
    description text NOT NULL DEFAULT '',
    published_by uuid REFERENCES users ON DELETE SET NULL,
    published_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, page_id)
  );

  -- Page views per day, and who viewed (a user, or a daily hash for public visitors).
  CREATE TABLE page_views (
    workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
    page_id text NOT NULL,
    day date NOT NULL,
    views integer NOT NULL DEFAULT 0,
    PRIMARY KEY (workspace_id, page_id, day)
  );
  CREATE TABLE page_viewers (
    workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
    page_id text NOT NULL,
    day date NOT NULL,
    viewer text NOT NULL,
    PRIMARY KEY (workspace_id, page_id, day, viewer)
  );
  `,
  // 10: Phase 6 M1. The "content" role (rows of a database, not its properties or
  // views), bot users (integrations, automations), and the job queue.
  `
  ALTER TABLE scope_access DROP CONSTRAINT scope_access_role_check;
  ALTER TABLE scope_access ADD CONSTRAINT scope_access_role_check
    CHECK (role IN ('full', 'edit', 'content', 'comment', 'view'));
  ALTER TABLE scopes DROP CONSTRAINT scopes_join_role_check;
  ALTER TABLE scopes ADD CONSTRAINT scopes_join_role_check
    CHECK (join_role IN ('full', 'edit', 'content', 'comment', 'view'));

  ALTER TABLE users ADD COLUMN kind text NOT NULL DEFAULT 'person'
    CHECK (kind IN ('person', 'bot'));

  -- Work done outside a request (webhooks, scheduled automations, digests). A job is
  -- written in the same transaction as what caused it; workers take due ones with
  -- FOR UPDATE SKIP LOCKED, so several servers never run the same job.
  CREATE TABLE jobs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid REFERENCES workspaces ON DELETE CASCADE,
    kind text NOT NULL,
    payload jsonb NOT NULL DEFAULT '{}',
    -- At most one open job per key (e.g. one next run of a schedule).
    key text,
    run_at timestamptz NOT NULL DEFAULT now(),
    attempts int NOT NULL DEFAULT 0,
    max_attempts int NOT NULL DEFAULT 6,
    locked_until timestamptz,
    last_error text,
    result jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    done_at timestamptz,
    failed_at timestamptz
  );
  CREATE INDEX jobs_due ON jobs (run_at) WHERE done_at IS NULL AND failed_at IS NULL;
  CREATE UNIQUE INDEX jobs_open_key ON jobs (key)
    WHERE key IS NOT NULL AND done_at IS NULL AND failed_at IS NULL;
  CREATE INDEX jobs_finished ON jobs (coalesce(done_at, failed_at))
    WHERE done_at IS NOT NULL OR failed_at IS NOT NULL;
  `,
  // 11: Phase 6 M2. Forms: public links (a token per form, only here, never in a doc),
  // and notifications of responses.
  `
  CREATE TABLE form_links (
    token text PRIMARY KEY,
    workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
    database_id text NOT NULL,
    view_id text NOT NULL,
    created_by uuid REFERENCES users ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (workspace_id, database_id, view_id)
  );

  ALTER TABLE notifications DROP CONSTRAINT notifications_kind_check;
  ALTER TABLE notifications ADD CONSTRAINT notifications_kind_check
    CHECK (kind IN ('mention', 'comment', 'reply', 'reminder', 'access', 'form'));
  `,
  // 12: Phase 6 M3. Automations: each one's webhook signing secret (kept here, never in
  // the doc everyone can read), and notifications from automations.
  `
  CREATE TABLE automation_secrets (
    workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
    database_id text NOT NULL,
    automation_id text NOT NULL,
    secret text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, database_id, automation_id)
  );

  ALTER TABLE notifications DROP CONSTRAINT notifications_kind_check;
  ALTER TABLE notifications ADD CONSTRAINT notifications_kind_check
    CHECK (kind IN ('mention', 'comment', 'reply', 'reminder', 'access', 'form', 'automation'));
  CREATE INDEX jobs_workspace_kind ON jobs (workspace_id, kind, created_at DESC);
  `,
  // 13: Phase 6 M5. Integrations: each is a bot user, in its workspace with the "bot" role
  // (pages are shared with it like with a person), and an API token stored as a hash.
  `
  ALTER TABLE workspace_members DROP CONSTRAINT workspace_members_role_check;
  ALTER TABLE workspace_members ADD CONSTRAINT workspace_members_role_check
    CHECK (role IN ('owner', 'admin', 'member', 'guest', 'bot'));

  CREATE TABLE integrations (
    id uuid PRIMARY KEY REFERENCES users ON DELETE CASCADE,
    workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
    name text NOT NULL,
    icon text,
    capabilities jsonb NOT NULL,
    created_by uuid REFERENCES users ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX integrations_workspace ON integrations (workspace_id, created_at);

  CREATE TABLE integration_tokens (
    integration_id uuid PRIMARY KEY REFERENCES integrations ON DELETE CASCADE,
    token_hash bytea NOT NULL UNIQUE,
    -- The token's last characters, to tell tokens apart in settings.
    hint text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    last_used_at timestamptz
  );
  `,
  // 14: Phase 6 M7. An integration's webhook subscription (its verification token is also
  // its signing secret), and email digests: each person's setting, a token for one-click
  // unsubscribe, and which notifications were emailed.
  `
  CREATE TABLE integration_webhooks (
    integration_id uuid PRIMARY KEY REFERENCES integrations ON DELETE CASCADE,
    workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
    url text NOT NULL,
    events text[] NOT NULL,
    verification_token text NOT NULL,
    verified_at timestamptz,
    -- Events are sent for changes after this log position (where it was when verified).
    from_seq bigint,
    paused_at timestamptz,
    -- Since when deliveries have been failing (null: the last one went through).
    failing_since timestamptz,
    last_error text,
    created_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX integration_webhooks_workspace ON integration_webhooks (workspace_id);

  ALTER TABLE users ADD COLUMN email_digest text NOT NULL DEFAULT 'mentions'
    CHECK (email_digest IN ('mentions', 'daily', 'never'));
  ALTER TABLE users ADD COLUMN unsubscribe_token text NOT NULL
    DEFAULT replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
  ALTER TABLE notifications ADD COLUMN emailed_at timestamptz;
  CREATE INDEX notifications_to_email ON notifications (user_id)
    WHERE read_at IS NULL AND archived_at IS NULL AND emailed_at IS NULL;
  `,
  // 15: Phase 8 N4. Quick find's filters: when each indexed page was made, and by whom.
  // Requests for access to a page (one pending per person and page), and their
  // notifications to the people who can share it.
  `
  ALTER TABLE search_index ADD COLUMN created_at bigint;
  ALTER TABLE search_index ADD COLUMN created_by text;

  CREATE TABLE access_requests (
    id uuid PRIMARY KEY,
    workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
    page_id text NOT NULL,
    requester_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
    role text NOT NULL CHECK (role IN ('view', 'comment', 'edit')),
    message text NOT NULL DEFAULT '',
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'declined')),
    created_at timestamptz NOT NULL DEFAULT now(),
    decided_by uuid REFERENCES users ON DELETE SET NULL,
    decided_at timestamptz
  );
  CREATE UNIQUE INDEX access_requests_pending ON access_requests (workspace_id, page_id, requester_id)
    WHERE status = 'pending';
  CREATE INDEX access_requests_requester ON access_requests (requester_id, created_at);

  ALTER TABLE notifications DROP CONSTRAINT notifications_kind_check;
  ALTER TABLE notifications ADD CONSTRAINT notifications_kind_check
    CHECK (kind IN ('mention', 'comment', 'reply', 'reminder', 'access', 'form', 'automation',
      'request'));
  `,
  // 16: Phase 8 N8. The "create" role (a database's "can create pages": add rows, and edit
  // only the ones you made).
  `
  ALTER TABLE scope_access DROP CONSTRAINT scope_access_role_check;
  ALTER TABLE scope_access ADD CONSTRAINT scope_access_role_check
    CHECK (role IN ('full', 'edit', 'content', 'create', 'comment', 'view'));
  ALTER TABLE scopes DROP CONSTRAINT scopes_join_role_check;
  ALTER TABLE scopes ADD CONSTRAINT scopes_join_role_check
    CHECK (join_role IN ('full', 'edit', 'content', 'create', 'comment', 'view'));
  `,
  // 17: Phase 8 N8. Share links: a page opened to anyone with the link who signs in (they
  // join as a guest with the link's role on it). One link per page; turning it off ends it.
  `
  CREATE TABLE share_links (
    id uuid PRIMARY KEY,
    workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
    page_id text NOT NULL,
    token text NOT NULL UNIQUE,
    role text NOT NULL CHECK (role IN ('view', 'comment', 'edit')),
    title text NOT NULL DEFAULT '',
    expires_at timestamptz,
    created_by uuid REFERENCES users ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE UNIQUE INDEX share_links_page ON share_links (workspace_id, page_id);
  `,
  // 18: files sent through the API (Phase 8 #43).
  `
  CREATE TABLE api_file_uploads (
    id uuid PRIMARY KEY,
    workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
    integration_id uuid NOT NULL REFERENCES integrations ON DELETE CASCADE,
    filename text NOT NULL,
    content_type text,
    file_id text,
    size bigint,
    created_at timestamptz NOT NULL DEFAULT now(),
    uploaded_at timestamptz
  );
  CREATE INDEX api_file_uploads_integration ON api_file_uploads (integration_id, created_at);
  `,
  // 19: published pages visitors may duplicate (Phase 8 #35).
  `
  ALTER TABLE published_pages ADD COLUMN allow_duplicate boolean NOT NULL DEFAULT false;
  `,
  // 20: an invite sent from a page's Share dialog carries the access to that page: accepting
  // it grants the role on the page's scope.
  `
  ALTER TABLE workspace_invites ADD COLUMN page_scope_id uuid REFERENCES scopes ON DELETE SET NULL;
  ALTER TABLE workspace_invites ADD COLUMN page_role text
    CHECK (page_role IN ('full', 'edit', 'content', 'create', 'comment', 'view'));
  `,
  // 21: AI agents over MCP, signed in with OAuth: the apps (clients) that asked, the
  // connections people allowed (a workspace, read or write), and their tokens.
  `
  CREATE TABLE oauth_clients (
    -- Dynamic registration: a random id. A metadata document: its https URL.
    id text PRIMARY KEY,
    kind text NOT NULL CHECK (kind IN ('registered', 'metadata')),
    name text NOT NULL,
    uri text,
    redirect_uris text[] NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    fetched_at timestamptz
  );

  CREATE TABLE oauth_codes (
    code_hash bytea PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
    workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
    client_id text NOT NULL REFERENCES oauth_clients ON DELETE CASCADE,
    scope text NOT NULL CHECK (scope IN ('read', 'write')),
    redirect_uri text NOT NULL,
    challenge text NOT NULL,
    resource text NOT NULL,
    expires_at timestamptz NOT NULL
  );

  CREATE TABLE agent_connections (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
    workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
    client_id text NOT NULL REFERENCES oauth_clients ON DELETE CASCADE,
    client_name text NOT NULL,
    scope text NOT NULL CHECK (scope IN ('read', 'write')),
    resource text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    last_used_at timestamptz,
    revoked_at timestamptz
  );
  CREATE INDEX agent_connections_user ON agent_connections (user_id);

  CREATE TABLE agent_tokens (
    token_hash bytea PRIMARY KEY,
    connection_id uuid NOT NULL REFERENCES agent_connections ON DELETE CASCADE,
    kind text NOT NULL CHECK (kind IN ('access', 'refresh')),
    expires_at timestamptz NOT NULL,
    -- A refresh token is used once; using it again means it leaked.
    used_at timestamptz
  );
  CREATE INDEX agent_tokens_connection ON agent_tokens (connection_id);

  ALTER TABLE workspaces ADD COLUMN agents_allowed boolean NOT NULL DEFAULT true;
  `,
  // 22: which docs show which attachments (by content hash), kept by the indexer, so a
  // file is served only to someone who may read a doc that shows it. Indexing again from
  // the start fills it for existing workspaces.
  `
  CREATE TABLE doc_files (
    workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
    file_hash text NOT NULL,
    doc_id text NOT NULL,
    PRIMARY KEY (workspace_id, file_hash, doc_id)
  );
  CREATE INDEX doc_files_doc ON doc_files (workspace_id, doc_id);

  DELETE FROM search_state;
  `,
  // 23: plugins, other apps' MCP servers a workspace's automations and buttons call: where
  // they are, how they sign in (the secret sealed by the server), who may use them, and the
  // tools they last listed. A sign-in in progress keeps its state's hash for 10 minutes.
  `
  CREATE TABLE plugins (
    id uuid PRIMARY KEY,
    workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
    name text NOT NULL,
    url text NOT NULL,
    auth text NOT NULL CHECK (auth IN ('none', 'header', 'oauth')),
    header_name text,
    secret text,
    usable_by text NOT NULL DEFAULT 'admins' CHECK (usable_by IN ('admins', 'members')),
    tools jsonb NOT NULL DEFAULT '[]',
    disabled_tools text[] NOT NULL DEFAULT '{}',
    status text NOT NULL DEFAULT 'new'
      CHECK (status IN ('new', 'connected', 'needs_auth', 'failing')),
    last_error text,
    created_by uuid REFERENCES users ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    last_used_at timestamptz,
    pending_state bytea UNIQUE,
    pending_user_id uuid REFERENCES users ON DELETE CASCADE,
    pending_expires_at timestamptz
  );
  CREATE INDEX plugins_workspace ON plugins (workspace_id);
  `,
  // 24: integrations: each person connects their own account. A plugin gains the directory
  // app it's from and an OAuth client (one its admins registered, or one it registered itself,
  // shared by its people); each person's sign-in or token, and a sign-in in progress, moves to
  // a connection (an existing plugin's to whoever added it).
  `
  ALTER TABLE plugins ADD COLUMN catalog_key text, ADD COLUMN oauth_client text;
  CREATE TABLE plugin_connections (
    plugin_id uuid NOT NULL REFERENCES plugins ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
    secret text,
    status text NOT NULL DEFAULT 'new'
      CHECK (status IN ('new', 'connected', 'needs_auth', 'failing')),
    last_error text,
    created_at timestamptz NOT NULL DEFAULT now(),
    last_used_at timestamptz,
    pending_state bytea UNIQUE,
    pending_expires_at timestamptz,
    PRIMARY KEY (plugin_id, user_id)
  );
  CREATE INDEX plugin_connections_user ON plugin_connections (user_id);
  INSERT INTO plugin_connections (plugin_id, user_id, secret, status, last_error, created_at, last_used_at)
    SELECT id, created_by, secret, status, last_error, created_at, last_used_at FROM plugins
    WHERE created_by IS NOT NULL AND secret IS NOT NULL AND auth <> 'none';
  ALTER TABLE plugins DROP COLUMN secret, DROP COLUMN pending_state,
    DROP COLUMN pending_user_id, DROP COLUMN pending_expires_at;
  `,
  // 25: mail accounts (Gmail, Outlook) for the Inbox: a person may connect several to one mail
  // integration, each kept by its address with its sealed tokens. A sign-in in progress keeps
  // its state's hash and PKCE verifier for 10 minutes.
  `
  CREATE TABLE mail_accounts (
    id uuid PRIMARY KEY,
    plugin_id uuid NOT NULL REFERENCES plugins ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
    email text NOT NULL,
    name text NOT NULL DEFAULT '',
    secret text NOT NULL,
    status text NOT NULL DEFAULT 'connected'
      CHECK (status IN ('connected', 'needs_auth', 'failing')),
    last_error text,
    created_at timestamptz NOT NULL DEFAULT now(),
    last_used_at timestamptz,
    UNIQUE (plugin_id, user_id, email)
  );
  CREATE INDEX mail_accounts_user ON mail_accounts (user_id);
  CREATE TABLE mail_signins (
    state bytea PRIMARY KEY,
    plugin_id uuid NOT NULL REFERENCES plugins ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
    verifier text NOT NULL,
    expires_at timestamptz NOT NULL
  );
  `,
  // 26: Workspace roles for members: Editor (edit), Commenter (comment) or Viewer (view), the
  // most a member may do anywhere in the workspace. Owners, admins, guests and bots keep "edit"
  // (guests are limited by what's shared with them).
  `
  ALTER TABLE workspace_members ADD COLUMN access text NOT NULL DEFAULT 'edit'
    CHECK (access IN ('edit', 'comment', 'view'));
  ALTER TABLE workspace_invites ADD COLUMN access text NOT NULL DEFAULT 'edit'
    CHECK (access IN ('edit', 'comment', 'view'));
  `,
  // 27: SSH keys people use with the server's SSH gateway (teammates over SSH): the public
  // key, its SHA-256 fingerprint (how a connection finds it), and when it was last used.
  `
  CREATE TABLE ssh_keys (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
    public_key text NOT NULL,
    fingerprint text NOT NULL UNIQUE,
    label text NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL DEFAULT now(),
    last_used_at timestamptz
  );
  CREATE INDEX ssh_keys_user ON ssh_keys (user_id);
  `,
  // 28: who each connected account is (the app's id for it, and its email and whether the app
  // says it's verified), so one person's account can't be linked by someone else; the
  // address a mail sign-in comes back to (a loopback one for built-in clients); and the
  // activity log people see in Integrations (connected, disconnected, data read…).
  `
  ALTER TABLE plugin_connections ADD COLUMN provider_account_id text,
    ADD COLUMN account_email text, ADD COLUMN email_verified boolean,
    ADD COLUMN identity_source text;
  CREATE UNIQUE INDEX plugin_connections_account ON plugin_connections (plugin_id, provider_account_id)
    WHERE provider_account_id IS NOT NULL;
  ALTER TABLE mail_accounts ADD COLUMN provider_account_id text,
    ADD COLUMN email_verified boolean;
  CREATE UNIQUE INDEX mail_accounts_account ON mail_accounts (plugin_id, provider_account_id)
    WHERE provider_account_id IS NOT NULL;
  ALTER TABLE mail_signins ADD COLUMN redirect_uri text;
  CREATE TABLE connected_events (
    id bigserial PRIMARY KEY,
    workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
    plugin_id uuid REFERENCES plugins ON DELETE SET NULL,
    app text NOT NULL,
    user_id uuid REFERENCES users ON DELETE SET NULL,
    account text,
    action text NOT NULL,
    detail text,
    count integer NOT NULL DEFAULT 1,
    at timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX connected_events_workspace ON connected_events (workspace_id, at DESC);
  `,
  // Row and field rules of databases (who sees which rows and properties).
  `
  CREATE TABLE database_rules (
    workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
    database_id text NOT NULL,
    rules jsonb NOT NULL,
    updated_by uuid REFERENCES users ON DELETE SET NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, database_id)
  );
  -- The form each device was last sent a ruled database in (a projection, or whole).
  CREATE TABLE database_rules_devices (
    workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
    device_id text NOT NULL,
    database_id text NOT NULL,
    projected boolean NOT NULL,
    PRIMARY KEY (workspace_id, device_id, database_id)
  );
  `,
  // My tasks: who each database row is assigned to (a Person property), with its first
  // date, whether it's done and its status (and which properties those are, for row rules).
  `
  CREATE TABLE row_tasks (
    workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
    row_id text NOT NULL,
    user_id text NOT NULL,
    database_id text NOT NULL,
    person_property text NOT NULL,
    due text,
    due_property text,
    done boolean NOT NULL,
    done_property text,
    status text,
    status_property text,
    PRIMARY KEY (workspace_id, row_id, user_id)
  );
  CREATE INDEX row_tasks_user ON row_tasks (workspace_id, user_id, done);
  CREATE INDEX row_tasks_database ON row_tasks (workspace_id, database_id);
  -- Index every workspace again (once) so existing databases' assignments are listed.
  DELETE FROM search_state;
  `,
  // 31: end-to-end encrypted teamspaces (E2E_TEAMSPACES). A scope's docs are sealed by the
  // members' devices under the scope's key; the server keeps the sealed bytes apart, in
  // sealed_updates (sharing the workspace's seq), so nothing that reads docs ever sees them.
  `
  ALTER TABLE scopes
    ADD COLUMN encrypted boolean NOT NULL DEFAULT false,
    -- The key generation docs must be sealed under (it goes up when someone loses access).
    ADD COLUMN epoch integer NOT NULL DEFAULT 1,
    -- Someone lost access: a member's device should make the next epoch's key.
    ADD COLUMN needs_rotation boolean NOT NULL DEFAULT false;

  CREATE TABLE sealed_updates (
    workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
    seq bigint NOT NULL,
    doc_id text NOT NULL,
    data bytea NOT NULL,
    epoch integer NOT NULL,
    device_id text,
    user_id uuid,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, seq)
  );
  CREATE INDEX sealed_updates_doc ON sealed_updates (workspace_id, doc_id, seq);

  -- A person's devices that can open encrypted scopes (their public keys only).
  CREATE TABLE devices (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
    -- Ed25519 (signs updates and envelopes), then X25519 (envelopes are sealed to it).
    public_keys bytea NOT NULL CHECK (length(public_keys) = 64),
    sign_key bytea NOT NULL UNIQUE CHECK (length(sign_key) = 32),
    name text NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL DEFAULT now(),
    revoked_at timestamptz
  );
  CREATE INDEX devices_user ON devices (user_id);

  -- A scope key, sealed to one device (only that device can open it).
  CREATE TABLE key_envelopes (
    scope_id uuid NOT NULL REFERENCES scopes ON DELETE CASCADE,
    epoch integer NOT NULL,
    device_id uuid NOT NULL REFERENCES devices ON DELETE CASCADE,
    envelope bytea NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (scope_id, epoch, device_id)
  );
  CREATE INDEX key_envelopes_device ON key_envelopes (device_id);

  -- A person's scope keys, sealed under their recovery key (which the server never sees).
  CREATE TABLE key_backups (
    user_id uuid PRIMARY KEY REFERENCES users ON DELETE CASCADE,
    blob bytea NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
  );

  -- Attachments of encrypted scopes (stored sealed): who may fetch them is decided by the
  -- scope, since the server can't see which pages use them.
  CREATE TABLE scope_files (
    workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
    file_id text NOT NULL,
    scope_id uuid NOT NULL REFERENCES scopes ON DELETE CASCADE,
    uploaded_by uuid REFERENCES users ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, file_id)
  );
  CREATE INDEX scope_files_scope ON scope_files (scope_id);
  `,
  // 32: the phone apps sign in with a token, like the desktop app.
  `
  ALTER TABLE sessions DROP CONSTRAINT sessions_kind_check;
  ALTER TABLE sessions ADD CONSTRAINT sessions_kind_check
    CHECK (kind IN ('web', 'desktop', 'mobile'));
  `,
];

/** Bring the schema up to date. Safe with several servers starting at once (a lock). */
export async function migrate(pool: pg.Pool): Promise<number> {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock(7351002)');
    await client.query(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
        version int PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`,
    );
    const { rows } = await client.query<{ version: number | null }>(
      'SELECT max(version) AS version FROM schema_migrations',
    );
    const current = rows[0]?.version ?? 0;
    for (let v = current; v < MIGRATIONS.length; v++) {
      await client.query('BEGIN');
      try {
        await client.query(MIGRATIONS[v]!);
        await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [v + 1]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    }
    return MIGRATIONS.length;
  } finally {
    await client.query('SELECT pg_advisory_unlock(7351002)').catch(() => {});
    client.release();
  }
}
