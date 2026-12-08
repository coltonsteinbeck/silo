# Local image and video safety

Silo requires a healthy local classifier for user-supplied images and generated images and videos. Text messaging without images, radio and voice do not depend on this service. Configure an operator-owned classifier with installed models and set `SILO_MEDIA_CLASSIFIER_SOCKET` to its absolute Unix socket path. Silo does not install a model or contact an external classifier.

The classifier must independently inspect the complete artifact. Use a service that validates and decodes the declared format under its own resource limits, applies your content policy to images and the whole video including any audio, and refuses formats or durations it cannot inspect. Protect its socket and parent directory with permissions limited to its service account and the bot. Run the service without outbound networking or request-body logging. For Compose, bind-mount its socket directory into the bot container and configure the path as seen inside the container.

## HTTP protocol over the socket

Silo sends `X-Silo-Purpose` with one of `input-image`, `output-image` and `output-video`. A successful response must use HTTP 200, `Content-Type: application/json` and at most 2 KiB of JSON.

- `GET /v1/health` checks the requested capability before billable dispatch. Return `{"version":1,"purpose":"output-video","ready":true}` only once the required model and policy have loaded and can inspect that medium. Silo waits up to two seconds.
- `POST /v1/classify` sends the complete file as a binary body, with its MIME type and length. Return `{"version":1,"purpose":"output-video","ready":true,"sha256":"<lowercase SHA-256 of the entire request body>","verdict":"allow"}` only after examination. Use `"verdict":"deny"` for a policy refusal. Report an unavailable capability with `"ready":false` or a service error. Silo waits up to 30 seconds and cancels requests on shutdown.
- Supported file types are PNG, JPEG, WebP, single-frame GIF, MP4, QuickTime and WebM, subject to the selected provider’s own restrictions. Images used as references are limited to 20 MiB in total per request. Native xAI image edits also limit the entire encoded request to 20 MiB. Allow room for base64 expansion, the prompt and request metadata: the usable raw image total is below 15 MiB. Delivery accepts at most 24 MiB per file. File type checks supplement the classifier’s required content inspection.
- The classifier receives file bytes and purpose. It receives no Discord IDs, source URLs, prompts or provider credentials. Silo checks the digest and uploads the same buffer the classifier approved. An unavailable classifier before generation stops dispatch. If it fails after a provider has generated an artifact, Silo withholds delivery and the provider usage remains billable.

The socket integration tests exercise the protocol with synthetic verdicts. Before enabling production media, verify your chosen service classifies known policy fixtures for each enabled capability and returns unavailable when its model stops.


For the production Compose template, a local override can expose the classifier
to the bot. Set `MEDIA_CLASSIFIER_DIR` to a protected host directory containing
the service socket named `classifier.sock`.

```yaml
services:
  bot:
    environment:
      SILO_MEDIA_CLASSIFIER_SOCKET: /run/media-safety/classifier.sock
    volumes:
      - ${MEDIA_CLASSIFIER_DIR:?Set the classifier socket directory}:/run/media-safety:ro
```

Gateway health remains available while media is disabled. Verify the service's
health reply for each required purpose from the bot's runtime environment.
