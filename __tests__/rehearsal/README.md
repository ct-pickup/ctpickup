# Dress rehearsal

A whole tournament day driven through the REAL route handlers and library code (claims, approval, manual payment, rosters, the
seeded draw, scoring with the same request the web scoring page sends, knockout, MVP vote, Finish), against a scratch Postgres that has
production's real constraints, behind a real PostgREST. Nothing of ours is mocked. Only sign-in (`/auth/v1/user`) and Expo push (recorded) are stand-ins.

    bash scripts/rehearsal/fetch-postgrest.sh                      # once
    service postgresql start
    bash __tests__/sql/scratch-setup/rehearsal.sh rehearsal         # builds a throwaway database (drops it first)
    REHEARSAL_DATABASE_URL=postgresql:///rehearsal npx vitest run --no-file-parallelism __tests__/rehearsal

Without `REHEARSAL_DATABASE_URL` every file here is skipped. A run writes a summary to `__tests__/rehearsal/.out/`.
Scenarios: A1 (10 teams, 2 groups of 5, each pair twice, rated), A2 (the same, not rated), B (14 teams, 2 groups of 7), C (12 teams, 3 groups of 4, quarterfinals with byes).
