-- Deleted jobs must not come back. Applied to Neon project uae-ld-scanner (db jobscanner) on 2026-12-16.
-- Deleting a non-skipped row from seen_jobs (Jobs page delete) records it in deleted_jobs.
-- Inserts into seen_jobs and scan_candidates that match a deleted job (fingerprint, real link,
-- or company + title) are silently skipped.
create table if not exists deleted_jobs (id serial primary key, fingerprint text, company_name text, job_title text, job_url text, deleted_at timestamptz default now());

create or replace function is_deleted_job(fp text, comp text, ttl text, u text) returns boolean language sql stable as $$
  select exists (select 1 from deleted_jobs d where
    (fp is not null and d.fingerprint = fp)
    or (u is not null and u !~* '^(javascript:|#)' and d.job_url = u)
    or (lower(trim(coalesce(d.company_name,''))) = lower(trim(coalesce(comp,''))) and lower(trim(coalesce(d.job_title,''))) = lower(trim(coalesce(ttl,''))) and coalesce(ttl,'') <> ''))
$$;

create or replace function trg_seen_jobs_delete() returns trigger language plpgsql as $$
begin
  if old.status <> 'skipped' then
    insert into deleted_jobs(fingerprint, company_name, job_title, job_url) values (old.job_fingerprint, old.company_name, old.job_title, old.job_url);
  end if;
  return old;
end $$;

create or replace function trg_block_deleted_seen() returns trigger language plpgsql as $$
begin
  if is_deleted_job(new.job_fingerprint, new.company_name, new.job_title, new.job_url) then return null; end if;
  return new;
end $$;

create or replace function trg_block_deleted_cand() returns trigger language plpgsql as $$
begin
  if is_deleted_job(new.fingerprint, new.company_name, new.title, new.url) then return null; end if;
  return new;
end $$;

create or replace trigger seen_jobs_remember_delete before delete on seen_jobs for each row execute function trg_seen_jobs_delete();
create or replace trigger seen_jobs_block_deleted before insert on seen_jobs for each row execute function trg_block_deleted_seen();
create or replace trigger scan_candidates_block_deleted before insert on scan_candidates for each row execute function trg_block_deleted_cand();
