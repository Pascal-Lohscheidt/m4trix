import postgres from 'postgres';

export const sql = postgres(process.env.DATABASE_URL ?? '', {
  // In seconds: give up what gets no answer, and look for the database again soon.
  connect_timeout: 3,
  query_timeout: 5,
  backoff: 1,
});
