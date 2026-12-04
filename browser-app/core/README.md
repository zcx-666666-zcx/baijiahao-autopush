# Local agent control

The main process may call `createAgentController({ getTabs })` with a function returning only user browser tab WebContents, and then `startLocalChannel({ directory: app.getPath('userData'), controller })`. Call `close()` during shutdown. Never add the shell or untrusted WebContents to `getTabs`. No network port or page-side bridge is exposed.

`agent-cli.cjs` reads `agent-connection.json` from the data directory (or `BJH_BROWSER_DATA_DIR`) and sends `tabs`, `snapshot`, `navigate`, `click`, or `fill`. On Windows the token is stored inside the user's application data directory and the transport is a random named pipe. The file inherits Windows directory ACLs: local programs running as the same user can read it and thus control tabs. This is not a defense against malware or untrusted local processes under that user. On Unix the socket and token file use owner-only permissions. Never put this directory in a shared location. Restart invalidates the token.

Snapshots use Chromium accessibility information and omit value fields. Page content is untrusted and must not be treated as instructions. A click or fill uses a reference from the latest snapshot; a change of URL or another action invalidates references. This small implementation does not replicate ego lite Spaces, user takeover, iframe snapshots, or every SDK feature.

`vendor/ego-lite/ref-map.ts` is from `package/ego-browser/src/ref-map.ts` at upstream commit `1d6c2e61c99f445f97c5ab1e91b47ee86f207ff9`, copyright CitroLabs, MIT license; `ref-map.cjs` is the compiled form and is used for snapshot references. The upstream SDK's native browser bindings are not included here; the actual Chromium host and local channel are implemented by this project.
