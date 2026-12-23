-- VaultSpec Drive. In the clear: the tree's shape, ids, encrypted sizes and times. Keys, names, types, sizes before
-- encryption, manifests and thumbnails are envelopes sealed on the device (spec/drive.md); the server can't open them.

-- One row per account: Mail's usage as Mail last reported it, and the plan's limit (null: the free plan).
CREATE TABLE storage_accounts (
    user_id           uuid PRIMARY KEY,
    mail_bytes        bigint NOT NULL DEFAULT 0,
    mail_reported_at  timestamptz,
    limit_bytes       bigint,
    created_at        timestamptz NOT NULL DEFAULT now()
);

-- Every change to a node takes the next number, so devices can ask for "everything since N".
CREATE SEQUENCE node_seq;

CREATE TABLE nodes (
    id                uuid PRIMARY KEY,              -- made on the device: the encryption labels include it
    user_id           uuid NOT NULL,
    parent_id         uuid REFERENCES nodes (id),    -- null only for the root folder
    kind              text NOT NULL CHECK (kind IN ('folder', 'file')),
    node_key          jsonb,                         -- sealed with the parent's key (the root's with the drive key)
    meta              jsonb,                         -- name, type, size: sealed with the node's own key
    current_revision  uuid,
    seq               bigint NOT NULL DEFAULT nextval('node_seq'),
    created_at        timestamptz NOT NULL DEFAULT now(),
    updated_at        timestamptz NOT NULL DEFAULT now(),
    trashed_at        timestamptz,                   -- in Trash (its own trash time; things inside it follow it)
    purged_at         timestamptz                    -- deleted for good: keys and metadata gone, kept as a tombstone
);
CREATE INDEX nodes_parent_idx ON nodes (parent_id) WHERE purged_at IS NULL;
CREATE INDEX nodes_user_seq_idx ON nodes (user_id, seq);
CREATE INDEX nodes_trash_idx ON nodes (trashed_at) WHERE trashed_at IS NOT NULL AND purged_at IS NULL;
CREATE UNIQUE INDEX nodes_root_idx ON nodes (user_id) WHERE parent_id IS NULL;

CREATE TABLE revisions (
    id             uuid PRIMARY KEY,                 -- made on the device
    file_id        uuid NOT NULL,                    -- no foreign key: a new file's node is made only at commit
    user_id        uuid NOT NULL,
    state          text NOT NULL CHECK (state IN ('uploading', 'committed')),
    size           bigint NOT NULL,                  -- encrypted bytes of all chunks
    chunk_count    integer NOT NULL,
    chunk_hashes   bytea,                            -- committed: SHA-256 of each encrypted chunk, in order (32 bytes each)
    new_file       jsonb,                            -- uploading a new file: {parentId, nodeKey, meta}
    manifest       jsonb,
    signature      jsonb,
    author         text,
    thumbnail      jsonb,
    stored         bigint NOT NULL DEFAULT 0,        -- counted bytes once committed: chunks, manifest, thumbnail
    created_at     timestamptz NOT NULL DEFAULT now(),
    expires_at     timestamptz,                      -- uploading only
    committed_at   timestamptz
);
CREATE INDEX revisions_file_idx ON revisions (file_id, created_at);
CREATE INDEX revisions_user_idx ON revisions (user_id, state);
CREATE INDEX revisions_expiry_idx ON revisions (expires_at) WHERE state = 'uploading';

-- S3 objects to delete. Written in the same transaction that forgets them, so nothing is lost if S3 is down.
CREATE TABLE garbage (
    id          bigserial PRIMARY KEY,
    prefix      text NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now()
);
