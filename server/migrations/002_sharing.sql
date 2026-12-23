-- Sharing (spec/drive.md: "Sharing with a VaultSpec address", "Public links").

-- A node's key has an epoch; it goes up when the key is replaced after someone is removed from a share.
-- rekey_needed: someone was removed and the owner's device hasn't given this subtree new keys yet.
ALTER TABLE nodes ADD COLUMN key_epoch integer NOT NULL DEFAULT 0;
ALTER TABLE nodes ADD COLUMN rekey_needed boolean NOT NULL DEFAULT false;

-- The file-key epoch a version was written with, and who started the upload (an editor uploads into the owner's
-- drive: user_id stays the owner, whose storage it counts towards).
ALTER TABLE revisions ADD COLUMN key_epoch integer NOT NULL DEFAULT 0;
ALTER TABLE revisions ADD COLUMN uploader uuid;
UPDATE revisions SET uploader = user_id;
ALTER TABLE revisions ALTER COLUMN uploader SET NOT NULL;
CREATE INDEX revisions_uploader_idx ON revisions (uploader) WHERE state = 'uploading';

-- An earlier key of a node, sealed with the key that replaced it.
CREATE TABLE prior_keys (
    node_id  uuid NOT NULL REFERENCES nodes (id),
    epoch    integer NOT NULL,                  -- the epoch of the sealed (old) key
    sealed   jsonb NOT NULL,
    PRIMARY KEY (node_id, epoch)
);

-- A node shared with a VaultSpec address. The node key is wrapped to the address's key (X-Wing).
CREATE TABLE shares (
    id            uuid PRIMARY KEY,             -- made on the device: the wrap's label includes it
    node_id       uuid NOT NULL REFERENCES nodes (id),
    owner_id      uuid NOT NULL,
    address       text NOT NULL,                -- who it's shared with
    from_address  text NOT NULL,                -- which of the owner's addresses shared it
    role          text NOT NULL CHECK (role IN ('view', 'edit')),
    wrapped       jsonb NOT NULL,
    created_at    timestamptz NOT NULL DEFAULT now(),
    UNIQUE (node_id, address)
);
CREATE INDEX shares_address_idx ON shares (address);
CREATE INDEX shares_owner_idx ON shares (owner_id);

-- A public link. The server never has the secret (it's after # in the URL) or the password.
CREATE TABLE links (
    id             uuid PRIMARY KEY,
    node_id        uuid NOT NULL REFERENCES nodes (id),
    owner_id       uuid NOT NULL,
    node_key       jsonb NOT NULL,              -- the node key, sealed with the link key
    owner_record   jsonb NOT NULL,              -- {secret, key}, sealed with the owner's root folder key
    salt           bytea,                       -- set when the link has a password (Argon2id salt)
    expires_at     timestamptz,
    max_downloads  integer,
    downloads      integer NOT NULL DEFAULT 0,
    created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX links_owner_idx ON links (owner_id);

-- One counted download through a link: lets the visitor fetch that version's chunks for a while.
CREATE TABLE link_grants (
    token        bytea PRIMARY KEY,             -- SHA-256 of the token the visitor holds
    link_id      uuid NOT NULL REFERENCES links (id) ON DELETE CASCADE,
    revision_id  uuid NOT NULL,
    expires_at   timestamptz NOT NULL
);
