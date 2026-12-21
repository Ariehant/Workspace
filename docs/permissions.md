# Row and field permissions

On a Workspace server, a database can show some people only **their own rows** and hide
**sensitive fields** without hiding the whole database. A sales team sees only the deals they
own, a contractor only the tasks assigned to them, and nobody but managers sees the Salary
column.

The server enforces the rules. Hidden rows and fields never reach the devices of the people
they restrict: not through sync, the web app's offline copy, search, exports, notifications,
webhooks, the REST API or AI apps (MCP).

<img src="images/permissions-dialog.png" alt="The Permissions dialog: rows by Owner, Cost hidden from others" width="720">

## Set them

Open the database, then **••• (Database options) → Permissions…**. Only people with **Full** or
**Can edit** access to the database see this item. It isn't in the desktop-only app, because
rules need a server to enforce them.

- **Rows:** pick one or more Person properties, or **Created by**. Others then see only the rows
  where one of these includes them. Leave all unticked to show every row.
- **Hidden from others:** tick the fields others mustn't see. A formula or rollup that uses a
  hidden field is hidden too. So are view filters, sorts and groups on a hidden field, and
  charts and dashboard widgets that use one. The title can't be hidden.
- **Always see everything:** people and groups the rules don't apply to (a team lead, say).

**Save** applies the rules at once, to everyone connected. Above the views, you then see a line
such as "Others: Rows by Owner · 1 field hidden"; click it to change the rules.

## Who they apply to

| Who                                                     | Sees                                   |
| ------------------------------------------------------- | -------------------------------------- |
| People with Full or Can edit access to the database     | Everything (they manage the database)  |
| People and groups under **Always see everything**       | Everything                             |
| Everyone else: viewers, commenters, "Can edit content", | Only their rows, without hidden fields |
| "Can create pages", guests, integrations and AI apps    |                                        |

Someone restricted sees "You see only the rows and fields shared with you." above the views.

<img src="images/permissions-restricted.png" alt="A viewer's table: one row, no Cost column, and the note about shared rows" width="720">

## What restricted people can do

They work as before, on what they see:

- With **Can edit content**, they edit the values they see on their rows. With **Can create
  pages**, they add rows. A new row can't fill a hidden field.
- Writing a hidden field, or a row they don't see, is refused.
- A row's page and comments open only if they see the row.
- When someone assigns them a row, it appears on their devices, with its page. When it's taken
  away, it goes.
- Edits made offline are kept. When they reconnect, the server works them into the database.

## How it works

The server keeps the rules in its own database (table `database_rules`), never inside the
database's document. Each restricted person gets their own copy of the database, a
**projection**. The server stores it like any other document and sends it to them under the
database's id, so their apps work unchanged.

- **Changes to the database:** the server updates the projections, writing only what changed
  and loading one document at a time.
- **Restricted edits:** the server checks them against the projection and the rules, then
  applies them to the database.
- **Changed rules:** a device holding the database in the old form, whole or projected, has its
  copy replaced on the spot, or when it next connects. The server remembers which form each
  device has, so offline edits aren't lost in the swap.
- **Search:** a ruled database's hidden fields aren't indexed at all, and results drop rows the
  searcher doesn't see.
- **Exports, notifications, digests and webhooks:** these use the same projection, or the same
  row check.
- **REST API and MCP:** an integration or AI app restricted by the rules reads the database as
  its projection. Rows it doesn't see are "not found".

## Limits

- Rules exist only on a server. A desktop-only workspace has no one to restrict.
- People who can edit the database's structure always see everything: they could otherwise
  change the rules or the properties.
- History (page versions) of a ruled database is only for people who see everything.
