import pg from "pg";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error("DATABASE_URL is not set. Add a Postgres database in Replit.");
}

export const pool = new pg.Pool({
  connectionString,
  ssl: /localhost|127\.0\.0\.1/.test(connectionString)
    ? false
    : { rejectUnauthorized: false },
  max: 5,
});

export const q = (text, params) => pool.query(text, params);

const schema = `
create table if not exists documents (
  id text primary key,
  title text not null,
  filename text not null,
  size_bytes integer not null,
  page_count integer,
  created_at timestamptz not null default now()
);

create table if not exists document_files (
  document_id text primary key references documents(id) on delete cascade,
  data bytea not null
);

create table if not exists links (
  id text primary key,
  document_id text not null references documents(id) on delete cascade,
  label text not null,
  require_email boolean not null default true,
  allow_download boolean not null default false,
  expires_at timestamptz,
  disabled boolean not null default false,
  created_at timestamptz not null default now()
);

create table if not exists views (
  id text primary key,
  link_id text not null references links(id) on delete cascade,
  email text,
  user_agent text,
  started_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);

create table if not exists page_views (
  view_id text not null references views(id) on delete cascade,
  page integer not null,
  duration_ms integer not null default 0,
  primary key (view_id, page)
);

create table if not exists settings (
  key text primary key,
  value text not null
);

alter table links add column if not exists watermark boolean not null default true;
alter table links add column if not exists screen_protect boolean not null default true;
alter table links add column if not exists allowed_emails text not null default '';
alter table links add column if not exists verify_email boolean not null default true;
alter table links add column if not exists lock_email boolean not null default true;
alter table links add column if not exists locked_email text;

create table if not exists email_codes (
  link_id text not null references links(id) on delete cascade,
  email text not null,
  code_hash text not null,
  expires_at timestamptz not null,
  attempts integer not null default 0,
  created_at timestamptz not null default now(),
  primary key (link_id, email)
);

-- File versions. Each upload is a numbered version; links always serve the
-- document's current version, so a file can be replaced without new links.
create table if not exists document_versions (
  document_id text not null references documents(id) on delete cascade,
  version integer not null,
  filename text not null,
  size_bytes integer not null,
  page_count integer,
  data bytea not null,
  created_at timestamptz not null default now(),
  primary key (document_id, version)
);
alter table documents add column if not exists current_version integer not null default 1;
alter table views add column if not exists version integer;
alter table links add column if not exists notify boolean not null default true;

create index if not exists links_document_idx on links(document_id);
create index if not exists views_link_idx on views(link_id);
`;

export async function migrate() {
  await pool.query(schema);
  // One-time move of files from the original single-file table into version 1.
  // document_files is kept (empty) so a schema diff never proposes dropping it.
  const client = await pool.connect();
  try {
    await client.query("begin");
    await client.query(`
      insert into document_versions (document_id, version, filename, size_bytes, page_count, data, created_at)
      select d.id, 1, d.filename, d.size_bytes, d.page_count, f.data, d.created_at
      from document_files f join documents d on d.id = f.document_id
      where not exists (select 1 from document_versions v where v.document_id = f.document_id)`);
    await client.query(
      "delete from document_files f where exists (select 1 from document_versions v where v.document_id = f.document_id)",
    );
    await client.query("commit");
  } catch (err) {
    await client.query("rollback");
    throw err;
  } finally {
    client.release();
  }
}

export async function getSetting(key) {
  const { rows } = await pool.query("select value from settings where key = $1", [key]);
  return rows[0]?.value ?? null;
}

export async function setSetting(key, value) {
  await pool.query(
    "insert into settings (key, value) values ($1, $2) on conflict (key) do update set value = excluded.value",
    [key, value],
  );
}

// Returns a stored setting, creating it with makeValue() on first use.
export async function getOrCreateSetting(key, makeValue) {
  await pool.query("insert into settings (key, value) values ($1, $2) on conflict (key) do nothing", [
    key,
    makeValue(),
  ]);
  const { rows } = await pool.query("select value from settings where key = $1", [key]);
  return rows[0].value;
}
