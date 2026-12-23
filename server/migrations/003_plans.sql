-- Storage plans (D4). One plan per account covers Drive and Mail together.
ALTER TABLE storage_accounts
    ADD COLUMN plan           text NOT NULL DEFAULT 'free',   -- what billing gives the account
    ADD COLUMN plan_override  text,                           -- set by VaultSpec support; wins over billing
    ADD COLUMN plan_until     timestamptz,                    -- paid through, for the plan above
    ADD COLUMN full_since     timestamptz;                    -- when the pool last filled (Mail's grace counts from here)

-- Cashfree subscriptions. We keep the id, plan and status; never a payment method or phone number.
CREATE TABLE subscriptions (
    id              text PRIMARY KEY,                         -- ours (vsd_...), also Cashfree's subscription_id
    user_id         uuid NOT NULL,
    email           text,                                     -- the account's address, for Cashfree's receipts
    plan            text NOT NULL,                            -- the storage it gives now
    next_plan       text,                                     -- a change asked for, from the renewal after next_plan_from
    next_plan_from  timestamptz,
    cycle       text NOT NULL CHECK (cycle IN ('month', 'year')),
    currency    text NOT NULL CHECK (currency IN ('INR', 'USD')),
    status      text NOT NULL,                                -- 'created' (not yet at Cashfree), then Cashfree's: INITIALIZED, ACTIVE...
    starts_at   timestamptz,                                  -- set when it starts after a cancelled plan's paid time
    paid_until  timestamptz,                                  -- the next debit while it charges; the last one after
    session_id  text,                                         -- Cashfree's checkout session, while it waits for approval
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX subscriptions_user ON subscriptions (user_id);
