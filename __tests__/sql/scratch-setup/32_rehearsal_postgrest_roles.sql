-- What PostgREST needs: an authenticator login role that can switch to the Supabase roles, and table rights for them.
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'authenticator') then create role authenticator noinherit login password 'rehearsal'; end if;
end $$;
grant anon, authenticated, service_role to authenticator;
grant usage on schema public to anon, authenticated, service_role;
grant all on all tables in schema public to service_role;
grant all on all sequences in schema public to service_role;
grant execute on all functions in schema public to service_role, anon, authenticated;
grant select on all tables in schema public to authenticated;
notify pgrst, 'reload schema';
