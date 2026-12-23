# Product

<!-- impeccable:product-schema 1 -->

## Platform

adaptive

Web first (drive.vaultspec.me), then Android, iPhone, Mac, Windows and Linux. Phases in PLAN.md.

## Users

People who keep their documents, photos and scans in Google Drive, iCloud or Proton Drive and want storage only they can read: passports, tax papers, contracts, family photos. They add files from a laptop and look things up from their phone, and they share a folder with family or send a link to someone outside. Later, business teams through VaultSpec for Business.

## Product Purpose

VaultSpec Drive is encrypted file storage on the same VaultSpec account as Mail and Pass. Success: people move their important files in and find them again in seconds, and sharing a folder or a link is as easy as on any other drive.

## Positioning

Post-quantum encryption (X-Wing, AES-256-GCM, Ed25519 and ML-DSA-65) on the device: contents, file and folder names, types and thumbnails are encrypted before upload. Sharing goes to a person's VaultSpec address key; public links carry their key after the # so the server never sees it.

## Operating Context

- One VaultSpec account for Drive, Mail, Pass and Authenticator. The drive key is a product key sealed under the account key, like Mail's.
- One storage pool per account, shared by Drive and Mail. Free plan 5 GB; paid plans 500 GB, 1 TB and 2 TB, switched on before launch.
- File chunks on AWS S3; the Drive API on AWS. Status of the service: status.vaultspec.me.
- Search runs over names decrypted on the device.

## Capabilities and Constraints

- Encryption claims must be exact. The server sees the folder tree's shape, encrypted sizes, times, who a share is with, and link settings (expiry, download count). It never sees names, contents, types or thumbnails, or the key in a link.
- Removing someone from a share stops new changes reaching them; it can't take back what they already downloaded. Say so.
- Trash keeps items 30 days and counts towards storage.
- No prices or upgrade links inside the iPhone, Mac or Android apps until store billing exists.
- Sample data in prototypes is labelled as sample.

## Brand Commitments

- Name: VaultSpec Drive, part of the VaultSpec family (Pass, Mail, Authenticator).
- The Drive icon: the VaultSpec twelve-bar mark with a folder cut out, on a teal gradient (#1FCFB0 to #0B7F8C) (approved 23 Dec 2026). App colours come from this icon; the rest of the tokens are shared with Mail.
- Lucide icons, system fonts, dark and light.
