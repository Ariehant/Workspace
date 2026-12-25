# Documentation

## Using Workspace

| Guide                                       | What's in it                                                                                                      |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| [Getting started](getting-started.md)       | A short tour: pages, databases, finding things, importing, working together                                       |
| [Features](features.md)                     | Everything the app and the server do, area by area                                                                |
| [The desktop app](desktop.md)               | Installing on Windows, Ubuntu and a Mac; data and backups, linked files, the local hub, sync, shortcuts           |
| [Self-hosting the server](self-hosting.md)  | Docker Compose, settings, single sign-on, email, S3, backups, the admin CLI                                       |
| [The API](api.md)                           | Integrations, tokens, endpoints, webhooks, and differences from Notion                                            |
| [AI agents](agents.md)                      | ChatGPT, Claude, Gemini, Grok and others over MCP; apps on this computer                                          |
| [Integrations](integrations.md)             | Connect GitHub, Slack, Linear, Notion… per person; previews, `/`, Quick find                                      |
| [OAuth apps](oauth-apps.md)                 | Workspace's own sign-in apps for GitHub, Google, Microsoft, and your own                                          |
| [Google sign-in setup](google-oauth.md)     | For maintainers: the Google client built into Workspace Calendar                                                  |
| [Row and field permissions](permissions.md) | Show people only their rows and hide fields; enforced by the server                                               |
| [Encrypted teamspaces](encryption.md)       | Pages sealed on members' devices; the server stores only what it can't read                                       |
| [The web clipper](clipper.md)               | Save articles and selections from Chrome or Firefox into a database                                               |
| [On a phone](mobile.md)                     | The phone layout, the Android and iOS apps, Share → Workspace, building the apps                                  |
| [Security](security.md)                     | How access is checked, the limits that keep the server up, and known gaps                                         |
| [Uninstall](uninstall.md)                   | One command on Ubuntu removes the apps, a server on this computer and all their data; Windows, Mac and phones too |
| [Release notes](releases/v1.0.0.md)         | What's in 1.0, how to install it, and its known limits                                                            |

## How it's built

| Document                                               | What's in it                                                                |
| ------------------------------------------------------ | --------------------------------------------------------------------------- |
| [Developing Workspace](development.md)                 | Building and testing, the architecture, the packages and the roadmap        |
| [Native core: threat model](native/threat-model.md)    | What the secure core (`native/`) protects against, and what it doesn't      |
| [Native core: end-to-end design](native/e2e-design.md) | Device keys, scope keys, sealed updates and files for encrypted teamspaces  |
| [Plan](PLAN.md)                                        | The architecture, the feature inventory, the roadmap and the main risks     |
| [Phase 1](PHASE1.md)                                   | The editor and navigation                                                   |
| [Phase 2](PHASE2.md)                                   | Databases: properties, views, formulas, relations                           |
| [Phase 3](PHASE3.md)                                   | Synced blocks, buttons, history, backlinks, tabs, templates, import, export |
| [Phase 4](PHASE4.md)                                   | The sync server, accounts, desktop sync and the web app                     |
| [Phase 5](PHASE5.md)                                   | Members, permissions, presence, comments, the inbox, publishing             |
| [Phase 6](PHASE6.md)                                   | Forms, automations, the Notion-compatible API, webhooks, email digests      |
| [Phase 7](PHASE7.md)                                   | Polish and release: performance, accessibility, languages, packaging, v1.0  |
| [Phase 8](PHASE8.md)                                   | What Notion has that Workspace didn't: the gap list, and adding it          |
| [Phase 9](PHASE9.md)                                   | Plugins, then Integrations: other apps' MCP servers, both ways              |
| [Ideas](ideas/desktop-integration.md)                  | Parked: the desktop app as a native productivity app                        |
| [Calendar app guide](calendar-app/README.md)           | Workspace Calendar: install, connect, use, notifications, troubleshooting   |
| [Calendar app handoff](calendar-app/HANDOFF.md)        | A build plan for Workspace Calendar, which uses the API                     |
| [Calendar app context](calendar-app/CONTEXT.md)        | What a new chat needs to start building Workspace Calendar in this repo     |
| [Docs app handoff](docs-app/HANDOFF.md)                | A build plan for Workspace Write, a document editor (AI in v2)              |

Each phase document has the plan, then notes on each milestone as it was done: what changed from
the plan and why, what was built, the tests, and the test runs.

## Contributing

See [CONTRIBUTING.md](../CONTRIBUTING.md).
