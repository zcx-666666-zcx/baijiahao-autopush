# Baijiahao browser worker

This worker runs the Baijiahao browser workflow on Linux with Playwright and
Chromium. It is an internal service for the API container; it must not be
exposed to the public network and it must never expose a Chrome DevTools port.

The worker keeps one persistent Chromium profile per `(user_id, account_id)`:

```text
PROFILE_DIR/<user_id>/<account_id>/
```

The profile contains third-party login state and is sensitive. Mount it as a
private volume with mode `0700`, keep it out of Git, and back it up only through
an encrypted server backup process.

## Configuration

```text
BACKEND_URL=http://api:8000
WORKER_TOKEN=<same 32+ character secret as the API>
WORKER_HOST=0.0.0.0       # only inside the private compose network
WORKER_PORT=8001
DATA_DIR=/data
PROFILE_DIR=/profiles
PUBLISH_ENABLED=false     # enable only after live preparation is validated
```

The API must provide the following internal endpoints using the same bearer
token:

- `POST /internal/worker/claim`
- `POST /internal/worker/jobs/{job_id}/state`

The worker reports `preparing`, then persists `submitting` immediately before
the single final publish click. A click that cannot be confirmed becomes
`unknown` and is never automatically retried. Publishing is disabled by
default and queued jobs are not claimed while disabled.

## Login handoff

The API can proxy an authenticated, short-lived login session:

- `POST /sessions/{account_id}/start` with `{ "user_id": "..." }`
- `GET /sessions/{account_id}/screenshot`
- `POST /sessions/{account_id}/action`
- `POST /sessions/{account_id}/finish`

The browser is headless and the action API accepts only bounded clicks,
dragging, scrolling, keyboard keys, and text input. It does not accept arbitrary
URLs or JavaScript. The API layer must check user ownership before proxying
these calls. One browser session is allowed at a time and an idle login session
closes after 60 seconds.

This validation-stage worker shares an operating-system user and filesystem
mounts among accounts. Separate profiles and browser sandboxing are not a
complete multi-tenant security boundary; do not open registration to untrusted
users without per-tenant isolation and a security review.

The current migrated article contract is the existing exhibition template:
four non-empty paragraphs and four ordered images. Other article shapes must be
handled by a separate platform template before enabling them for a job.
