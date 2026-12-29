# Build Modes and Environment Variables

*[中文](./build-modes.md)*

pi-square Desktop does not require a pi-square backend. Sessions, the coding agent, plugins, themes, the IM gateway and the knowledge base run locally. Models use the API keys you configure. The ability marketplace reads GitHub repositories directly.

The built-in source `pi-square-official` points to the `gh-pages` branch of the [official pi-square plugin marketplace](https://github.com/pi-square-lab/pi-square-marketplace). **No environment variables are required.** You can refresh this source and toggle automatic catalog updates, but you cannot disable, rename, retarget or delete it in the UI. Refreshing the catalog does not upgrade plugins.

Under Abilities → Marketplace sources, add, edit, enable, disable or remove custom GitHub sources without rebuilding. Sources sync independently. Disabling or removing a source does not uninstall abilities. Custom sources can supply skills, MCP servers and other supported non-plugin abilities, but cannot install external plugins.

Only the official source can install a marketplace version of a verified bundled plugin with the same ID. `pi-square-actions`, `image-gen` and `pi-square-ui-design` require system APIs and can only be updated with Desktop. The first install may match the bundled version; subsequent updates must be newer. Each install or update starts disabled. Review permissions and commands and confirm activation anew. Uninstalling the marketplace version restores the bundled version. See the [GitHub marketplace format](../open-marketplace.md).

---

## Building a package

Windows, macOS and Linux share the following commands. Use the Node.js and pnpm versions pinned by the repository and install dependencies at the repository root first:

```bash
cd apps/desktop
pnpm run dist:opensource --target dir  # Unpacked directory for local verification
pnpm run dist:opensource               # Unsigned QA package for the host platform
```

`dist:opensource` reads `.env.opensource` and clears the unsupported `PI_SQUARE_SERVER_URL` and `PI_SQUARE_SITE_URL` variables. Direct packaging fails preflight if either variable is nonempty.

## Environment files

See [.env.example](../../apps/desktop/.env.example) for the variable index. Put local overrides in `apps/desktop/.env.<mode>` and keep them out of Git. Restart the development process or rebuild after changing these values. To pick up new marketplace content, just refresh the catalog.

When packaging, `PI_SQUARE_BUILD_ENV=<mode>` selects which `.env.<mode>` to load:

```bash
PI_SQUARE_BUILD_ENV=production pnpm run pack  # Reads .env.production
pnpm run pack:test                          # Equivalent to PI_SQUARE_BUILD_ENV=test pnpm run pack
```

Precedence: **inline on the command line > process environment > `.env.<mode>` > `.env` > code defaults**.

### Overriding the built-in source

Only set these values if you distribute a build that **replaces** the built-in source. A different repository, branch or archive URL does not confer permission to install official plugins. Clearing the overrides restores the defaults without promoting user-added sources.

```bash
PI_SQUARE_OPEN_MARKETPLACE_REPOSITORY=your-org/your-marketplace
PI_SQUARE_OPEN_MARKETPLACE_REF=main
```

---

## Variable reference

### Marketplace sources

| Variable | Description |
| --- | --- |
| `PI_SQUARE_OPEN_MARKETPLACE_REPOSITORY` | GitHub `owner/repo` or HTTPS repository URL. Unset, empty or whitespace-only values select `pi-square-lab/pi-square-marketplace` |
| `PI_SQUARE_OPEN_MARKETPLACE_REF` | Branch name. Defaults to `gh-pages` for the official repository and `main` for other repositories |
| `PI_SQUARE_OPEN_MARKETPLACE_ARCHIVE_URL` | Normally derived from the repository and branch. Overrides must be public HTTPS archive URLs without credentials, query strings or fragments |

### Build-time trimming

| Variable | Description |
| --- | --- |
| `PI_SQUARE_SPEECH_INPUT_ENABLED` | Build-wide speech input switch; only `true` / `false`, enabled by default. When enabled, only Windows x64 packages include the Sherpa native engine, the recognition host and the microphone entry; `false` excludes all three. No value bundles the speech model |
| `PI_SQUARE_TENANT` | System-plugin tenant, decides which presets get packaged. See `packages/plugins/tenants.json` |
| `PI_SQUARE_BUILD_ENV` | Selects which `.env.<mode>` to load |

### What default packages leave out

Default packages contain neither speech model data nor Node.js or Python interpreters. Building and packaging do not contact model or interpreter download sources:

- Users confirm the speech model download in the app. `pnpm run prepare:speech-models` and `pnpm run prepare:speech-models:dev` are for development and real-model testing only.
- Node.js / Python prefer a compatible installation already on the machine; when none exists, users can install a private copy for pi-square from Settings → Environment.
- `PI_SQUARE_VENDOR_PLATFORM` is still a target platform tag for the CLI, IM gateway, native dependencies and speech target resolution; it no longer downloads interpreters. `PI_SQUARE_SKIP_VENDOR` has no effect.
- During packaging, `prepare-pack.js` refuses to register `speech-models` / `vendor` resources, and the electron-builder `afterPack` hook checks the real output: neither directory may exist, and Sherpa may only appear in a speech-enabled Windows x64 package.

### Development toggles

| Variable | Description |
| --- | --- |
| `PI_SQUARE_SHOW_UI_THEME` | `true` reveals the "UI theme" section in appearance settings |

### Application and plugin updates

Desktop currently supports unsigned QA builds only. The packager sets `publish: null` and `--publish=never` and does not infer an app update feed. It rejects nonempty `PI_SQUARE_UPDATE_*`, `PI_SQUARE_E2E_UPDATE_*` and `PI_SQUARE_PUBLISH_*` variables. In-app update checks, downloads and installation are disabled.

The plugin marketplace distributes `.pisquarepkg` files independently. Changing the marketplace source does not configure Desktop updates. Building Desktop does not publish plugins.

### Observability

| Variable | Description |
| --- | --- |
| `PI_SQUARE_MAIN_SOURCEMAP` | Emit a main-process source map for local stack debugging without uploading |
| `PI_SQUARE_TRACING` | Set to `langfuse` to trace agent / LLM / tool calls end to end |
| `PI_SQUARE_TRACING_TRACE_NAME` · `LANGFUSE_PUBLIC_KEY` · `LANGFUSE_BASE_URL` | Langfuse configuration |
| `LANGFUSE_TRACING_ENVIRONMENT` · `LANGFUSE_RELEASE` · `OTEL_SERVICE_NAME` | Optional metadata |

---

## Secrets

Keep PATs, upload credentials, signing certificates and `LANGFUSE_SECRET_KEY` out of `.env` files and the repository. Configure a read-only token for each private GitHub source in the app. QA packaging rejects signing and notarization credentials as well as `PI_SQUARE_MAC_SIGNING_MODE=adhoc`. Do not reuse another product's credentials, signatures or grants.

---

## CI

The `prepare` job in the [Desktop workflow](../../.github/workflows/desktop-release.yml) resolves the marketplace coordinates. Manual inputs `marketplace_repository` and `marketplace_ref` take precedence over the corresponding Environment or repository variables `PI_SQUARE_OPEN_MARKETPLACE_REPOSITORY` and `PI_SQUARE_OPEN_MARKETPLACE_REF`. Desktop applies the defaults above if neither is set. The workflow form does not authorize signing or publishing.

**Plugin releases use a separate workflow in the marketplace repository.** `main` holds the source for the 12 plugins in the `production/common` [bundled inventory](../../packages/plugins/tenants.json). `gh-pages` serves `.pi-square/marketplace.json` and presentation assets.

- Pull requests, pushes and unconfirmed manual runs only validate candidates.
- To publish, a maintainer must select the official marketplace's `main` branch and manually trigger `workflow_dispatch` with `confirm=publish`. Validation must pass and the required stable Desktop release must exist.
- Plugin assets live in that repository at `/releases/download/<id>-v<version>/<id>-<version>.pisquarepkg`. No official release has been made. Source code and local candidates are not installable releases.
