# VaultSpec Drive

Post-quantum encrypted file storage on your VaultSpec account. Files, names and thumbnails are encrypted on your
device before upload; sharing goes to a person's VaultSpec address key, and public links keep their key after the `#`.

Status: the Drive API, the web app, sharing and storage plans are built and tested locally; the Android app and the
desktop sync app are in progress.

- [spec/drive.md](spec/drive.md): the Drive encryption format (vsd v1), with test vectors in
  [spec/vsd-vectors.json](spec/vsd-vectors.json).
- [web/](web/): the web prototype with sample files. Uploads in the prototype really are encrypted in the tab with the
  vsd format, then kept in memory only; nothing is sent anywhere.
- [server/](server/): the Drive API (Fastify, Postgres, S3). File content never passes through it: devices send and
  fetch encrypted chunks straight from S3 with short-lived signed URLs.
- [PRODUCT.md](PRODUCT.md): who Drive is for and what it promises.

## The Drive API, locally

```bash
make up            # Postgres 5435, S3 stand-in 8334, Drive API 8098
cd server && npm install
npm test           # API tests against the stack
npm run test:big   # 2 GB upload, cut and resumed, downloaded and checked (about a minute and a half)
```

Uploads: `POST /v1/uploads` holds the space (refused before any bytes move if it won't fit), `POST
/v1/uploads/:id/urls` signs a URL per encrypted chunk, `GET /v1/uploads/:id` says what storage holds (resume from it),
`POST /v1/uploads/:id/commit` makes the file appear. Storage is one number per account, Drive and Mail together; Mail
reports its part to `PUT /internal/usage/:userId/mail`.

## Run the prototype

```bash
cd web
npm install
npm run dev        # http://localhost:5191
npm test           # format tests and the published vectors
npm run vectors    # rewrite spec/vsd-vectors.json
```

The shared primitives (`web/src/crypto/vsp.ts`) are the same file Pass and Mail use.
