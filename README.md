# VaultSpec Drive

Post-quantum encrypted file storage on your VaultSpec account. Files, names and thumbnails are encrypted on your
device before upload; sharing goes to a person's VaultSpec address key, and public links keep their key after the `#`.

Status: **D0, design and spec.** See [PLAN.md](PLAN.md) for the phases.

- [spec/drive.md](spec/drive.md): the Drive encryption format (vsd v1), with test vectors in
  [spec/vsd-vectors.json](spec/vsd-vectors.json).
- [web/](web/): the web prototype with sample files. Uploads in the prototype really are encrypted in the tab with the
  vsd format, then kept in memory only; nothing is sent anywhere.
- [PRODUCT.md](PRODUCT.md): who Drive is for and what it promises.

## Run the prototype

```bash
cd web
npm install
npm run dev        # http://localhost:5191
npm test           # format tests and the published vectors
npm run vectors    # rewrite spec/vsd-vectors.json
```

The shared primitives (`web/src/crypto/vsp.ts`) are the same file Pass and Mail use.
