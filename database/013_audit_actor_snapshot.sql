ALTER TABLE audit.event
  ADD COLUMN actor_name text,
  ADD COLUMN actor_email text,
  ADD COLUMN actor_role text;
